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
    def _job_key(self, j: JobInfo, now: float) -> tuple:
        s = ddl_slack(j, now)
        urgent = s is not None and s < 4 * H
        return (0 if urgent else 1, s if urgent else 0.0, j.submit, j.id)

    def order(self, pending, view):
        self.update(view)
        self._round_held.clear()
        shares = self._shares(view)
        cap = view.cluster.total_capacity() or 1.0
        by_g: dict[str, dict[str, list[JobInfo]]] = defaultdict(lambda: defaultdict(list))
        for j in pending:
            by_g[j.group][j.user if self.hierarchical else "_"].append(j)
        for users in by_g.values():
            for lst in users.values():
                lst.sort(key=lambda j: self._job_key(j, view.now))
        local_g = {g: self.vr_g[g] for g in by_g}
        local_u = {u: self.vr_u[u] for users in by_g.values() for u in users}
        vmin = min((self.vr_g[g] for g in self._active), default=0.0)
        out = []
        while by_g:
            gid = min(by_g, key=lambda g: (local_g[g], g))
            users = by_g[gid]
            uid = min(users, key=lambda u: (local_u.get(u, 0.0), u))
            j = users[uid].pop(0)
            if not users[uid]:
                del users[uid]
            if not users:
                del by_g[gid]
            ent = view.entitled_gpus(gid)
            used = view.usage[gid].held_gpus
            s = ddl_slack(j, view.now)
            lead_h = (local_g[gid] - vmin) / cap / H
            why = f"{view.groups[gid].name} vruntime 领先最小值 {lead_h:.2f} 集群·时，配额已用 {used:.1f}/{ent:.1f}"
            if s is not None and s < 4 * H:
                why += f"，DDL 余量仅 {s / H:.1f}h 优先"
            out.append(Scored(j, local_g[gid], {
                "hcfs": True, "group_vr_lead_h": round(lead_h, 3), "user_vr_h": round(local_u.get(uid, 0.0) / H, 2),
                "quota_used": round(used, 2), "quota": round(ent, 2), "slack_h": None if s is None else round(s / H, 2),
                "why": why}))
            # 本轮内模拟推进：按预计消耗（卡数 × 1.5 V100 当量 × min(walltime, 2h)）计入，保证组间交错
            est = j.gpu_count * 1.5 * min(j.walltime, 2 * H)
            local_g[gid] += est / shares[gid]
            if uid in local_u:
                local_u[uid] += est
        return out

    def admit(self, job, view):
        if not self.over_quota_after(job, view):
            return True
        if job.gpu_count > view.entitled_gpus(job.group) and self.held(view, job.group) < 1e-6:
            return True  # 任务本身比整个配额还大：组内没占卡时放行，否则永远排不上
        if not self.lend:
            return False
        # 超配额：只允许可抢占的任务借卡；不可抢占的短任务（≤2h）也放行
        return job.preemptible or job.walltime <= 2 * H

    def classify(self, job: JobInfo, view: SchedulerView, fs: FreeState) -> bool:
        return not self.over_quota_after(job, view) or not job.preemptible

    def on_start(self, job, view):
        self._round_held[job.group] += job.gpu_count

    def state(self, view):
        self.update(view)
        cap = view.cluster.total_capacity() or 1.0
        active = self._active or set(view.groups)
        vmin = min((self.vr_g[g] for g in active), default=0.0)
        return {
            "vruntime_lead_h": {g: round((self.vr_g[g] - vmin) / cap / H, 3) for g in view.groups},
            "quota": {g: round(view.entitled_gpus(g), 2) for g in view.groups},
            "held": {g: round(view.usage[g].held_gpus, 2) for g in view.groups},
        }


class HCFSReclaim(PreemptPolicy):
    """配额主人回来时，收回被借走的卡。"""

    name = "hcfs_reclaim"
    max_per_round = 3

    def __init__(self, q: HCFSElastic):
        self.q = q

    def _over(self, view: SchedulerView, gid: str) -> float:
        return view.usage[gid].held_gpus - view.entitled_gpus(gid)

    def wants(self, job, view):
        # 受益者必须在配额内（它启动后是保证型）
        return job.wait_time > 120 and not self.q.over_quota_after(job, view)

    def can_victimize(self, victim, job, view):
        return (not victim.guaranteed and victim.group != job.group and self._over(view, victim.group) > 1e-6)

    def victim_key(self, victim, cost, view):
        return (cost["cost_gpu_s"], -self._over(view, victim.group), -self.q.vr_g[victim.group])

    def benefit(self, job, view):
        ent = view.entitled_gpus(job.group)
        debt = max(0.0, ent - view.usage[job.group].held_gpus) / max(ent, 1e-6)
        gain = job.gpu_count * max(job.wait_time, 600.0) * (1.0 + 2.0 * debt)
        return gain, {"quota_debt": round(debt, 3), "wait_s": round(job.wait_time, 1)}

    def plan(self, view, fs, blocked, placement):
        out = super().plan(view, fs, blocked, placement)
        for d in out:
            v = next((r for r in view.running if r.id == d.job_id), None)
            if v is not None:
                d.explain["reason"] = (f"{view.groups[v.group].name}超出配额 {self._over(view, v.group):.1f} 卡，"
                                       f"该任务是机会型借卡")
        return out
