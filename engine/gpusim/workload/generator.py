"""按课题组画像生成任务流。

到达过程：非齐次泊松过程（thinning 采样），强度 = 基础到达率 × 负载系数 × 昼夜曲线 × 突发系数。
任务属性：按任务类型的取值范围采样；工作量取对数均匀分布（大量小任务 + 少量巨型任务）。
用户自报时长 walltime = 真实时长(按 3090 级别速度) × exp(N(mu, sigma))，并取整到 15 分钟，
偶尔会低估（→ 超时被杀）；拆单倾向高的组会把大训练拆成几个小任务提交。
"""

from __future__ import annotations

import math
import random
from dataclasses import dataclass
from typing import Any

from ..model.group import GroupProfile, load_groups
from ..model.job import JobSpec

REF_SPEED = 0.9  # 用户按"最慢那档卡"估时长


@dataclass
class Burst:
    group: str
    start: float
    end: float
    factor: float
    mix: dict[str, float] | None = None


def parse_bursts(events: list[dict]) -> list[Burst]:
    out = []
    for e in events:
        if e.get("kind") == "burst":
            s = e["at_h"] * 3600
            out.append(Burst(e["group"], s, s + e["dur_h"] * 3600, e["factor"], e.get("mix")))
    return out


def _weighted(rng: random.Random, items: list[tuple]) -> Any:
    total = sum(w for _, w in items)
    x = rng.random() * total
    for v, w in items:
        x -= w
        if x <= 0:
            return v
    return items[-1][0]


def _log_uniform(rng: random.Random, lo: float, hi: float) -> float:
    return math.exp(rng.uniform(math.log(lo), math.log(hi)))


def sample_attrs(rng: random.Random, group: GroupProfile, jtypes: dict, jtype: str, t: float) -> dict:
    """采样一个任务的属性（不含 id / 拆单）。"""
    spec = jtypes[jtype]
    gpu_count = int(_weighted(rng, [tuple(x) for x in spec["gpus"]]))
    mem = round(rng.uniform(*spec["mem"]), 1)
    work = _log_uniform(rng, *spec["work"])
    # 用户估时：按慢卡估算后乘偏差系数，取整到 15 分钟
    mu, sigma = group.est_bias
    wall = work / REF_SPEED * math.exp(rng.gauss(mu, sigma)) + spec["startup_s"]
    wall = max(900.0, math.ceil(wall / 900.0) * 900.0)
    user_weights = [(i, 1.0 / (i + 1)) for i in range(group.users)]
    user = group.user_name(int(_weighted(rng, user_weights)))
    deadline = None
    if "deadline_slack" in spec:
        deadline = t + work / REF_SPEED * rng.uniform(*spec["deadline_slack"])
    return dict(
        group=group.id, user=user, type=jtype, gpu_count=gpu_count, mem=mem, work=work,
        walltime=wall, submit=t, priority=spec["priority"], deadline=deadline, demand=spec["demand"],
        checkpointable=spec["checkpointable"], preemptible=spec["preemptible"], shareable=spec["shareable"],
        reports_progress=spec["reports_progress"], startup_s=spec["startup_s"],
        ckpt_interval_s=spec["ckpt_interval_s"], need_nvlink=spec["need_nvlink"],
    )


def split_attrs(rng: random.Random, attrs: dict) -> list[dict]:
    """拆单：把一个训练任务拆成 k 个小任务（总工作量不变，但各自排队）。"""
    k = rng.randint(2, 4)
    parts = []
    for _ in range(k):
        a = dict(attrs)
        a["work"] = attrs["work"] / k
        a["walltime"] = max(900.0, math.ceil(attrs["walltime"] / k / 900.0) * 900.0)
        parts.append(a)
    return parts


def generate(scenario: dict, groups_cfg: dict, seed: int | None = None, load: float | None = None) -> list[JobSpec]:
    seed = scenario.get("seed", 1) if seed is None else seed
    load = scenario.get("load", 1.0) if load is None else load
    duration = scenario["duration_h"] * 3600
    groups = load_groups(groups_cfg)
    jtypes = groups_cfg["job_types"]
    bursts = parse_bursts(scenario.get("events", []))
    raw: list[dict] = []
    for g in groups:
        rng = random.Random(f"{seed}:{g.id}")  # 每组独立随机流：改一个组的参数不影响其他组
        my_bursts = [b for b in bursts if b.group == g.id]
        peak = max(g.diurnal) * max([1.0] + [b.factor for b in my_bursts])
        lam_max = g.rate_per_h / 3600 * load * peak
        if lam_max <= 0:
            continue
        t = 0.0
        while True:
            t += rng.expovariate(lam_max)
            if t >= duration:
                break
            hour = int(t // 3600) % 24
            factor, mix = 1.0, g.mix
            for b in my_bursts:
                if b.start <= t < b.end:
                    factor *= b.factor
                    mix = b.mix or mix
            lam = g.rate_per_h / 3600 * load * g.diurnal[hour] * factor
            if rng.random() * lam_max > lam:
                continue
            jtype = str(_weighted(rng, list(mix.items())))
            attrs = sample_attrs(rng, g, jtypes, jtype, t)
            if jtype == "train" and rng.random() < g.split_prob:
                raw.extend(split_attrs(rng, attrs))
            else:
                raw.append(attrs)
    raw.sort(key=lambda a: (a["submit"], a["group"], a["user"]))
    return [JobSpec(id=i + 1, **a) for i, a in enumerate(raw)]


def offered_load(jobs: list[JobSpec], duration_s: float, capacity_v100: float) -> float:
    """提交负载 / 集群算力（V100 当量）：粗略衡量负载强度。"""
    demand = sum(j.work * j.gpu_count * (j.demand if j.shareable else 1.0) for j in jobs)
    return demand / (duration_s * capacity_v100)
