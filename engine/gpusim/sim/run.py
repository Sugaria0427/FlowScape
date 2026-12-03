"""批处理运行：一个场景 × 一个策略 × 一个种子 → 结果。"""

from __future__ import annotations

import time

from ..config import load_scenario
from ..policy.registry import make
from ..workload.generator import generate
from .engine import Engine


def build_engine(scenario_name: str, policy: str, seed: int | None = None, load: float | None = None,
                 record_events: bool = False) -> tuple[Engine, dict, list]:
    cfg = load_scenario(scenario_name)
    sc = cfg["scenario"]
    eng = Engine(cfg["cluster"], cfg["groups"], make(policy), record_events=record_events)
    jobs = generate(sc, cfg["groups"], seed=seed, load=load)
    eng.load(jobs)
    for e in sc.get("events", []):
        if e.get("kind") in ("node_down", "node_up", "add_node"):
            args = {k: v for k, v in e.items() if k not in ("kind", "at_h")}
            eng.control(e["at_h"] * 3600, e["kind"], **args)
    return eng, sc, jobs


def run_scenario(scenario_name: str, policy: str, seed: int | None = None, load: float | None = None,
                 record_events: bool = False, drain_h: float = 72) -> dict:
    t0 = time.perf_counter()
    eng, sc, jobs = build_engine(scenario_name, policy, seed, load, record_events)
    eng.run(sc["duration_h"] * 3600, drain=drain_h * 3600)
    summary = eng.metrics.summary
    summary["policy_desc"] = summary.pop("policy")
    summary.update({"scenario": sc["name"], "policy": policy, "seed": seed if seed is not None else sc.get("seed", 1),
                    "load": load if load is not None else sc.get("load", 1.0),
                    "wall_s": round(time.perf_counter() - t0, 2)})
    out = {"summary": summary, "timeseries": eng.metrics.samples, "jobs": eng.metrics.job_records()}
    if record_events:
        out["events"] = eng.events
        out["trajectories"] = {s.id: [seg.to_dict() for seg in s.segments] for s in eng.jobs.values()}
    return out
