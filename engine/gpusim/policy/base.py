"""调度框架：排队策略 × 放置策略 × 抢占策略。

调度器每轮拿到一个 SchedulerView（只含调度器可观测的信息），输出 Decision 列表：
- start：把某个排队任务放到某些卡上
- preempt：抢占某个运行中任务（优雅抢占：宽限期内存 checkpoint 后让出）
每条决策都带 explain（打分拆解、候选卡、牺牲者代价），供前端"可解释调度"展示。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import TYPE_CHECKING

from ..model.gpu import Alloc, mig_slices_needed
from ..model.job import JobInfo, Phase, Status

if TYPE_CHECKING:
    from ..model.cluster import Cluster
    from ..model.group import GroupProfile


# ---------------------------------------------------------------- 视图


@dataclass
class GroupUsage:
    held_gpus: float = 0.0  # 当前占用的卡数（按占用比例）
    held_cap: float = 0.0  # 当前占用的算力（V100 当量）
    attained: float = 0.0  # 累计获得的算力服务（V100·秒）
    decayed: float = 0.0  # 按半衰期衰减的历史用量
    pending_jobs: int = 0
    pending_gpus: int = 0


@dataclass
class SchedulerView:
    now: float
    pending: list[JobInfo]
    running: list[JobInfo]
    cluster: "Cluster"
    groups: dict[str, "GroupProfile"]
    usage: dict[str, GroupUsage]
    user_attained: dict[str, float]
    reservations: dict[str, tuple]  # gpu_id -> (为哪个任务预留, 到期时间, 预计腾空时刻)
    user_history: dict[str, float]  # 用户历史"实际运行时长 / walltime"均值

    @property
    def total_gpus(self) -> int:
        return len(self.cluster.healthy_gpus())

    def entitled_gpus(self, gid: str) -> float:
        """按权重折算的保底卡数。"""
        wsum = sum(g.weight for g in self.groups.values())
        return self.total_gpus * self.groups[gid].weight / wsum

    def entitled_cap(self, gid: str) -> float:
        wsum = sum(g.weight for g in self.groups.values())
        return self.cluster.total_capacity() * self.groups[gid].weight / wsum


# ---------------------------------------------------------------- 规划用的资源快照


class GpuSlot:
    __slots__ = ("id", "node", "domain", "model", "healthy", "free_mem", "allocs", "reserved_for", "shadow", "now")

    def __init__(self, g, reserved_for, shadow=None, now=0.0):
        self.id = g.id
        self.node = g.node
        self.domain = g.domain
        self.model = g.model
        self.healthy = g.healthy
        self.free_mem = g.free_mem
        self.allocs: dict[int, Alloc] = dict(g.allocs)
        self.reserved_for = reserved_for
        self.shadow = shadow  # 排空预留的预计腾空时刻：在此之前能跑完的任务可以回填
        self.now = now

    def clone(self) -> "GpuSlot":
        c = object.__new__(GpuSlot)
        for k in GpuSlot.__slots__:
            setattr(c, k, getattr(self, k))
        c.allocs = dict(self.allocs)
        return c

    @property
    def mode(self) -> str:
        return next(iter(self.allocs.values())).mode if self.allocs else "idle"

    @property
    def used_slices(self) -> int:
        return sum(a.slices for a in self.allocs.values())

    @property
    def demand_sum(self) -> float:
        return sum(a.share for a in self.allocs.values())

    def usable_by(self, job: JobInfo) -> bool:
        if not self.healthy:
            return False
        if self.reserved_for is None or self.reserved_for == job.id:
            return True
        # EASY 式回填：预计腾空前就能跑完（按 walltime 估计）的任务可以先用预留卡
        return self.shadow is not None and self.now + job.walltime <= self.shadow

    def exclusive_ok(self, job: JobInfo) -> bool:
        return self.usable_by(job) and not self.allocs and self.model.mem >= job.mem

    def mig_ok(self, job: JobInfo, total_slices: int = 7) -> int | None:
        """能以 MIG 切片放下则返回切片数。"""
        if not (job.shareable and self.model.mig and self.usable_by(job)):
            return None
        if self.allocs and self.mode != "mig":
            return None
        n = mig_slices_needed(self.model, job.mem, job.demand, total_slices)
        if n is None or self.used_slices + n > total_slices:
            return None
        return n

    def mps_ok(self, job: JobInfo, max_tenants: int = 4, max_demand: float = 1.2) -> bool:
        if not (job.shareable and self.model.mps and self.usable_by(job)):
            return False
        if self.allocs and self.mode != "mps":
            return False
        return (self.free_mem >= job.mem and len(self.allocs) < max_tenants
                and self.demand_sum + job.demand <= max_demand)


@dataclass
class Placement:
    gpus: list[str]
    mode: str = "exclusive"  # exclusive | mig | mps
    slices: int = 0
    link: str = "local"
    score: float = 0.0
    note: str = ""
    candidates: list[dict] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {"gpus": self.gpus, "mode": self.mode, "slices": self.slices, "link": self.link,
                "score": round(self.score, 3), "note": self.note, "candidates": self.candidates[:4]}


class FreeState:
    """调度一轮内的资源快照：放置策略在上面试放，调度器逐个提交。"""

    def __init__(self, view: SchedulerView | None = None, _slots=None):
        if _slots is not None:
            self.slots = _slots
            return
        now = view.now
        res = {gid: (jid, shadow) for gid, (jid, until, shadow) in view.reservations.items() if until > now}
        self.slots: dict[str, GpuSlot] = {
            g.id: GpuSlot(g, *res.get(g.id, (None, None)), now=now) for g in view.cluster.gpu_list}

    def copy(self) -> "FreeState":
        return FreeState(_slots={k: s.clone() for k, s in self.slots.items()})

    def exclusive_free(self, job: JobInfo | None = None) -> list[GpuSlot]:
        if job is None:
            return [s for s in self.slots.values() if s.healthy and not s.allocs and s.reserved_for is None]
        return [s for s in self.slots.values() if s.exclusive_ok(job)]

    def has_room(self) -> bool:
        return any(s.healthy and (not s.allocs or s.mode != "exclusive") for s in self.slots.values())

    def apply(self, pl: Placement, job: JobInfo) -> None:
        for gid in pl.gpus:
            s = self.slots[gid]
            share = 1.0 if pl.mode == "exclusive" else (pl.slices / 7 if pl.mode == "mig" else job.demand)
            s.allocs[job.id] = Alloc(job.id, job.mem, pl.mode, share, pl.slices)
            s.free_mem -= job.mem

    def release(self, job_id: int) -> None:
        for s in self.slots.values():
            a = s.allocs.pop(job_id, None)
            if a is not None:
                s.free_mem += a.mem

    def reserve(self, gpu_ids: list[str], job_id: int) -> None:
        for gid in gpu_ids:
            self.slots[gid].reserved_for = job_id


# ---------------------------------------------------------------- 策略接口


@dataclass
class Scored:
    job: JobInfo
    score: float
    breakdown: dict = field(default_factory=dict)


@dataclass
class Decision:
    kind: str  # start | preempt
    job_id: int
    placement: Placement | None = None
    guaranteed: bool = False
    beneficiary: int | None = None
    reserve: list[str] = field(default_factory=list)
    explain: dict = field(default_factory=dict)


class QueuePolicy:
    name = "base"
    label = "基类"
    periodic = False  # 优先级是否随时间变化（需要周期性重新调度）

    def order(self, pending: list[JobInfo], view: SchedulerView) -> list[Scored]:
        raise NotImplementedError

    def on_start(self, job: JobInfo, view: SchedulerView) -> None:
        pass

    def admit(self, job: JobInfo, view: SchedulerView) -> bool:
        """放置前的准入检查（如超配额的不可抢占长任务需等配额），默认放行。"""
        return True

    def classify(self, job: JobInfo, view: SchedulerView, fs: FreeState) -> bool:
        """是否以保证型启动（默认：不可抢占的任务视为保证型）。"""
        return not job.preemptible

    def state(self, view: SchedulerView) -> dict:
        """策略内部状态（如各组 vruntime），供前端和指标记录。"""
        return {}


class PlacementPolicy:
    name = "base"
    label = "基类"

    def place(self, job: JobInfo, fs: FreeState, view: SchedulerView) -> Placement | None:
        raise NotImplementedError


# ---------------------------------------------------------------- 抢占


MIN_RUN_S = 600.0  # 最短运行保护期
MAX_PREEMPT = 3  # 单任务抢占次数上限
KILL_GRACE_S = 5.0


def victim_eligible(v: JobInfo) -> bool:
    return (v.status == Status.RUNNING and v.phase != Phase.PREEMPTING and v.preemptible
            and v.run_elapsed >= MIN_RUN_S and v.preempt_count < MAX_PREEMPT)


def victim_cost(v: JobInfo, cluster: "Cluster") -> dict:
    """抢占代价（卡·秒）：丢失的进度 + 保存耗时 + 重新启动/恢复耗时。"""
    w = max(v.hold_weight, 1e-6)
    if v.checkpointable:
        lost = v.ckpt_age
        save = cluster.save_time(v.mem)
    else:
        lost = v.run_elapsed  # 没有 checkpoint：之前的进度全部作废
        save = KILL_GRACE_S
    restore = v.startup_s + (cluster.restore_time(v.mem) if v.checkpointable else 0.0)
    total = w * (lost + save + restore)
    return {"lost_s": round(lost, 1), "save_s": round(save, 1), "restore_s": round(restore, 1),
            "gpu_weight": round(w, 3), "cost_gpu_s": round(total, 1), "killed": not v.checkpointable}


class PreemptPolicy:
    """通用抢占框架：挑受益者 → 按代价挑牺牲者 → 检查释放的卡能否真的放下受益者 → 值不值检查。"""

    name = "none"
    max_per_round = 2

    def wants(self, job: JobInfo, view: SchedulerView) -> bool:
        return False

    def can_victimize(self, victim: JobInfo, job: JobInfo, view: SchedulerView) -> bool:
        return False

    def victim_key(self, victim: JobInfo, cost: dict, view: SchedulerView) -> tuple:
        return (cost["cost_gpu_s"],)

    def benefit(self, job: JobInfo, view: SchedulerView) -> tuple[float, dict]:
        """受益方的收益（卡·秒量级），与牺牲者总代价比较。"""
        return job.gpu_count * max(job.wait_time, 1.0), {"wait_s": round(job.wait_time, 1)}

    def plan(self, view: SchedulerView, fs: FreeState, blocked: list[Scored], placement: PlacementPolicy) -> list[Decision]:
        out: list[Decision] = []
        taken: set[int] = set()
        n = 0
        for sc in blocked:
            if n >= self.max_per_round:
                break
            job = sc.job
            if not self.wants(job, view):
                continue
            cands = []
            for v in view.running:
                if v.id in taken or not victim_eligible(v) or not self.can_victimize(v, job, view):
                    continue
                c = victim_cost(v, view.cluster)
                cands.append((self.victim_key(v, c, view), v, c))
            if not cands:
                continue
            cands.sort(key=lambda x: x[0])
            trial = fs.copy()
            chosen = []
            pl = None
            for _, v, c in cands[:12]:
                trial.release(v.id)
                chosen.append((v, c))
                pl = placement.place(job, trial, view)
                if pl is not None:
                    break
            if pl is None:
                continue
            needed = [(v, c) for v, c in chosen if set(v.gpus) & set(pl.gpus)]
            total_cost = sum(c["cost_gpu_s"] for _, c in needed)
            gain, gain_detail = self.benefit(job, view)
            worth = gain > total_cost
            verdict = {"beneficiary": job.id, "gain": round(gain, 1), "gain_detail": gain_detail,
                       "cost": round(total_cost, 1), "worth": worth,
                       "victims": [{"job": v.id, "group": v.group, **c} for v, c in needed],
                       "target_gpus": pl.gpus}
            if not worth or not needed:
                continue
            for v, c in needed:
                taken.add(v.id)
                fs.release(v.id)
                out.append(Decision(kind="preempt", job_id=v.id, beneficiary=job.id, reserve=pl.gpus,
                                    explain={"policy": self.name, "cost": c, "verdict": verdict}))
            fs.reserve(pl.gpus, job.id)
            n += 1
        return out


# ---------------------------------------------------------------- 调度器


class Scheduler:
    always = False  # 队列为空时是否也调用（测试用的脚本调度器需要）

    def __init__(self, name: str, queue: QueuePolicy, placement: PlacementPolicy,
                 backfill: str = "greedy", preempt: PreemptPolicy | None = None, label: str = ""):
        assert backfill in ("none", "greedy", "easy")
        self.name = name
        self.label = label or name
        self.queue = queue
        self.placement = placement
        self.backfill = backfill
        self.preempt = preempt

    @property
    def periodic(self) -> bool:
        return self.queue.periodic or self.preempt is not None

    def describe(self) -> dict:
        return {"name": self.name, "label": self.label, "queue": self.queue.name, "placement": self.placement.name,
                "backfill": self.backfill, "preempt": self.preempt.name if self.preempt else "none"}

    # EASY backfill：为第一个被堵住的任务预约"影子时间"，后面的任务只要不推迟它就能插空
    def _reservation(self, job: JobInfo, fs: FreeState, view: SchedulerView) -> dict:
        compat_free = len([s for s in fs.exclusive_free(job)])
        need = job.gpu_count - compat_free
        ends = []
        for r in view.running:
            n_compat = sum(1 for gid in r.gpus if view.cluster.gpus[gid].model.mem >= job.mem)
            if n_compat:
                ends.append((view.now + r.est_remaining, n_compat))
        ends.sort()
        shadow, acc = float("inf"), 0
        for t, n in ends:
            acc += n
            if acc >= need:
                shadow = t
                break
        extra = compat_free + acc - job.gpu_count if shadow != float("inf") else 0
        return {"job": job.id, "shadow": shadow, "extra": max(0, extra), "mem": job.mem}

    def _backfill_ok(self, job: JobInfo, res: dict, view: SchedulerView) -> bool:
        if view.now + job.walltime <= res["shadow"]:
            return True
        if job.gpu_count <= res["extra"]:
            res["extra"] -= job.gpu_count
            return True
        return False

    def schedule(self, view: SchedulerView) -> list[Decision]:
        if not view.pending:
            return []
        fs = FreeState(view)
        if not fs.has_room() and self.preempt is None:
            return []
        decisions: list[Decision] = []
        ordered = self.queue.order(view.pending, view)
        blocked: list[Scored] = []
        reservation = None
        room = fs.has_room()
        for rank, sc in enumerate(ordered):
            job = sc.job
            if not room:
                blocked.append(sc)
                if self.backfill == "none" or len(blocked) > 64:
                    break
                continue
            if reservation is not None and not self._backfill_ok(job, reservation, view):
                blocked.append(sc)
                continue
            if not self.queue.admit(job, view):
                continue
            pl = self.placement.place(job, fs, view)
            if pl is None:
                blocked.append(sc)
                if self.backfill == "none":
                    break
                if self.backfill == "easy" and reservation is None:
                    reservation = self._reservation(job, fs, view)
                continue
            guaranteed = self.queue.classify(job, view, fs)
            fs.apply(pl, job)
            room = fs.has_room()
            self.queue.on_start(job, view)
            decisions.append(Decision(kind="start", job_id=job.id, placement=pl, guaranteed=guaranteed, explain={
                "policy": self.name, "rank": rank + 1, "queue_len": len(ordered), "score": round(sc.score, 4),
                "breakdown": sc.breakdown, "placement": pl.to_dict(), "guaranteed": guaranteed,
                "backfilled": reservation is not None,
            }))
        if self.preempt is not None and blocked:
            decisions += self.preempt.plan(view, fs, blocked, self.placement)
        return decisions
