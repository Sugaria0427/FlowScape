"""任务模型：真实规格（JobSpec）、运行时状态（JobState）、调度器视图（JobInfo）。

视角隔离：JobSpec.work 是真实工作量，只有仿真器知道；调度算法只能拿到 JobInfo，
JobInfo 不暴露 work / progress 的真实值，训练类任务只能看到带噪声的进度上报。
"""

from __future__ import annotations

import enum
import hashlib
from dataclasses import dataclass, field


class Status(str, enum.Enum):
    PENDING = "pending"
    RUNNING = "running"  # 持有卡（具体阶段见 Phase）
    DONE = "done"
    TIMEOUT = "timeout"
    FAILED = "failed"

    @property
    def terminal(self) -> bool:
        return self in (Status.DONE, Status.TIMEOUT, Status.FAILED)


class Phase(str, enum.Enum):
    STARTING = "starting"  # 拉环境、加载数据/模型、从 checkpoint 恢复：占卡不产出
    RUNNING = "running"
    CKPT = "ckpt"  # 周期性保存 checkpoint：暂停训练写盘
    PREEMPTING = "preempting"  # 被抢占，宽限期内保存 checkpoint 后让出


@dataclass(frozen=True)
class JobSpec:
    id: int
    group: str
    user: str
    type: str
    gpu_count: int
    mem: float  # 每卡显存 GB
    work: float  # 真实工作量，V100·秒（调度器不可见）
    walltime: float  # 用户自报的单次运行时长上限（秒），超时被强杀
    submit: float
    priority: int = 1
    deadline: float | None = None
    demand: float = 1.0  # 独占时对单卡算力的需求比例（调试任务吃不满卡）
    checkpointable: bool = True
    preemptible: bool = True
    shareable: bool = False
    reports_progress: bool = True
    startup_s: float = 60.0
    ckpt_interval_s: float = 1800.0
    need_nvlink: bool = False

    def to_dict(self) -> dict:
        return {k: getattr(self, k) for k in self.__dataclass_fields__}


@dataclass
class Segment:
    """任务轨迹中的一段：在哪些卡上、从何时到何时、处于什么阶段。"""

    start: float
    end: float | None
    phase: str
    gpus: list[str]
    rate: float = 0.0
    note: str = ""

    def to_dict(self) -> dict:
        return {"start": self.start, "end": self.end, "phase": self.phase, "gpus": self.gpus,
                "rate": round(self.rate, 4), "note": self.note}


@dataclass
class JobState:
    spec: JobSpec
    status: Status = Status.PENDING
    phase: Phase | None = None
    progress: float = 0.0  # 已完成工作量（在 phase_start 时刻的值）
    ckpt_progress: float = 0.0  # 最近一次 checkpoint 保存的进度
    phase_start: float = 0.0
    phase_end: float | None = None
    rate: float = 0.0
    gpus: list[str] = field(default_factory=list)
    last_gpus: list[str] = field(default_factory=list)
    run_start: float | None = None
    productive_start: float | None = None  # 本次运行启动完成、开始产出的时刻
    run_p0: float = 0.0  # 本次运行开始时的进度比例（从 checkpoint 恢复的位置）
    first_start: float | None = None
    finish_time: float | None = None
    last_ckpt_time: float | None = None
    queue_since: float = 0.0
    queue_time: float = 0.0
    attained: float = 0.0  # 累计获得的归一化算力服务（V100·秒当量）
    guaranteed: bool = False  # HCFS：保证型（不可抢占）/ 机会型（借卡）
    preempt_count: int = 0
    migrate_count: int = 0
    fail_count: int = 0
    run_count: int = 0
    ddl_missed: bool = False
    version: int = 0  # 事件失效用
    # 占卡时间核算（卡·秒，按占用比例加权）
    acc_startup: float = 0.0
    acc_running: float = 0.0
    acc_ckpt: float = 0.0
    acc_preempt: float = 0.0
    acc_lost: float = 0.0  # 运行过但因回滚/强杀而作废的卡·秒
    run_since_ckpt: float = 0.0  # 上次 checkpoint 以来的运行卡·秒（回滚时计入 acc_lost）
    lost_work: float = 0.0  # 作废的工作量（V100·秒）
    hold_weight: float = 0.0  # 当前占用的卡比例之和
    hold_cap: float = 0.0  # 当前占用的算力（V100 当量）
    segments: list[Segment] = field(default_factory=list)
    pending_preempt: dict | None = None
    end_reason: str = ""

    @property
    def id(self) -> int:
        return self.spec.id

    def progress_at(self, now: float) -> float:
        if self.phase == Phase.RUNNING:
            return min(self.spec.work, self.progress + self.rate * (now - self.phase_start))
        return self.progress


