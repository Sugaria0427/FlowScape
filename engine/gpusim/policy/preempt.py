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






class EDFPreempt(PreemptPolicy):
    """DDL 快来不及的任务可以抢占没有 DDL 的任务。"""

    name = "edf_preempt"
    SLACK_TRIGGER = 2 * H



