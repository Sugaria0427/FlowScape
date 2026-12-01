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
            hl = 12 * 3600
            u.decayed = u.decayed * 0.5 ** (dt / hl) + u.held_cap * dt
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



    # ------------------------------------------------------------ 汇总

