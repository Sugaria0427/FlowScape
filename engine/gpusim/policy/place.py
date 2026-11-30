"""放置策略：决定任务放到哪些卡上。

- FirstFit：按机房顺序拿前 k 张空卡（会混用型号、跨节点，最朴素）
- BestFit：优先用显存刚好够的型号（减少大显存卡被小任务占用）
- Topology：多卡任务优先同一 NVLink 域 → 同节点 → 跨节点；单卡任务优先塞进已被切碎的域，保留完整的域给大任务
- TopoHetero：拓扑感知 + 异构感知（重任务挑快卡，轻任务挑便宜卡）
- Pack：可共享的小任务用 MIG 切片 / MPS 合租，其余交给内层策略
"""

from __future__ import annotations

from ..model.job import JobInfo
from .base import FreeState, GpuSlot, Placement, PlacementPolicy, SchedulerView

LINK_RANK = {"local": 0, "nvlink": 0, "pcie": 1, "ib": 2, "eth": 3, "mixed": 4}


def _link(view: SchedulerView, gpus: list[str], mixed: bool = False) -> str:
    return "mixed" if mixed else view.cluster.link_kind(gpus)


def _rate(view: SchedulerView, job: JobInfo, slots: list[GpuSlot], link: str) -> float:
    c = view.cluster
    per = min(s.model.speed * c.speedup(job.type, s.model.name) for s in slots)
    lf = 1.0 if link in ("local", "mixed") else c.interconnect[link]
    if link == "mixed":
        lf = c.interconnect["eth"]
    return per * lf


def gang_candidates(job: JobInfo, fs: FreeState, view: SchedulerView) -> list[dict]:
    """列出能整体放下任务的候选卡组（同型号），附带互联方式与剩余空卡数（越少越"紧凑"）。"""
    k = job.gpu_count
    free = fs.exclusive_free(job)
    out: list[dict] = []
    seen: set[tuple] = set()

    def add(slots: list[GpuSlot], leftover: int):
        ids = [s.id for s in slots]
        key = tuple(sorted(ids))
        if key in seen:
            return
        seen.add(key)
        link = _link(view, ids)
        out.append({"gpus": ids, "slots": slots, "link": link, "leftover": leftover, "model": slots[0].model,
                    "rate": _rate(view, job, slots, link)})

    by_domain: dict[str, list[GpuSlot]] = {}
    by_node: dict[str, list[GpuSlot]] = {}
    by_model: dict[str, list[GpuSlot]] = {}
    for s in free:
        by_node.setdefault(s.node, []).append(s)
        by_model.setdefault(s.model.name, []).append(s)
        by_domain.setdefault(s.domain or s.node, []).append(s)
    if k == 1:
        for s in free:
            add([s], len(by_domain[s.domain or s.node]) - 1)
        return out
    for ds in by_domain.values():
        if len(ds) >= k:
            add(ds[:k], len(ds) - k)
    for ns in by_node.values():
        if len(ns) >= k:
            # 优先从空卡多的域取，尽量少跨域
            doms: dict[str, list[GpuSlot]] = {}
            for s in ns:
                doms.setdefault(s.domain or s.node, []).append(s)
            pick: list[GpuSlot] = []
            for d in sorted(doms.values(), key=len, reverse=True):
                pick.extend(d[: k - len(pick)])
                if len(pick) == k:
                    break
            add(pick, len(ns) - k)
    for ms in by_model.values():
        if len(ms) >= k:
            nodes: dict[str, list[GpuSlot]] = {}
            for s in ms:
                nodes.setdefault(s.node, []).append(s)
            pick = []
            for n in sorted(nodes.values(), key=len, reverse=True):
                pick.extend(n[: k - len(pick)])
                if len(pick) == k:
                    break
            add(pick, len(ms) - k)
    return out


def _cand_brief(c: dict, score) -> dict:
    return {"gpus": c["gpus"], "model": c["model"].name, "link": c["link"], "leftover": c["leftover"],
            "rate": round(c["rate"], 3), "score": score if isinstance(score, (int, float)) else list(score)}


def _choose(cands: list[dict], key, note: str) -> Placement | None:
    if not cands:
        return None
    scored = sorted(((key(c), i, c) for i, c in enumerate(cands)), key=lambda x: (x[0], x[1]))
    best = scored[0][2]
    return Placement(gpus=best["gpus"], link=best["link"], score=-best["rate"], note=note,
                     candidates=[_cand_brief(c, sc) for sc, _, c in scored[:4]])


