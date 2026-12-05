"""指标收集：时间积分 + 周期采样 + 结束汇总。

观察窗口：[0, duration] 内的吞吐量、利用率、碎片率按窗口统计；
JCT / 等待 / slowdown 统计所有已完成任务（含排空阶段）。
"""

from __future__ import annotations

import math
from collections import defaultdict
from typing import TYPE_CHECKING

from ..model.job import Phase, Status

if TYPE_CHECKING:
    from .engine import Engine

SHORT_JOB_S = 3600.0  # 理想时长 < 1h 视为短任务
USAGE_HALFLIFE_S = 12 * 3600  # Fair-share 历史用量（decayed）的半衰期


def jain(xs: list[float]) -> float:
    xs = [x for x in xs if x is not None]
    if not xs or sum(xs) == 0:
        return 1.0
    return sum(xs) ** 2 / (len(xs) * sum(x * x for x in xs))


def pct(xs: list[float], p: float) -> float:
    if not xs:
        return 0.0
    ys = sorted(xs)
    k = (len(ys) - 1) * p
    lo, hi = math.floor(k), math.ceil(k)
    return ys[lo] + (ys[hi] - ys[lo]) * (k - lo)


def mean(xs: list[float]) -> float:
    return sum(xs) / len(xs) if xs else 0.0


