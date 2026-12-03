"""批量实验：场景 × 策略 × 负载 × 种子，多进程并行，输出 CSV（+ 可选每次运行的明细）。"""

from __future__ import annotations

import csv
import itertools
import json
import os
from concurrent.futures import ProcessPoolExecutor, as_completed
from pathlib import Path
from typing import Callable

# 汇总表的列（顺序即 CSV 列序）
SUMMARY_COLS = [
    "scenario", "policy", "load", "seed", "jobs", "done", "unfinished", "timeouts", "throughput_h", "makespan_h",
    "avg_jct_h", "p95_jct_h", "avg_wait_min", "p95_wait_min", "short_avg_wait_min", "short_p95_wait_min",
    "max_wait_h", "avg_slowdown", "p95_slowdown", "util", "eff_util", "frag_idle", "ddl_miss_rate",
    "preempts", "kills", "migrations", "goodput_ratio", "jain_satisfaction", "jain_slowdown",
    "worst_group_slowdown", "min_group_satisfaction", "wall_s",
]
GROUP_COLS = ["jobs", "done", "avg_wait_min", "p95_wait_min", "avg_slowdown", "p95_slowdown", "satisfaction",
              "share", "entitled_share", "preempted", "timeouts"]


def _one(task: tuple, save_dir: str | None) -> dict:
    from ..sim.run import run_scenario

    scen, pol, load, seed = task
    r = run_scenario(scen, pol, seed=seed, load=load)
    if save_dir:
        p = Path(save_dir) / f"{scen}__{pol}__l{load}__s{seed}.json"
        with open(p, "w", encoding="utf-8") as f:
            json.dump({"summary": r["summary"], "timeseries": r["timeseries"], "jobs": r["jobs"]}, f,
                      ensure_ascii=False, separators=(",", ":"))
    return r["summary"]


def run_experiment(scenarios: list[str], policies: list[str], loads: list[float | None], seeds: list[int],
                   out_dir: str, save_runs: bool = True, workers: int | None = None,
                   progress: Callable[[int, int, dict], None] | None = None) -> list[dict]:
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    runs_dir = out / "runs"
    if save_runs:
        runs_dir.mkdir(exist_ok=True)
    tasks = list(itertools.product(scenarios, policies, loads, seeds))
    workers = workers or max(1, (os.cpu_count() or 2) - 1)
    results: list[dict] = []
    with ProcessPoolExecutor(max_workers=workers) as ex:
        futs = {ex.submit(_one, t, str(runs_dir) if save_runs else None): t for t in tasks}
        for i, fut in enumerate(as_completed(futs), 1):
            s = fut.result()
            results.append(s)
            if progress:
                progress(i, len(tasks), s)
    results.sort(key=lambda s: (s["scenario"], s["policy"], s["load"], s["seed"]))
    write_csv(results, out)
    with open(out / "meta.json", "w", encoding="utf-8") as f:
        json.dump({"scenarios": scenarios, "policies": policies, "loads": loads, "seeds": seeds}, f, ensure_ascii=False)
    return results


def write_csv(results: list[dict], out: Path) -> None:
    with open(out / "summary.csv", "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(SUMMARY_COLS)
        for s in results:
            w.writerow([s.get(c) for c in SUMMARY_COLS])
    with open(out / "groups.csv", "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["scenario", "policy", "load", "seed", "group", "name"] + GROUP_COLS)
        for s in results:
            for gid, g in s["groups"].items():
                w.writerow([s["scenario"], s["policy"], s["load"], s["seed"], gid, g["name"]] + [g.get(c) for c in GROUP_COLS])
    with open(out / "gpu_hours.csv", "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        keys = list(results[0]["gpu_h"]) if results else []
        w.writerow(["scenario", "policy", "load", "seed"] + keys)
        for s in results:
            w.writerow([s["scenario"], s["policy"], s["load"], s["seed"]] + [s["gpu_h"][k] for k in keys])


def aggregate(results: list[dict], metrics: list[str]) -> dict[tuple, dict[str, tuple[float, float]]]:
    """按 (场景, 策略, 负载) 聚合多种子：返回均值与标准差。"""
    from statistics import mean, pstdev

    buckets: dict[tuple, list[dict]] = {}
    for s in results:
        buckets.setdefault((s["scenario"], s["policy"], s["load"]), []).append(s)
    out = {}
    for k, ss in buckets.items():
        out[k] = {m: (mean(x[m] for x in ss), pstdev([x[m] for x in ss]) if len(ss) > 1 else 0.0) for m in metrics}
    return out
