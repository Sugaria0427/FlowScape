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
        self.reservations: dict[str, tuple[int, float, float | None]] = {}  # gpu -> (任务, 到期, 预计腾空时刻)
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

    def advance_to(self, t_end: float) -> None:
        while self._heap and self._heap[0][0] <= t_end:
            t = self._heap[0][0]
            self.metrics.integrate(t)
            self.now = t
            while self._heap and self._heap[0][0] == t:
                _, _, kind, job, ver, payload = heapq.heappop(self._heap)
                self._handle(kind, job, ver, payload)
            if self._dirty:
                self._dirty = False
                self._schedule()
            if self.debug_checks:
                self.check_invariants()
        self.metrics.integrate(t_end)
        self.now = max(self.now, t_end)

    def run(self, duration: float, drain: float = 72 * 3600) -> None:
        """跑满 duration 后继续"排空"，直到所有任务结束或超过 drain。"""
        self.duration = duration
        self.advance_to(duration)
        step = 3600.0
        t = duration
        while t < duration + drain and any(not j.status.terminal for j in self.jobs.values()):
            t += step
            self.advance_to(t)
        self.metrics.finalize()

    # ------------------------------------------------------------ 事件处理
    def _handle(self, kind: str, jid: int, ver: int, payload: dict) -> None:
        if kind == TICK:
            if (self.pending or self.scheduler.always) and self.scheduler.periodic:
                self._dirty = True
            self._expire_reservations()
            self._push(self.now + self.sched_interval, TICK)
            return
        if kind == SAMPLE:
            self.metrics.sample()
            self._push(self.now + self.metrics.sample_interval, SAMPLE)
            return
        if kind == CTL:
            self._control(payload["action"], payload.get("args", {}))
            return
        s = self.jobs.get(jid)
        if s is None:
            return
        if kind == ARRIVE:
            self._arrive(s)
        elif kind == DEADLINE:
            if s.status != Status.DONE and not s.ddl_missed:
                s.ddl_missed = True
                self.emit("ddl_miss", job=s.id, group=s.spec.group)
        elif kind == TIMEOUT:
            if s.status == Status.RUNNING and s.run_count == payload.get("run"):
                self._terminate(s, Status.TIMEOUT, "超过 walltime 被强制终止")
        elif ver != s.version or s.status != Status.RUNNING:
            return  # 过期事件
        elif kind == PHASE_END:
            self._phase_end(s)
        elif kind == CKPT_DUE:
            self._set_phase(s, Phase.CKPT, self.cluster.save_time(s.spec.mem))
        elif kind == FINISH:
            self._flush(s)
            s.progress = s.spec.work
            self._terminate(s, Status.DONE, "完成")

    def _arrive(self, s: JobState) -> None:
        s.queue_since = self.now
        self.pending[s.id] = s
        u = self.usage[s.spec.group]
        u.pending_jobs += 1
        u.pending_gpus += s.spec.gpu_count
        if s.spec.deadline is not None:
            self._push(s.spec.deadline, DEADLINE, s.id)
        self.emit("arrive", job=s.id, **_job_brief(s))
        self._dirty = True

    def _phase_end(self, s: JobState) -> None:
        if s.phase == Phase.STARTING:
            s.productive_start = self.now
            self._set_phase(s, Phase.RUNNING)
            self._recompute(s)
            self.emit("phase", job=s.id, phase="running", rate=round(s.rate, 3))
        elif s.phase == Phase.CKPT:
            self._flush(s)
            s.ckpt_progress = s.progress
            s.last_ckpt_time = self.now
            s.run_since_ckpt = 0.0
            self.emit("ckpt", job=s.id, progress=round(s.progress / s.spec.work, 4))
            if s.pending_preempt is not None:
                self._requeue(s, "preempted")
            else:
                self._set_phase(s, Phase.RUNNING)
                self._recompute(s)
        elif s.phase == Phase.PREEMPTING:
            self._flush(s)
            if s.spec.checkpointable:
                s.ckpt_progress = s.progress
                s.last_ckpt_time = self.now
                s.run_since_ckpt = 0.0
            self._requeue(s, "preempted")

    # ------------------------------------------------------------ 调度
    def view(self) -> SchedulerView:
        now = self.now
        return SchedulerView(
            now=now,
            pending=[JobInfo(s, now) for s in self.pending.values()],
            running=[JobInfo(s, now) for s in self.running.values()],
            cluster=self.cluster, groups=self.groups, usage=self.usage,
            user_attained=self.user_attained, reservations=self.reservations,
            user_history={u: sum(v) / len(v) for u, v in self.user_hist.items() if v},
        )

    def _schedule(self) -> None:
        if not self.pending and not self.scheduler.always:
            return
        self.sched_rounds += 1
        # 让所有运行中任务的核算追到当前时刻，保证 attained / vruntime 准确
        for s in self.running.values():
            self._flush(s)
        view = self.view()
        decisions = self.scheduler.schedule(view)
        for d in decisions:
            self._apply(d, view)

    def _apply(self, d: Decision, view: SchedulerView) -> None:
        s = self.jobs[d.job_id]
        if d.kind == "start":
            if s.status != Status.PENDING:
                return
            d.explain["text"] = X.start_text(s, d, view)
            self._start(s, d)
        elif d.kind == "preempt":
            if s.status != Status.RUNNING or s.phase == Phase.PREEMPTING or s.pending_preempt is not None:
                return
            d.explain["text"] = X.preempt_text(s, d, view, self.jobs.get(d.beneficiary))
            self._begin_preempt(s, d)
        elif d.kind == "reserve":
            if s.status != Status.PENDING:
                return
            until = self.now + 2 * self.sched_interval
            prev = sorted(g for g, (j, u, _) in self.reservations.items() if j == s.id and u > self.now)
            for gid, (j, _, _) in list(self.reservations.items()):
                if j == s.id and gid not in d.reserve:
                    del self.reservations[gid]
            for gid in d.reserve:
                self.reservations[gid] = (s.id, until, d.explain.get("shadow"))
            if prev != sorted(d.reserve):
                self.emit("reserve", job=s.id, group=s.spec.group, gpus=d.reserve, explain=d.explain)

    # ------------------------------------------------------------ 资源分配
    def _allocate(self, s: JobState, gpu_ids: list[str], mode: str, slices: int) -> None:
        sp = s.spec
        affected = set()
        weight = cap = 0.0
        for gid in gpu_ids:
            g = self.cluster.gpus[gid]
            share = 1.0 if mode == "exclusive" else (slices / self.cluster.mig_slices_total if mode == "mig" else sp.demand)
            assert g.healthy and g.free_mem + 1e-9 >= sp.mem, f"显存超分: {gid}"
            assert not g.allocs or g.mode == mode, f"模式冲突: {gid}"
            g.allocs[s.id] = Alloc(s.id, sp.mem, mode, share, slices)
            frac = 1.0 if mode == "exclusive" else (slices / self.cluster.mig_slices_total if mode == "mig" else min(1.0, sp.demand))
            weight += frac
            cap += frac * g.model.speed
            if mode == "mps":
                affected.update(j for j in g.allocs if j != s.id)
            r = self.reservations.get(gid)
            if r and r[0] == s.id:
                del self.reservations[gid]
        s.gpus = list(gpu_ids)
        s.hold_weight = weight
        s.hold_cap = cap
        u = self.usage[sp.group]
        u.held_gpus += weight
        u.held_cap += cap
        for j in affected:
            self._recompute(self.jobs[j])

    def _release(self, s: JobState) -> None:
        affected = set()
        for gid in s.gpus:
            g = self.cluster.gpus[gid]
            a = g.allocs.pop(s.id, None)
            if a is not None and a.mode == "mps":
                affected.update(g.allocs.keys())
        u = self.usage[s.spec.group]
        u.held_gpus -= s.hold_weight
        u.held_cap -= s.hold_cap
        s.last_gpus = s.gpus
        s.gpus = []
        s.hold_weight = 0.0
        s.hold_cap = 0.0
        self.running.pop(s.id, None)
        for j in affected:
            self._recompute(self.jobs[j])
        self._dirty = True

    # ------------------------------------------------------------ 状态转换
    def _flush(self, s: JobState) -> None:
        """把当前阶段从 phase_start 到 now 的进度与占卡时间记账，并把锚点移到 now。"""
        dt = self.now - s.phase_start
        if dt <= 0 or s.status != Status.RUNNING:
            s.phase_start = self.now
            return
        w = s.hold_weight
        cap = s.hold_cap
        if s.phase == Phase.RUNNING:
            s.progress = min(s.spec.work, s.progress + s.rate * dt)
            s.acc_running += w * dt
            s.run_since_ckpt += w * dt
        elif s.phase == Phase.STARTING:
            s.acc_startup += w * dt
        elif s.phase == Phase.CKPT:
            s.acc_ckpt += w * dt
        elif s.phase == Phase.PREEMPTING:
            s.acc_preempt += w * dt
        # 公平性核算：占着卡就算用量（启动、保存期间别人也用不了）
        s.attained += cap * dt
        self.usage[s.spec.group].attained += cap * dt
        self.user_attained[s.spec.user] += cap * dt
        s.phase_start = self.now

    def _set_phase(self, s: JobState, phase: Phase, duration: float | None = None, note: str = "") -> None:
        self._flush(s)
        if s.segments and s.segments[-1].end is None:
            s.segments[-1].end = self.now
        s.phase = phase
        s.version += 1
        s.phase_end = self.now + duration if duration is not None else None
        s.segments.append(Segment(self.now, None, phase.value, list(s.gpus), s.rate if phase == Phase.RUNNING else 0.0, note))
        if duration is not None:
            self._push(self.now + duration, PHASE_END, s.id, s.version)
        if phase != Phase.RUNNING:
            s.rate = 0.0

    def _recompute(self, s: JobState) -> None:
        """重新计算速率并安排下一个事件（完成 或 到点保存 checkpoint）。"""
        if s.status != Status.RUNNING or s.phase != Phase.RUNNING:
            return
        self._flush(s)
        s.rate = self.cluster.job_rate(s.spec.type, s.spec.demand, s.id, s.gpus)
        if s.segments and s.segments[-1].end is None:
            seg = s.segments[-1]
            if abs(seg.rate - s.rate) > 1e-9 and seg.start < self.now:
                seg.end = self.now
                s.segments.append(Segment(self.now, None, "running", list(s.gpus), s.rate, "速率变化"))
            else:
                seg.rate = s.rate
        s.version += 1
        remaining = s.spec.work - s.progress
        t_finish = self.now + remaining / s.rate if s.rate > 0 else math.inf
        t_ckpt = math.inf
        if s.spec.checkpointable and s.spec.ckpt_interval_s > 0:
            base = max(s.last_ckpt_time or 0.0, s.productive_start or 0.0)
            t_ckpt = max(self.now, base + s.spec.ckpt_interval_s)
        if t_finish <= t_ckpt:
            self._push(t_finish, FINISH, s.id, s.version)
        else:
            self._push(t_ckpt, CKPT_DUE, s.id, s.version)

    def _start(self, s: JobState, d: Decision) -> None:
        pl = d.placement
        sp = s.spec
        self.pending.pop(s.id, None)
        u = self.usage[sp.group]
        u.pending_jobs -= 1
        u.pending_gpus -= sp.gpu_count
        s.queue_time += self.now - s.queue_since
        s.status = Status.RUNNING
        s.run_count += 1
        s.run_start = self.now
        s.productive_start = None
        if s.first_start is None:
            s.first_start = self.now
        migrated = bool(s.last_gpus) and s.progress > 0 and set(s.last_gpus) != set(pl.gpus)
        if migrated:
            s.migrate_count += 1
        s.guaranteed = d.guaranteed
        s.phase_start = self.now
        self.running[s.id] = s
        self._allocate(s, pl.gpus, pl.mode, pl.slices)
        s.run_p0 = s.progress / sp.work if sp.work else 0.0
        startup = sp.startup_s + (self.cluster.restore_time(sp.mem) if s.progress > 0 else 0.0)
        self._set_phase(s, Phase.STARTING, startup, note="恢复" if s.progress > 0 else "首次启动")
        self._push(self.now + sp.walltime, TIMEOUT, s.id, run=s.run_count)
        self.emit("start", job=s.id, group=sp.group, gpus=pl.gpus, mode=pl.mode, slices=pl.slices,
                  link=pl.link, guaranteed=d.guaranteed, migrated=migrated, startup_s=round(startup, 1),
                  resume=round(s.run_p0, 4), explain=d.explain)

    def _begin_preempt(self, s: JobState, d: Decision) -> None:
        s.pending_preempt = {"beneficiary": d.beneficiary, "explain": d.explain}
        s.preempt_count += 1
        until = self.now + RESERVE_HOLD_S
        if s.phase == Phase.CKPT:
            grace = (s.phase_end or self.now) - self.now  # 正在存盘：存完就让出
        elif s.phase == Phase.STARTING:
            grace = 0.0
        elif s.spec.checkpointable:
            grace = self.cluster.save_time(s.spec.mem)
        else:
            grace = KILL_GRACE_S
        for gid in d.reserve:
            self.reservations[gid] = (d.beneficiary, until + grace, None)
        self.emit("preempt", job=s.id, group=s.spec.group, beneficiary=d.beneficiary, grace_s=round(grace, 1),
                  killed=not s.spec.checkpointable, explain=d.explain)
        if s.phase == Phase.STARTING:
            self._requeue(s, "preempted")
        elif s.phase == Phase.RUNNING:
            self._set_phase(s, Phase.PREEMPTING, grace, note="被抢占")

    def _requeue(self, s: JobState, reason: str) -> None:
        self._flush(s)
        if s.segments and s.segments[-1].end is None:
            s.segments[-1].end = self.now
        rolled = s.progress - s.ckpt_progress
        s.lost_work += rolled
        s.acc_lost += s.run_since_ckpt
        s.run_since_ckpt = 0.0
        s.progress = s.ckpt_progress
        gpus = list(s.gpus)
        self._release(s)
        s.status = Status.PENDING
        s.phase = None
        s.rate = 0.0
        s.version += 1
        s.pending_preempt = None
        if reason == "node_down":
            s.fail_count += 1
            if s.fail_count > MAX_FAILS:
                s.status = Status.FAILED
                s.finish_time = self.now
                s.end_reason = "多次节点故障"
                self.emit("fail", job=s.id, group=s.spec.group)
                return
        s.queue_since = self.now
        self.pending[s.id] = s
        u = self.usage[s.spec.group]
        u.pending_jobs += 1
        u.pending_gpus += s.spec.gpu_count
        self.emit("requeue", job=s.id, group=s.spec.group, reason=reason, gpus=gpus,
                  lost_work=round(rolled, 1), progress=round(s.progress / s.spec.work, 4))

    def _terminate(self, s: JobState, status: Status, reason: str) -> None:
        self._flush(s)
        if s.segments and s.segments[-1].end is None:
            s.segments[-1].end = self.now
        gpus = list(s.gpus)
        self._release(s)
        s.status = status
        s.phase = None
        s.finish_time = self.now
        s.end_reason = reason
        s.version += 1
        if status == Status.DONE:
            run_time = self.now - (s.run_start or self.now)
            self.user_hist[s.spec.user].append(run_time / s.spec.walltime)
        self.emit("finish" if status == Status.DONE else "timeout", job=s.id, group=s.spec.group, gpus=gpus,
                  jct=round(self.now - s.spec.submit, 1), ddl_missed=s.ddl_missed)

    # ------------------------------------------------------------ 控制事件
    def _control(self, action: str, args: dict) -> None:
        if action == "node_down":
            node = self.cluster.node_of(args["node"])
            victims = {j for g in node.gpus for j in g.allocs}
            for g in node.gpus:
                g.healthy = False
            for j in victims:
                s = self.jobs[j]
                if s.status == Status.RUNNING:
                    self._requeue(s, "node_down")
            self.emit("node_down", node=node.name, jobs=sorted(victims))
            if args.get("dur_h"):
                self.control(self.now + args["dur_h"] * 3600, "node_up", node=node.name)
        elif action == "node_up":
            node = self.cluster.node_of(args["node"])
            for g in node.gpus:
                g.healthy = True
            self.emit("node_up", node=node.name)
        elif action == "add_node":
            node = self.cluster.add_node(args)
            self.emit("add_node", node=node.name, model=args["model"], count=args["count"])
        self._dirty = True

    def _expire_reservations(self) -> None:
        for gid in [g for g, (_, until, _) in self.reservations.items() if until <= self.now]:
            del self.reservations[gid]

    # ------------------------------------------------------------ 自检（测试用）
    def check_invariants(self) -> None:
        for g in self.cluster.gpu_list:
            assert g.used_mem <= g.model.mem + 1e-6, f"{g.id} 显存超分 {g.used_mem}/{g.model.mem}"
            modes = {a.mode for a in g.allocs.values()}
            assert len(modes) <= 1, f"{g.id} 混合模式 {modes}"
            if "exclusive" in modes:
                assert len(g.allocs) == 1, f"{g.id} 独占卡上有多个任务"
            if "mig" in modes:
                assert g.used_slices <= self.cluster.mig_slices_total, f"{g.id} MIG 切片超额"
            if g.allocs:
                assert g.healthy, f"{g.id} 故障卡上仍有任务"
        for s in self.running.values():
            assert s.status == Status.RUNNING
            assert len(s.gpus) == s.spec.gpu_count, f"#{s.id} gang 未拿齐 {len(s.gpus)}/{s.spec.gpu_count}"
            for gid in s.gpus:
                assert s.id in self.cluster.gpus[gid].allocs
        for s in self.pending.values():
            assert s.status == Status.PENDING and not s.gpus
        for s in self.jobs.values():
            assert s.ckpt_progress <= s.progress + 1e-6 <= s.spec.work + 1e-3

    # ------------------------------------------------------------ 快照（前端 / worker）
    def snapshot(self, with_jobs: bool = True) -> dict:
        gpus = []
        for n in self.cluster.nodes:
            for g in n.gpus:
                gpus.append({
                    "id": g.id, "node": g.node, "model": g.model.name, "domain": g.domain, "healthy": g.healthy,
                    "mem": g.model.mem, "mode": g.mode, "reserved": self.reservations.get(g.id, (None,))[0],
                    "allocs": [{"job": a.job_id, "group": self.jobs[a.job_id].spec.group, "mem": a.mem,
                                "share": round(a.share, 3), "slices": a.slices,
                                "phase": self.jobs[a.job_id].phase.value if self.jobs[a.job_id].phase else None}
                               for a in g.allocs.values()],
                })
        snap = {"t": round(self.now, 2), "policy": self.scheduler.describe(), "gpus": gpus,
                "groups": self.metrics.group_status(), "kpi": self.metrics.live_kpi(),
                "policy_state": self.scheduler.queue.state(self.view()) if self.pending or self.running else {}}
        if with_jobs:
            snap["pending"] = [job_public(s, self.now) for s in self.pending.values()]
            snap["running"] = [job_public(s, self.now) for s in self.running.values()]
        return snap


