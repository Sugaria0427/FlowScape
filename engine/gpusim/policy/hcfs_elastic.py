"""HCFS-Elastic：分层 CFS + 弹性配额借还（本项目主打算法）。

1. 分层 vruntime（对应 Linux CFS 组调度 / cgroup cpu.weight）
   集群 → 课题组（权重 = 出资配额）→ 用户（组内等权）→ 任务。
   组 vruntime += 占用的归一化算力·秒 / 组应得份额；每次挑 vruntime 最小的组、组内 vruntime 最小的用户。
   占着卡就记账（启动、存盘期间别人也用不了），算力按型号折算：H100 一秒比 3090 一秒记得多。
2. 防"攒票"（对应 CFS 对睡眠进程的补偿上限）
   闲置后重新活跃的组：vruntime = max(自己的值, 活跃组最小值 - 补偿上限)，最多补偿约 2 小时应得份额。
3. 保底 + 借用（两层排序）
   保底层：启动后仍在配额内的任务优先，组间按"已占 / 配额"从低到高（最亏的组先上）；
   借用层：其余任务按 vruntime 分闲置卡。vruntime 只决定闲置卡怎么分，不影响保底。
   组占用 ≤ 配额时启动的任务为"保证型"，永不被抢占；超配额时用空闲卡启动的任务为"机会型"（借卡）。
   超配额且不可抢占的长任务不借卡（借了还不回来），等配额。比整个配额还大的任务在组内无占卡时视为配额内。
4. 回收（HCFSReclaim）
   配额未用满的组有任务在等且没空卡时，从超配额组的机会型任务里挑牺牲者：
   代价 = 卡比例 ×（丢失进度 + 保存 + 恢复启动），同代价先抢超用最多的组；
   受益（配额欠账 × 等待）> 代价才执行；释放的卡必须真能放下受益者。
5. DDL 紧急加速：余量 < 2h 的 DDL 任务越过组间公平排最前，按保证型处理。
6. 组内紧迫度：DDL 余量小的先上，其余先来先服务。
可选（默认关闭，多种子实验表明整体为负作用，见 docs/results.md）：
   starve_h 防饿死提级；HCFSReclaim(drain=True) 为饿死大任务排空预留一组卡。
"""

from __future__ import annotations

from collections import defaultdict

from ..model.job import JobInfo
from .base import Decision, FreeState, PreemptPolicy, QueuePolicy, Scored, SchedulerView
from .queue_basic import ddl_slack

H = 3600.0