class FirstFit(PlacementPolicy):
    name = "firstfit"
    label = "首次适应"

    def place(self, job, fs, view):
        free = fs.exclusive_free(job)
        if len(free) < job.gpu_count:
            return None
        pick = free[: job.gpu_count]
        ids = [s.id for s in pick]
        mixed = len({s.model.name for s in pick}) > 1
        link = view.cluster.link_kind(ids)
        return Placement(gpus=ids, link=link, note="混用型号，被最慢的卡拖累" if mixed else "",
                         candidates=[{"gpus": ids, "model": pick[0].model.name, "link": link}])


class BestFit(PlacementPolicy):
    name = "bestfit"
    label = "最佳适应（显存）"

    def place(self, job, fs, view):
        cands = gang_candidates(job, fs, view)
        return _choose(cands, lambda c: (c["model"].mem, c["model"].tier, c["leftover"]), "显存最贴合")


class Topology(PlacementPolicy):
    name = "topo"
    label = "拓扑感知"

    def place(self, job, fs, view):
        cands = gang_candidates(job, fs, view)
        return _choose(cands, lambda c: (LINK_RANK[c["link"]], c["leftover"], c["model"].mem), "拓扑最优且最紧凑")


def is_heavy(job: JobInfo) -> bool:
    return job.gpu_count >= 4 or job.walltime >= 4 * 3600 or job.deadline is not None


class TopoHetero(PlacementPolicy):
    name = "topo_hetero"
    label = "拓扑+异构感知"

    def place(self, job, fs, view):
        cands = gang_candidates(job, fs, view)
        if job.need_nvlink:
            key = lambda c: (LINK_RANK[c["link"]], -round(c["rate"], 2), c["leftover"])  # noqa: E731
            note = "多卡任务优先同 NVLink 域，再挑快卡"
        elif is_heavy(job):
            key = lambda c: (-round(c["rate"], 2), LINK_RANK[c["link"]], c["leftover"])  # noqa: E731
            note = "重任务挑有效算力最高的卡"
        else:
            key = lambda c: (c["model"].tier, LINK_RANK[c["link"]], c["leftover"])  # noqa: E731
            note = "轻任务用便宜卡，把好卡留给重任务"
        return _choose(cands, key, note)


class Pack(PlacementPolicy):
    """可共享小任务优先 MIG 切片 / MPS 合租，其余交给内层策略。"""

    name = "pack"
    label = "共享装箱+拓扑异构"

    def __init__(self, inner: PlacementPolicy | None = None):
        self.inner = inner or TopoHetero()

    def place(self, job, fs, view):
        if not (job.shareable and job.gpu_count == 1):
            return self.inner.place(job, fs, view)
        total = view.cluster.mig_slices_total
        mig, mps, fresh = [], [], []
        for s in fs.slots.values():
            if not s.usable_by(job.id):
                continue
            if s.allocs:
                if s.mode == "mig":
                    n = s.mig_ok(job, total)
                    if n:
                        mig.append((total - s.used_slices - n, s, n))
                elif s.mode == "mps" and s.mps_ok(job):
                    mps.append((s.free_mem - job.mem, s))
            elif s.model.mem >= job.mem:
                fresh.append(s)
        if mig:
            left, s, n = min(mig, key=lambda x: x[0])
            return Placement(gpus=[s.id], mode="mig", slices=n, note=f"MIG {n}g 切片，剩 {left} 片",
                             candidates=[{"gpus": [x[1].id], "mode": "mig", "left": x[0]} for x in sorted(mig, key=lambda x: x[0])[:4]])
        if mps:
            left, s = min(mps, key=lambda x: x[0])
            return Placement(gpus=[s.id], mode="mps", note=f"MPS 合租（同卡 {len(s.allocs) + 1} 个任务）",
                             candidates=[{"gpus": [x[1].id], "mode": "mps", "free_mem": round(x[0], 1)} for x in sorted(mps, key=lambda x: x[0])[:4]])
        if fresh:
            # 新开一张共享卡：挑最便宜的；支持 MIG 的用 MIG（隔离好、无干扰）
            s = min(fresh, key=lambda x: (x.model.tier, x.model.mem))
            if s.model.mig:
                n = s.mig_ok(job, total)
                if n:
                    return Placement(gpus=[s.id], mode="mig", slices=n, note=f"新开 MIG 卡，{n}g 切片")
            if s.model.mps:
                return Placement(gpus=[s.id], mode="mps", note="新开 MPS 共享卡")
        return self.inner.place(job, fs, view)
