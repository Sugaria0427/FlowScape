"""基线抢占策略（都走 base.PreemptPolicy 的通用流程：代价、可行性、值不值）。"""

from __future__ import annotations

from ..model.job import JobInfo
from .base import PreemptPolicy, SchedulerView
from .queue_basic import ddl_slack
from .queue_fair import MLFQ

H = 3600.0


class PriorityPreempt(PreemptPolicy):
    """高优先级任务可以抢占低优先级任务。"""

    name = "priority_preempt"

    def wants(self, job, view):
        return job.priority >= 2 and job.wait_time > 300

    def can_victimize(self, victim, job, view):
        return victim.priority < job.priority


class MLFQPreempt(PreemptPolicy):
    """高级别（新来/服务少）的任务可以抢占低级别（已经跑了很久）的任务。"""

    name = "mlfq_preempt"

    def __init__(self, mlfq: MLFQ):
        self.mlfq = mlfq

    def wants(self, job, view):
        return self.mlfq.level(job) == 0 and job.wait_time > 600

    def can_victimize(self, victim, job, view):
        return self.mlfq.level(victim) >= self.mlfq.level(job) + 2

    def victim_key(self, victim, cost, view):
        return (-self.mlfq.level(victim), cost["cost_gpu_s"])


class EDFPreempt(PreemptPolicy):
    """DDL 快来不及的任务可以抢占没有 DDL 的任务。"""

    name = "edf_preempt"
    SLACK_TRIGGER = 2 * H

    def wants(self, job: JobInfo, view: SchedulerView):
        s = ddl_slack(job, view.now)
        return s is not None and s < self.SLACK_TRIGGER

    def can_victimize(self, victim, job, view):
        return victim.deadline is None

    def benefit(self, job, view):
        s = ddl_slack(job, view.now) or 0.0
        # 离截止越近收益越大：避免错过 DDL 的价值按"整个任务白做"估算
        gain = job.gpu_count * job.walltime * (2.0 if s < 0 else 1.0)
        return gain, {"slack_h": round(s / H, 2), "walltime_h": round(job.walltime / H, 2)}