class HCFSElastic(QueuePolicy):
    name = "hcfs"
    label = "分层 CFS + 弹性借还"
    periodic = True

    def __init__(self, clamp_h: float | None = 2.0, hierarchical: bool = True, lend: bool = True,
                 tiering: bool = True, starve_h: float | None = None, ddl_boost_h: float | None = 2.0):
        self.starve_h = starve_h  # 排队超过这么久提升为保底层（防饿死）
        self.ddl_boost_h = ddl_boost_h  # DDL 余量小于这么多小时的任务全局优先、按保证型处理
        self.clamp_h = clamp_h
        self.hierarchical = hierarchical
        self.lend = lend  # 是否允许超配额借卡
        self.lend_tiering = tiering  # 保底层优先于借用层（关掉则退化为纯 CFS 排序）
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

    def starving(self, job: JobInfo) -> bool:
        return self.starve_h is not None and job.wait_time >= self.starve_h * H

    def ddl_urgent(self, job: JobInfo, now: float) -> bool:
        if self.ddl_boost_h is None:
            return False
        s = ddl_slack(job, now)
        return s is not None and s < self.ddl_boost_h * H

    def over_quota_after(self, job: JobInfo, view: SchedulerView) -> bool:
        if self.starving(job) or self.ddl_urgent(job, view.now):
            return False  # 防饿死 / DDL 紧急：视为配额内（保证型）
        held = self.held(view, job.group)
        ent = view.entitled_gpus(job.group)
        if job.gpu_count > ent and held < 1e-6:
            return False  # 大任务豁免：比整个配额还大的任务，在组内没占卡时视为配额内，否则永远只能借卡而饿死
        return held + job.gpu_count > ent + 1e-6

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
        local_held = {g: view.usage[g].held_gpus for g in by_g}
        ents = {g: view.entitled_gpus(g) for g in by_g}
        vmin = min((self.vr_g[g] for g in self._active), default=0.0)

        def head(g):
            users = by_g[g]
            uid = min(users, key=lambda u: (local_u.get(u, 0.0), u))
            return uid, users[uid][0]

        def key(g):
            # 两层：保底层（启动后仍在配额内，最亏的组先上）→ 借用层（按 vruntime 分闲置卡）
            _, j = head(g)
            if self.ddl_urgent(j, view.now):
                return (-1, ddl_slack(j, view.now) or 0.0, local_g[g], g)  # DDL 紧急：全局最前
            big_exempt = j.gpu_count > ents[g] and local_held[g] < 1e-6
            if self.lend_tiering and self.starving(j):
                return (0, -1.0, -j.wait_time, g)  # 饿死保护的任务排在保底层最前
            if self.lend_tiering and (local_held[g] + j.gpu_count <= ents[g] + 1e-6 or big_exempt):
                return (0, local_held[g] / max(ents[g], 1e-6), local_g[g], g)
            return (1, 0.0, local_g[g], g)

        out = []
        while by_g:
            gid = min(by_g, key=key)
            tier = key(gid)[0]
            users = by_g[gid]
            uid, j = head(gid)
            users[uid].pop(0)
            if not users[uid]:
                del users[uid]
            if not users:
                del by_g[gid]
            ent = view.entitled_gpus(gid)
            used = view.usage[gid].held_gpus
            s = ddl_slack(j, view.now)
            lead_h = (local_g[gid] - vmin) / cap / H
            if tier == -1:
                why = f"DDL 紧急（余量 {(ddl_slack(j, view.now) or 0) / H:.1f}h），越过组间公平排在最前"
            elif tier == 0:
                why =f"{view.groups[gid].name}配额已用 {used:.1f}/{ent:.1f} 卡，属保底层，配额最亏的组先上"
            else:
                why = f"借用层：{view.groups[gid].name} vruntime 领先最小值 {lead_h:.2f} 集群·时，按 CFS 分闲置卡"
            if s is not None and s < 4 * H:
                why += f"，DDL 余量仅 {s / H:.1f}h 优先"
            local_held[gid] += j.gpu_count
            out.append(Scored(j, tier * 1e15 + local_g[gid], {
                "hcfs": True, "tier": {-1: "DDL紧急", 0: "保底", 1: "借用"}[tier],
                "group_vr_lead_h": round(lead_h, 3), "user_vr_h": round(local_u.get(uid, 0.0) / H, 2),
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
        if not self.lend:
            return False
        # 超配额：只允许可抢占的任务借卡；不可抢占的短任务（≤2h）也放行
        return job.preemptible or job.walltime <= 2 * H

    def classify(self, job: JobInfo, view: SchedulerView, fs: FreeState) -> bool:
        return not self.over_quota_after(job, view) or not job.preemptible

    def on_start(self, job, view):
        self._round_held[job.group] += job.gpu_count

    def state(self, view):
        """只读：供快照 / 采样展示。不能调用 update()，否则观察频率会改变调度结果。"""
        shares = self._shares(view)
        vr = {g: self.vr_g[g] + (view.usage[g].attained - self._last_g[g]) / shares[g] for g in view.groups}
        cap = view.cluster.total_capacity() or 1.0
        active = ({j.group for j in view.pending} | {j.group for j in view.running}) or set(view.groups)
        vmin = min(vr[g] for g in active)
        return {
            "vruntime_lead_h": {g: round((vr[g] - vmin) / cap / H, 3) for g in view.groups},
            "quota": {g: round(view.entitled_gpus(g), 2) for g in view.groups},
            "held": {g: round(view.usage[g].held_gpus, 2) for g in view.groups},
        }


class HCFSReclaim(PreemptPolicy):
    """配额主人回来时，收回被借走的卡。"""

    name = "hcfs_reclaim"
    max_per_round = 3

    def __init__(self, q: HCFSElastic, drain: bool = False):
        self.q = q
        self.drain = drain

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
        helped = {d.beneficiary for d in out}
        for sc in blocked if self.drain else []:
            j = sc.job
            if j.id in helped or not self.q.starving(j):
                continue
            d = drain_reservation(j, view, fs)
            if d is not None:
                out.append(d)
            break  # 每轮只为最前面的一个饿死任务排空，避免锁住整个机房
        return out


def drain_reservation(job: JobInfo, view: SchedulerView, fs: FreeState) -> Decision | None:
    """排空预留：抢不动时，挑一组"最快能腾空"的卡预留给饿死的大任务，禁止新任务再放上去。"""
    from .place import LINK_RANK, gang_candidates

    running = {r.id: r for r in view.running}

    def drain_of(gpus: list[str]) -> float:
        occupants = {jid for gid in gpus for jid in view.cluster.gpus[gid].allocs}
        return max((running[jid].est_remaining for jid in occupants if jid in running), default=0.0)

    # 粘性：已有有效预留且卡仍健康、显存够用，就继续排空同一组卡，避免半途换目标白等
    mine = [gid for gid, r in view.reservations.items() if r[0] == job.id and r[1] > view.now]
    if (len(mine) == job.gpu_count and all(view.cluster.gpus[g].healthy for g in mine)
            and all(view.cluster.gpus[g].model.mem >= job.mem for g in mine)):
        drain = drain_of(mine)
        return Decision(kind="reserve", job_id=job.id, reserve=sorted(mine), explain={
            "policy": "hcfs_drain", "drain_h": round(drain / H, 2), "gpus": sorted(mine), "shadow": view.now + drain,
            "text": f"继续为任务 #{job.id} 排空预留的 {len(mine)} 张卡（预计 {drain / H:.1f}h 后腾空）"})
    empty = fs.copy()
    for jid in running:
        empty.release(jid)
    for s in empty.slots.values():
        if s.reserved_for not in (None, job.id):
            s.reserved_for = None  # 其他预留在规划"理论可行组"时忽略
    cands = gang_candidates(job, empty, view)
    if not cands:
        return None
    best, best_key = None, None
    for c in cands:
        key = (drain_of(c["gpus"]), LINK_RANK[c["link"]], -c["rate"])
        if best_key is None or key < best_key:
            best, best_key = c, key
    assert best is not None and best_key is not None
    return Decision(kind="reserve", job_id=job.id, reserve=best["gpus"], explain={
        "policy": "hcfs_drain", "drain_h": round(best_key[0] / H, 2), "gpus": best["gpus"],
        "shadow": view.now + best_key[0],
        "text": (f"任务 #{job.id} 已等待 {job.wait_time / H:.1f}h，为它预留 {len(best['gpus'])} 张卡排空"
                 f"（预计 {best_key[0] / H:.1f}h 后腾空），期间不再往这些卡上放新任务")})
