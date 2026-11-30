"""基础排队策略：FCFS / SJF / 优先级 + 老化 / EDF。"""

from __future__ import annotations

from ..model.job import JobInfo
from .base import QueuePolicy, Scored


class FCFS(QueuePolicy):
    name = "fcfs"
    label = "先来先服务"

    def order(self, pending, view):
        return [Scored(j, j.submit, {"submit": round(j.submit, 1), "why": "先到先得"})
                for j in sorted(pending, key=lambda j: (j.submit, j.id))]


class SJF(QueuePolicy):
    """最短作业优先：只能用用户自报的 walltime（常被虚报）。"""

    name = "sjf"
    label = "短作业优先"

    def order(self, pending, view):
        key = lambda j: (j.walltime * j.gpu_count, j.submit)  # noqa: E731
        return [Scored(j, j.walltime * j.gpu_count,
                       {"est_gpu_h": round(j.walltime * j.gpu_count / 3600, 2), "why": f"自报 {j.walltime / 3600:.1f}h×{j.gpu_count} 卡，估计最短"})
                for j in sorted(pending, key=key)]


class PriorityAging(QueuePolicy):
    """静态优先级 + 老化：每等待 1 小时优先级 +aging，防止低优先级任务饿死。"""

    name = "priority"
    label = "优先级+老化"
    periodic = True





class EDF(QueuePolicy):
    """最早截止时间优先：有 DDL 的按截止时间排在前，其余按到达顺序。"""

    name = "edf"
    label = "最早截止优先"
    periodic = True



