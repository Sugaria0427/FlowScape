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

    def __init__(self, aging_per_h: float = 0.5):
        self.aging = aging_per_h

    def score(self, j: JobInfo) -> float:
        return j.priority + self.aging * j.wait_time / 3600

    def order(self, pending, view):
        out = [Scored(j, self.score(j), {"priority": j.priority, "aging": round(self.aging * j.wait_time / 3600, 2),
                                         "why": f"优先级 {j.priority} + 老化 {self.aging * j.wait_time / 3600:.1f}"})
               for j in pending]
        out.sort(key=lambda s: (-s.score, s.job.submit))
        return out


class EDF(QueuePolicy):
    """最早截止时间优先：有 DDL 的按截止时间排在前，其余按到达顺序。"""

    name = "edf"
    label = "最早截止优先"
    periodic = True

    def order(self, pending, view):
        def key(j: JobInfo):
            if j.deadline is not None:
                return (0, j.deadline, j.submit)
            return (1, j.submit, j.id)

        out = []
        for j in sorted(pending, key=key):
            if j.deadline is not None:
                slack = j.deadline - view.now - j.walltime
                out.append(Scored(j, j.deadline, {"deadline_in_h": round((j.deadline - view.now) / 3600, 2),
                                                  "slack_h": round(slack / 3600, 2), "why": f"DDL 还剩 {(j.deadline - view.now) / 3600:.1f}h"}))
            else:
                out.append(Scored(j, 1e12 + j.submit, {"why": "无 DDL，按到达顺序"}))
        return out


def ddl_slack(j: JobInfo, now: float) -> float | None:
    """DDL 余量 = 截止时间 - 现在 - 预计剩余时长（按 walltime 保守估计）。"""
    if j.deadline is None:
        return None
    return j.deadline - now - j.est_remaining