def _job_brief(s: JobState) -> dict:
    sp = s.spec
    return {"group": sp.group, "user": sp.user, "type": sp.type, "gpu_count": sp.gpu_count, "mem": sp.mem,
            "walltime": sp.walltime, "priority": sp.priority, "deadline": sp.deadline,
            "checkpointable": sp.checkpointable, "preemptible": sp.preemptible, "shareable": sp.shareable}


def job_public(s: JobState, now: float) -> dict:
    """前端展示用：同时给出上帝视角（真实进度/剩余）与调度器视角（上报进度/估计剩余）。"""
    info = JobInfo(s, now)
    real_p = s.progress_at(now) / s.spec.work if s.spec.work else 0
    real_left = None
    if s.status == Status.RUNNING and s.rate > 0:
        real_left = (s.spec.work - s.progress_at(now)) / s.rate
    return {
        "id": s.id, **_job_brief(s), "status": s.status.value, "phase": s.phase.value if s.phase else None,
        "gpus": s.gpus, "guaranteed": s.guaranteed, "wait": round(now - s.queue_since if s.status == Status.PENDING else 0, 1),
        "queue_time": round(s.queue_time, 1), "run_elapsed": round(info.run_elapsed, 1),
        "progress": round(real_p, 4), "reported_progress": None if info.reported_progress is None else round(info.reported_progress, 4),
        "est_remaining": round(info.est_remaining, 1), "real_remaining": None if real_left is None else round(real_left, 1),
        "rate": round(s.rate, 3), "preempt_count": s.preempt_count, "migrate_count": s.migrate_count,
        "lost_work": round(s.lost_work, 1), "submit": s.spec.submit, "work": round(s.spec.work, 1),
    }
