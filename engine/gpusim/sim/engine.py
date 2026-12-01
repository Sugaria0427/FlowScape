"""离散事件仿真引擎。

时间单位：仿真秒。事件放在最小堆里，advance_to(t) 处理所有 <= t 的事件；
同一时刻的事件处理完后，如有状态变化就调用一次调度器（合并调度）。

任务生命周期（GPU 任务不是普通进程）：
  PENDING → STARTING（启动/恢复，占卡不产出）→ RUNNING ⇄ CKPT（周期性保存）
          → PREEMPTING（被抢占：宽限期内保存 checkpoint）→ PENDING（回滚到 checkpoint 重新排队）
          → DONE | TIMEOUT（超过 walltime 被强杀）| FAILED（多次节点故障）
"""

from __future__ import annotations

import heapq
import math
from collections import defaultdict
from typing import Callable

from ..model.cluster import Cluster
from ..model.gpu import Alloc
from ..model.group import load_groups
from ..model.job import JobInfo, JobSpec, JobState, Phase, Segment, Status
from ..policy.base import KILL_GRACE_S, Decision, GroupUsage, Scheduler, SchedulerView
from .. import explain as X
from .metrics import Metrics

# 事件类型
ARRIVE, PHASE_END, FINISH, CKPT_DUE, TIMEOUT, DEADLINE, TICK, SAMPLE, CTL = (
    "arrive", "phase_end", "finish", "ckpt_due", "timeout", "deadline", "tick", "sample", "ctl")

USAGE_HALFLIFE_S = 12 * 3600  # Fair-share 历史用量半衰期
RESERVE_HOLD_S = 180.0  # 抢占释放的卡为受益者额外保留的时间
MAX_FAILS = 3


class Engine:
    def __init__(self, cluster_cfg: dict, groups_cfg: dict, scheduler: Scheduler, *,
                 record_events: bool = True, sched_interval: float = 60.0, sample_interval: float = 300.0,
                 start_hour: float = 0.0):
        self.cluster = Cluster(cluster_cfg)
        self.groups = {g.id: g for g in load_groups(groups_cfg)}
        self.scheduler = scheduler
        self.now = 0.0
        self.start_hour = start_hour
        self.jobs: dict[int, JobState] = {}
        self.pending: dict[int, JobState] = {}
        self.running: dict[int, JobState] = {}
        self._heap: list = []
        self._seq = 0
        self._dirty = False
        self.reservations: dict[str, tuple[int, float]] = {}
        self.usage: dict[str, GroupUsage] = {gid: GroupUsage() for gid in self.groups}
        self.user_attained: dict[str, float] = defaultdict(float)
        self.user_hist: dict[str, list[float]] = defaultdict(list)
        self.record_events = record_events
        self.events: list[dict] = []
        self.listeners: list[Callable[[dict], None]] = []
        self.sched_interval = sched_interval
        self.metrics = Metrics(self, sample_interval)
        self.sched_rounds = 0
        self.debug_checks = False
        self._push(sched_interval, TICK)
        self._push(0.0, SAMPLE)

    # ------------------------------------------------------------ 事件堆
    def _push(self, t: float, kind: str, job: int = 0, ver: int = 0, **payload) -> None:
        self._seq += 1
        heapq.heappush(self._heap, (t, self._seq, kind, job, ver, payload))

    def emit(self, ev: str, **data) -> None:
        rec = {"t": round(self.now, 2), "ev": ev, **data}
        if self.record_events:
            self.events.append(rec)
        for fn in self.listeners:
            fn(rec)

    # ------------------------------------------------------------ 外部接口
    def submit(self, spec: JobSpec) -> None:
        self.jobs[spec.id] = JobState(spec=spec)
        self._push(max(spec.submit, self.now), ARRIVE, spec.id)

    def load(self, specs: list[JobSpec]) -> None:
        for s in specs:
            self.submit(s)

    def control(self, at: float, action: str, **args) -> None:
        """导演事件 / 场景事件：node_down / node_up / add_node。"""
        self._push(max(at, self.now), CTL, action=action, args=args)

    def set_scheduler(self, scheduler: Scheduler) -> None:
        self.scheduler = scheduler
        self._dirty = True
        self.emit("policy", policy=scheduler.describe())



    # ------------------------------------------------------------ 事件处理



    # ------------------------------------------------------------ 调度



    # ------------------------------------------------------------ 资源分配


    # ------------------------------------------------------------ 状态转换







    # ------------------------------------------------------------ 控制事件


    # ------------------------------------------------------------ 自检（测试用）

    # ------------------------------------------------------------ 快照（前端 / worker）




