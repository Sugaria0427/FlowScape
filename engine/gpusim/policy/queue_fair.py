"""多级反馈与公平类排队策略：MLFQ（LAS）/ Fair-share / Stride / DRF。"""

from __future__ import annotations

from collections import defaultdict

from ..model.job import JobInfo
from .base import QueuePolicy, Scored, SchedulerView

H = 3600.0


class MLFQ(QueuePolicy):
    """多级反馈队列（按已获得服务量降级，Tiresias 的离散化 LAS 思想）。

    不需要预先知道任务时长：刚来的任务在最高级，跑得越久级别越低；
    等待过久（超过已运行时长的 STARVE 倍）的任务提回最高级，防止饿死。
    """

    name = "mlfq"
    label = "多级反馈队列"
    periodic = True
    THRESH = (1 * H, 4 * H, 16 * H)  # 每卡归一化服务量阈值（V100·小时）
    STARVE = 3.0

    def level(self, j: JobInfo) -> int:
        per_gpu = j.attained / max(j.gpu_count, 1)
        lv = sum(1 for t in self.THRESH if per_gpu >= t)
        if lv > 0 and j.wait_time > max(H, self.STARVE * per_gpu):
            return 0
        return lv

    def order(self, pending, view):
        out = []
        for j in pending:
            lv = self.level(j)
            out.append(Scored(j, lv, {"level": lv, "attained_h": round(j.attained / H, 2),
                                      "why": f"第 {lv} 级队列（已获服务 {j.attained / H:.1f} V100·h）"}))
        out.sort(key=lambda s: (s.score, s.job.submit))
        return out


class FairShare(QueuePolicy):
    """Slurm 风格公平份额：F = 2^(-历史用量占比 / 应得占比)，历史用量按半衰期衰减。"""

    name = "fairshare"
    label = "公平份额（衰减）"
    periodic = True

    def factors(self, view: SchedulerView) -> dict[str, float]:
        tot_u = sum(u.decayed for u in view.usage.values()) or 1.0
        wsum = sum(g.weight for g in view.groups.values())
        return {gid: 2 ** (-(view.usage[gid].decayed / tot_u) / (g.weight / wsum)) for gid, g in view.groups.items()}

    def order(self, pending, view):
        f = self.factors(view)
        out = []
        for j in pending:
            age = min(1.0, j.wait_time / (24 * H))
            score = f[j.group] + 0.1 * age
            out.append(Scored(j, score, {"fs_factor": round(f[j.group], 3), "age": round(age, 3),
                                         "why": f"组公平因子 {f[j.group]:.2f}（历史用量越少越高）"}))
        out.sort(key=lambda s: (-s.score, s.job.submit))
        return out

    def state(self, view):
        return {"fs_factor": {k: round(v, 4) for k, v in self.factors(view).items()}}


class Stride(QueuePolicy):
    """步长调度（比例份额）：各组票数 = 配额权重，每次派发按"申请量"推进该组的 pass。

    与 CFS 的区别：按申请的卡数 × walltime 记账（预付费），不看实际消耗。
    """

    name = "stride"
    label = "步长调度（比例份额）"
    BIG = 10000.0

    def __init__(self):
        self.passes: dict[str, float] = {}
        self._active: set[str] = set()

    def _stride(self, view, gid) -> float:
        return self.BIG / view.groups[gid].weight

    def _charge(self, j: JobInfo) -> float:
        return j.gpu_count * j.walltime / H

    def order(self, pending, view):
        by_g: dict[str, list[JobInfo]] = defaultdict(list)
        for j in sorted(pending, key=lambda j: (j.submit, j.id)):
            by_g[j.group].append(j)
        # 重新加入的组：pass 对齐到当前活跃组的最小值（标准 stride 的 rejoin 规则），不能靠闲置"攒票"
        active = {r.group for r in view.running} | set(by_g)
        prev = [self.passes[g] for g in self._active if g in self.passes]
        floor = min(prev) if prev else (min(self.passes.values()) if self.passes else 0.0)
        for g in by_g:
            if g not in self._active:
                self.passes[g] = max(self.passes.get(g, floor), floor)
        self._active = active
        local = {g: self.passes[g] for g in by_g}
        out = []
        while by_g:
            gid = min(by_g, key=lambda g: (local[g], g))
            j = by_g[gid].pop(0)
            out.append(Scored(j, local[gid], {"pass": round(local[gid], 1),
                                              "why": f"组 pass 值 {local[gid]:.0f} 最小（票数 {view.groups[gid].weight:.0f}）"}))
            local[gid] += self._stride(view, gid) * self._charge(j)
            if not by_g[gid]:
                del by_g[gid]
        return out

    def on_start(self, job, view):
        base = min(self.passes.values()) if self.passes else 0.0
        self.passes[job.group] = self.passes.get(job.group, base) + self._stride(view, job.group) * self._charge(job)

    def state(self, view):
        return {"pass": {k: round(v, 1) for k, v in self.passes.items()}}


class DRF(QueuePolicy):
    """加权主导资源公平：资源 = 卡数 + 显存，主导份额最小的组先上。"""

    name = "drf"
    label = "主导资源公平"

    def order(self, pending, view):
        c = view.cluster
        tot_g = max(1, len(c.healthy_gpus()))
        tot_m = sum(g.model.mem for g in c.healthy_gpus()) or 1.0
        wsum = sum(g.weight for g in view.groups.values())
        held_g: dict[str, float] = defaultdict(float)
        held_m: dict[str, float] = defaultdict(float)
        for r in view.running:
            held_g[r.group] += r.hold_weight
            held_m[r.group] += r.gpu_count * r.mem
        by_g: dict[str, list[JobInfo]] = defaultdict(list)
        for j in sorted(pending, key=lambda j: (j.submit, j.id)):
            by_g[j.group].append(j)

        def dom(gid):
            return max(held_g[gid] / tot_g, held_m[gid] / tot_m) / (view.groups[gid].weight / wsum)

        out = []
        while by_g:
            gid = min(by_g, key=lambda g: (dom(g), g))
            j = by_g[gid].pop(0)
            d = dom(gid)
            out.append(Scored(j, d, {"dominant_share": round(d, 3), "why": f"组主导份额 {d:.2f}（按权重归一）最低"}))
            held_g[gid] += j.gpu_count
            held_m[gid] += j.gpu_count * j.mem
            if not by_g[gid]:
                del by_g[gid]
        return out
