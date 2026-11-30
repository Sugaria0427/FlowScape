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



    # ------------------------------------------------------------ 采样



    # ------------------------------------------------------------ 汇总