def _noise(job_id: int, bucket: int) -> float:
    """确定性的进度上报噪声，范围约 ±8%。"""
    h = hashlib.blake2b(f"{job_id}:{bucket}".encode(), digest_size=4).digest()
    return (int.from_bytes(h, "big") / 0xFFFFFFFF - 0.5) * 0.16


class JobInfo:
    """调度器能看到的任务信息（只读代理，不暴露真实工作量）。"""

    __slots__ = ("_s", "_now")

    def __init__(self, state: JobState, now: float):
        object.__setattr__(self, "_s", state)
        object.__setattr__(self, "_now", now)

    def __setattr__(self, key, value):
        raise AttributeError("JobInfo 是只读视图")

    # 提交时就知道的信息
    id = property(lambda self: self._s.spec.id)
    group = property(lambda self: self._s.spec.group)
    user = property(lambda self: self._s.spec.user)
    type = property(lambda self: self._s.spec.type)
    gpu_count = property(lambda self: self._s.spec.gpu_count)
    mem = property(lambda self: self._s.spec.mem)
    walltime = property(lambda self: self._s.spec.walltime)
    submit = property(lambda self: self._s.spec.submit)
    priority = property(lambda self: self._s.spec.priority)
    deadline = property(lambda self: self._s.spec.deadline)
    demand = property(lambda self: self._s.spec.demand)
    checkpointable = property(lambda self: self._s.spec.checkpointable)
    preemptible = property(lambda self: self._s.spec.preemptible)
    shareable = property(lambda self: self._s.spec.shareable)
    reports_progress = property(lambda self: self._s.spec.reports_progress)
    startup_s = property(lambda self: self._s.spec.startup_s)
    need_nvlink = property(lambda self: self._s.spec.need_nvlink)
    # 运行时可观测的信息
    status = property(lambda self: self._s.status)
    phase = property(lambda self: self._s.phase)
    gpus = property(lambda self: list(self._s.gpus))
    guaranteed = property(lambda self: self._s.guaranteed)
    attained = property(lambda self: self._s.attained)
    preempt_count = property(lambda self: self._s.preempt_count)
    run_start = property(lambda self: self._s.run_start)
    queue_since = property(lambda self: self._s.queue_since)
    hold_weight = property(lambda self: self._s.hold_weight)

    @property
    def wait_time(self) -> float:
        """本轮排队已等待的时间。"""
        return self._now - self._s.queue_since if self._s.status == Status.PENDING else 0.0

    @property
    def run_elapsed(self) -> float:
        return self._now - self._s.run_start if self._s.run_start is not None and self._s.status == Status.RUNNING else 0.0

    @property
    def ckpt_age(self) -> float:
        """距离上次 checkpoint（或本次启动）过去多久：被抢占时大约会丢这么多进度。"""
        s = self._s
        if s.status != Status.RUNNING:
            return 0.0
        ref = s.last_ckpt_time if s.last_ckpt_time is not None and s.last_ckpt_time >= (s.run_start or 0) else s.run_start
        return self._now - (ref or self._now)

    @property
    def reported_progress(self) -> float | None:
        """训练任务周期性上报的进度（0~1，带噪声）；其他任务不上报。"""
        s = self._s
        if not s.spec.reports_progress or s.spec.work <= 0:
            return None
        p = s.progress_at(self._now) / s.spec.work
        if p <= 0:
            return 0.0
        bucket = int(self._now // 300)
        return max(0.0, min(0.999, p * (1 + _noise(s.spec.id, bucket))))

    @property
    def est_remaining(self) -> float:
        """调度器估计的剩余墙钟时间：有进度上报时按进度外推，否则按 walltime 上限。"""
        s = self._s
        if s.status != Status.RUNNING:
            return self.walltime
        wall_left = max(0.0, self.walltime - self.run_elapsed)
        rp = self.reported_progress
        if rp is not None and s.productive_start is not None:
            # 按本次运行的进度增量外推（恢复点 p0 是用户日志里能看到的"从第几轮继续"）
            gained = rp - s.run_p0
            elapsed = self._now - s.productive_start
            if gained > 0.01 and elapsed > 0:
                return min(elapsed * (1 - rp) / gained, wall_left)
        return wall_left

    def __repr__(self) -> str:
        return f"JobInfo(#{self.id} {self.group}/{self.type} x{self.gpu_count} {self.status.value})"
