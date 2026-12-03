"""HCFS-Elastic：分层 CFS + 弹性配额借还（本项目主打算法）。

1. 分层 vruntime（对应 Linux CFS 组调度 / cgroup cpu.weight）
   集群 → 课题组（权重 = 出资配额）→ 用户（组内等权）→ 任务。
   组 vruntime += 占用的归一化算力·秒 / 组应得份额；每次挑 vruntime 最小的组、组内 vruntime 最小的用户。
   占着卡就记账（启动、存盘期间别人也用不了），算力按型号折算：H100 一秒比 3090 一秒记得多。
2. 防"攒票"（对应 CFS 对睡眠进程的补偿上限）
   闲置后重新活跃的组：vruntime = max(自己的值, 活跃组最小值 - 补偿上限)，最多补偿约 2 小时应得份额。
3. 保底 + 借用
   组占用 ≤ 配额时启动的任务为"保证型"，永不被抢占；超配额时用空闲卡启动的任务为"机会型"（借卡）。
   超配额且不可抢占的长任务不借卡（借了还不回来），等配额。
4. 回收（HCFSReclaim）
   配额未用满的组有任务在等且没空卡时，从超配额组的机会型任务里挑牺牲者：
   代价 = 卡比例 ×（丢失进度 + 保存 + 恢复启动），同代价先抢超用最多的组；
   受益（配额欠账 × 等待）> 代价才执行；释放的卡必须真能放下受益者。
5. 组内紧迫度：DDL 余量小的先上，其余先来先服务。
"""

from __future__ import annotations

from collections import defaultdict

from ..model.job import JobInfo
from .base import FreeState, PreemptPolicy, QueuePolicy, Scored, SchedulerView
from .queue_basic import ddl_slack

H = 3600.0


class HCFSElastic(QueuePolicy):
    name = "hcfs"
    label = "分层 CFS + 弹性借还"
    periodic = True

    def __init__(self, clamp_h: float | None = 2.0, hierarchical: bool = True, lend: bool = True):
        self.clamp_h = clamp_h
        self.hierarchical = hierarchical
        self.lend = lend  # 是否允许超配额借卡
        self.vr_g: dict[str, float] = defaultdict(float)
        self.vr_u: dict[str, float] = defaultdict(float)
        self._last_g: dict[str, float] = defaultdict(float)
        self._last_u: dict[str, float] = defaultdict(float)
        self._active: set[str] = set()
        self._t = -1.0
        self._round_held: dict[str, float] = defaultdict(float)

    # ------------------------------------------------------------ vruntime 记账
    def _shares(self, view: SchedulerView) -> dict[str, float]:
        wsum = sum(g.weight for g in view.groups.values())
        return {gid: g.weight / wsum for gid, g in view.groups.items()}

    def update(self, view: SchedulerView) -> None:
        if view.now == self._t:
            return
        self._t = view.now
        shares = self._shares(view)
        for gid, u in view.usage.items():
            d = u.attained - self._last_g[gid]
            self._last_g[gid] = u.attained
            self.vr_g[gid] += d / shares[gid]
        for user, att in view.user_attained.items():
            self.vr_u[user] += att - self._last_u[user]
            self._last_u[user] = att
        active = {j.group for j in view.pending} | {j.group for j in view.running}
        if self.clamp_h is not None:
            prev = [self.vr_g[g] for g in self._active & active] or [self.vr_g[g] for g in active]
            if prev:
                floor = min(prev) - self.clamp_h * H * view.cluster.total_capacity()
                for g in active - self._active:
                    if self.vr_g[g] < floor:
                        self.vr_g[g] = floor
        self._active = active

    # ------------------------------------------------------------ 配额
    def held(self, view: SchedulerView, gid: str) -> float:
        return view.usage[gid].held_gpus + self._round_held[gid]

    def over_quota_after(self, job: JobInfo, view: SchedulerView) -> bool:
        return self.held(view, job.group) + job.gpu_count > view.entitled_gpus(job.group) + 1e-6

    # ------------------------------------------------------------ 排序







class HCFSReclaim(PreemptPolicy):
    """配额主人回来时，收回被借走的卡。"""

    name = "hcfs_reclaim"
    max_per_round = 3