class Metrics:
    KEYS = ("busy", "healthy", "cap", "progress", "idle_pending")

    def __init__(self, eng: "Engine", sample_interval: float):
        self.eng = eng
        self.sample_interval = sample_interval
        self.last_t = 0.0
        self.I = dict.fromkeys(self.KEYS, 0.0)  # 全程积分
        self.W: dict[str, float] | None = None  # 截至 duration 的窗口积分
        self.sat_int: dict[str, float] = defaultdict(float)
        self.active_int: dict[str, float] = defaultdict(float)
        self.samples: list[dict] = []
        self.summary: dict = {}

    # ------------------------------------------------------------ 积分
    def _rates(self) -> dict[str, float]:
        c = self.eng.cluster
        busy = healthy = cap = idle = 0.0
        for g in c.gpu_list:
            if not g.healthy:
                continue
            healthy += 1
            cap += g.model.speed
            f = g.held_fraction
            busy += f
            if not g.allocs:
                idle += 1
        prog = sum(s.rate for s in self.eng.running.values() if s.phase == Phase.RUNNING)
        return {"busy": busy, "healthy": healthy, "cap": cap, "progress": prog,
                "idle_pending": idle if self.eng.pending else 0.0}

    def integrate(self, t: float) -> None:
        dur = getattr(self.eng, "duration", None)
        if dur is not None and self.W is None and self.last_t < dur <= t:
            self._step(dur)  # 在 duration 处切一刀，保存窗口积分
            self.W = dict(self.I)
        self._step(t)

    def _step(self, t: float) -> None:
        dt = t - self.last_t
        if dt <= 0:
            return
        r = self._rates()
        for k in self.KEYS:
            self.I[k] += r[k] * dt
        eng = self.eng
        total = r["healthy"]
        wsum = sum(g.weight for g in eng.groups.values())
        for gid, u in eng.usage.items():
            demand = u.held_gpus + u.pending_gpus
            ent = total * eng.groups[gid].weight / wsum
            target = min(ent, demand)
            if target > 1e-9:  # 只在该组有需求时统计满足率
                self.sat_int[gid] += min(1.0, u.held_gpus / target) * dt
                self.active_int[gid] += dt
            u.decayed = u.decayed * 0.5 ** (dt / USAGE_HALFLIFE_S) + u.held_cap * dt
        self.last_t = t

    # ------------------------------------------------------------ 采样
    def group_status(self) -> dict:
        eng = self.eng
        total = len(eng.cluster.healthy_gpus())
        wsum = sum(g.weight for g in eng.groups.values())
        out = {}
        for gid, g in eng.groups.items():
            u = eng.usage[gid]
            ent = total * g.weight / wsum
            demand = u.held_gpus + u.pending_gpus
            target = min(ent, demand)
            sat_now = min(1.0, u.held_gpus / target) if target > 1e-9 else 1.0
            sat_avg = self.sat_int[gid] / self.active_int[gid] if self.active_int[gid] > 0 else 1.0
            out[gid] = {"name": g.name, "weight": g.weight, "entitled": round(ent, 2), "held": round(u.held_gpus, 2),
                        "borrowed": round(max(0.0, u.held_gpus - ent), 2), "pending_jobs": u.pending_jobs,
                        "pending_gpus": u.pending_gpus, "attained_h": round(u.attained / 3600, 2),
                        "sat_now": round(sat_now, 3), "sat_avg": round(sat_avg, 3)}
        return out

    def live_kpi(self) -> dict:
        eng = self.eng
        done = [s for s in eng.jobs.values() if s.status == Status.DONE]
        hours = max(eng.now / 3600, 1e-6)
        r = self._rates()
        sats = [self.sat_int[g] / self.active_int[g] for g in eng.groups if self.active_int[g] > 0]
        return {
            "t": round(eng.now, 1), "done": len(done), "throughput_h": round(len(done) / hours, 2),
            "avg_wait_min": round(mean([s.queue_time for s in done]) / 60, 1) if done else 0.0,
            "util": round(r["busy"] / r["healthy"], 3) if r["healthy"] else 0.0,
            "eff_util": round(r["progress"] / r["cap"], 3) if r["cap"] else 0.0,
            "queue": len(eng.pending), "running": len(eng.running),
            "jain": round(jain(sats), 3),
            "ddl_missed": sum(1 for s in eng.jobs.values() if s.ddl_missed),
            "preempts": sum(s.preempt_count for s in eng.jobs.values()),
        }

    def sample(self) -> None:
        eng = self.eng
        r = self._rates()
        rec = {
            "t": eng.now, "busy": round(r["busy"], 2), "healthy": r["healthy"],
            "util": round(r["busy"] / r["healthy"], 4) if r["healthy"] else 0,
            "eff_util": round(r["progress"] / r["cap"], 4) if r["cap"] else 0,
            "queue": len(eng.pending), "pending_gpus": sum(u.pending_gpus for u in eng.usage.values()),
            "running": len(eng.running),
            "groups": {gid: {"held": round(u.held_gpus, 2), "pending": u.pending_jobs, "pending_gpus": u.pending_gpus,
                             "attained_h": round(u.attained / 3600, 3)} for gid, u in eng.usage.items()},
        }
        st = eng.scheduler.queue.state(eng.view()) if (eng.pending or eng.running) else {}
        if st:
            rec["policy_state"] = st
        self.samples.append(rec)

    # ------------------------------------------------------------ 汇总
    def finalize(self) -> dict:
        eng = self.eng
        dur = getattr(eng, "duration", eng.now)
        W = self.W or self.I
        jobs = list(eng.jobs.values())
        done = [s for s in jobs if s.status == Status.DONE]
        c = eng.cluster

        def ideal(s) -> float:
            return s.spec.work / c.ideal_rate(s.spec.type, s.spec.gpu_count) + s.spec.startup_s

        jct = [s.finish_time - s.spec.submit for s in done]
        wait = [s.queue_time for s in done]
        slow = [max(1.0, (s.finish_time - s.spec.submit) / ideal(s)) for s in done]
        short_wait = [s.queue_time for s in done if ideal(s) < SHORT_JOB_S]
        ddl_jobs = [s for s in jobs if s.spec.deadline is not None]
        occupied = sum(s.acc_startup + s.acc_running + s.acc_ckpt + s.acc_preempt for s in jobs)
        goodput = sum(s.acc_running - s.acc_lost for s in done)
        lost = sum(s.acc_lost for s in jobs)
        timeout_waste = sum(s.acc_running - s.acc_lost for s in jobs if s.status in (Status.TIMEOUT, Status.FAILED))
        unfinished_running = sum(s.acc_running - s.acc_lost for s in jobs if not s.status.terminal)

        groups = {}
        for gid, g in eng.groups.items():
            gj = [s for s in jobs if s.spec.group == gid]
            gd = [s for s in gj if s.status == Status.DONE]
            gs = [max(1.0, (s.finish_time - s.spec.submit) / ideal(s)) for s in gd]
            groups[gid] = {
                "name": g.name, "weight": g.weight, "jobs": len(gj), "done": len(gd),
                "avg_wait_min": round(mean([s.queue_time for s in gd]) / 60, 2),
                "p95_wait_min": round(pct([s.queue_time for s in gd], 0.95) / 60, 2),
                "avg_slowdown": round(mean(gs), 3), "p95_slowdown": round(pct(gs, 0.95), 3),
                "satisfaction": round(self.sat_int[gid] / self.active_int[gid], 4) if self.active_int[gid] else 1.0,
                "attained_h": round(eng.usage[gid].attained / 3600, 2),
                "preempted": sum(s.preempt_count for s in gj),
                "timeouts": sum(1 for s in gj if s.status == Status.TIMEOUT),
            }
        tot_att = sum(v["attained_h"] for v in groups.values()) or 1.0
        wsum = sum(g.weight for g in eng.groups.values())
        for gid, v in groups.items():
            v["share"] = round(v["attained_h"] / tot_att, 4)
            v["entitled_share"] = round(eng.groups[gid].weight / wsum, 4)

        done_in_window = sum(1 for s in done if s.finish_time <= dur)
        sats = [v["satisfaction"] for v in groups.values() if v["jobs"]]
        gslow = [v["avg_slowdown"] for v in groups.values() if v["done"]]
        self.summary = {
            "policy": eng.scheduler.describe(),
            "jobs": len(jobs), "done": len(done), "unfinished": sum(1 for s in jobs if not s.status.terminal),
            "timeouts": sum(1 for s in jobs if s.status == Status.TIMEOUT),
            "failed": sum(1 for s in jobs if s.status == Status.FAILED),
            "duration_h": round(dur / 3600, 2),
            "makespan_h": round(max([s.finish_time for s in done] or [0]) / 3600, 2),
            "throughput_h": round(done_in_window / (dur / 3600), 3) if dur else 0,
            "avg_jct_h": round(mean(jct) / 3600, 3), "p95_jct_h": round(pct(jct, 0.95) / 3600, 3),
            "avg_wait_min": round(mean(wait) / 60, 2), "p95_wait_min": round(pct(wait, 0.95) / 60, 2),
            "short_avg_wait_min": round(mean(short_wait) / 60, 2),
            "short_p95_wait_min": round(pct(short_wait, 0.95) / 60, 2),
            "max_wait_h": round(max(wait or [0]) / 3600, 2),
            "avg_slowdown": round(mean(slow), 3), "p95_slowdown": round(pct(slow, 0.95), 3),
            "util": round(W["busy"] / W["healthy"], 4) if W["healthy"] else 0,
            "eff_util": round(W["progress"] / W["cap"], 4) if W["cap"] else 0,
            "frag_idle": round(W["idle_pending"] / W["healthy"], 4) if W["healthy"] else 0,
            "ddl_jobs": len(ddl_jobs), "ddl_missed": sum(1 for s in ddl_jobs if s.ddl_missed),
            "ddl_miss_rate": round(sum(1 for s in ddl_jobs if s.ddl_missed) / len(ddl_jobs), 4) if ddl_jobs else 0,
            "preempts": sum(s.preempt_count for s in jobs),
            "kills": sum(s.preempt_count for s in jobs if not s.spec.checkpointable),
            "migrations": sum(s.migrate_count for s in jobs),
            "gpu_h": {
                "occupied": round(occupied / 3600, 2), "goodput": round(goodput / 3600, 2),
                "startup": round(sum(s.acc_startup for s in jobs) / 3600, 2),
                "ckpt": round(sum(s.acc_ckpt for s in jobs) / 3600, 2),
                "preempt": round(sum(s.acc_preempt for s in jobs) / 3600, 2),
                "lost": round(lost / 3600, 2), "timeout_waste": round(timeout_waste / 3600, 2),
                "unfinished": round(unfinished_running / 3600, 2),
            },
            "goodput_ratio": round(goodput / occupied, 4) if occupied else 0,
            "jain_satisfaction": round(jain(sats), 4),
            "jain_slowdown": round(jain([1 / x for x in gslow]), 4) if gslow else 1.0,
            "worst_group_slowdown": round(max(gslow or [0]), 3),
            "min_group_satisfaction": round(min(sats or [1]), 4),
            "groups": groups,
            "sched_rounds": eng.sched_rounds,
        }
        return self.summary

    def job_records(self) -> list[dict]:
        eng = self.eng
        c = eng.cluster
        out = []
        for s in eng.jobs.values():
            sp = s.spec
            ideal = sp.work / c.ideal_rate(sp.type, sp.gpu_count) + sp.startup_s
            out.append({
                "id": sp.id, "group": sp.group, "user": sp.user, "type": sp.type, "gpu_count": sp.gpu_count,
                "mem": sp.mem, "work": round(sp.work, 1), "walltime": sp.walltime, "submit": round(sp.submit, 1),
                "deadline": sp.deadline, "status": s.status.value, "first_start": s.first_start,
                "finish": s.finish_time, "queue_time": round(s.queue_time, 1),
                "jct": round(s.finish_time - sp.submit, 1) if s.finish_time else None,
                "slowdown": round(max(1.0, (s.finish_time - sp.submit) / ideal), 3) if s.status == Status.DONE else None,
                "preempts": s.preempt_count, "migrations": s.migrate_count, "fails": s.fail_count,
                "lost_work": round(s.lost_work, 1), "ddl_missed": s.ddl_missed,
                "acc": {"startup": round(s.acc_startup, 1), "running": round(s.acc_running, 1),
                        "ckpt": round(s.acc_ckpt, 1), "preempt": round(s.acc_preempt, 1), "lost": round(s.acc_lost, 1)},
            })
        return out
