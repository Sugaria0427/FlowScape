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
    reservations: dict[str, tuple[int, float]]  # gpu_id -> (为哪个任务预留, 到期时间)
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
    __slots__ = ("id", "node", "domain", "model", "healthy", "free_mem", "allocs", "reserved_for")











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






class PreemptPolicy:
    """通用抢占框架：挑受益者 → 按代价挑牺牲者 → 检查释放的卡能否真的放下受益者 → 值不值检查。"""

    name = "none"
    max_per_round = 2







# ---------------------------------------------------------------- 调度器


class Scheduler:
    always = False  # 队列为空时是否也调用（测试用的脚本调度器需要）




    # EASY backfill：为第一个被堵住的任务预约"影子时间"，后面的任务只要不推迟它就能插空


