"""实验室与离线回放：直接调用 gpusim（不经过守护进程）。

- 批量实验：后台线程跑 gpusim.experiments.runner（内部多进程），前端轮询进度，结果给表格/图表/CSV
- 离线回放：跑一次带事件记录的仿真，返回事件流 + 任务轨迹 + 时间序列，供"调度轨迹"页和离线演示使用
"""

from __future__ import annotations

import csv
import threading
import time
import uuid
from functools import lru_cache
from pathlib import Path

from gpusim.config import list_scenarios, load_scenario
from gpusim.experiments.runner import aggregate, run_experiment
from gpusim.model.cluster import Cluster
from gpusim.model.group import load_groups
from gpusim.policy.registry import PRESETS
from gpusim.sim.run import run_scenario
from gpusim.workload.generator import parse_bursts

from .config import LAB_DIR

MAX_RUNS = 600


# ------------------------------------------------------------ 元信息


def arrival_profile(cfg: dict) -> dict[str, list[float]]:
    """各组逐小时的期望到达率（个/时），与 workload.generator 的采样强度同一公式：
    rate_per_h × load × 昼夜曲线[小时] × 落在该小时中点的突发倍数"""
    sc = cfg["scenario"]
    bursts = parse_bursts(sc.get("events", []))
    out: dict[str, list[float]] = {}
    for g in load_groups(cfg["groups"]):
        row = []
        for h in range(int(sc["duration_h"])):
            t = h * 3600 + 1800
            factor = 1.0
            for b in bursts:
                if b.group == g.id and b.start <= t < b.end:
                    factor *= b.factor
            row.append(round(g.rate_per_h * sc.get("load", 1.0) * g.diurnal[h % 24] * factor, 3))
        out[g.id] = row
    return out


@lru_cache(maxsize=None)
def _scenario_meta(name: str) -> dict:
    cfg = load_scenario(name)
    sc = cfg["scenario"]
    # 事件去掉任务构成（mix），前端只画时间窗
    events = [{k: v for k, v in e.items() if k != "mix"} for e in sc.get("events", [])]
    return {"name": name, "title": sc.get("title", name), "description": sc.get("description", ""),
            "duration_h": sc["duration_h"], "load": sc.get("load", 1.0), "events": events,
            "arrivals": arrival_profile(cfg)}


def scenarios_meta() -> list[dict]:
    return [_scenario_meta(name) for name in list_scenarios()]


def presets_meta() -> list[dict]:
    out = []
    for name, (label, fn) in PRESETS.items():
        d = fn().describe()
        out.append({"name": name, "label": label, **{k: d[k] for k in ("queue", "placement", "backfill", "preempt")},
                    "ours": name.startswith("hcfs")})
    return out


def _curve(groups_cfg: dict, curve) -> list[float]:
    """昼夜曲线：名字 → 24 个值（均值归一为 1）。"""
    c = groups_cfg["diurnal"][curve] if isinstance(curve, str) else curve
    m = sum(c) / len(c)
    return [round(x / m, 4) for x in c]


@lru_cache(maxsize=16)
def cluster_meta(scenario: str) -> dict:
    cfg = load_scenario(scenario)
    c = Cluster(cfg["cluster"])
    groups_cfg = cfg["groups"]
    wsum = sum(g["weight"] for g in groups_cfg["groups"])
    return {
        "scenario": scenario,
        "models": {n: vars(m) for n, m in c.models.items()},
        "nodes": [{"name": n.name, "inter": n.inter, "model": n.gpus[0].model.name,
                   "gpus": [{"id": g.id, "index": g.index, "domain": g.domain} for g in n.gpus]} for n in c.nodes],
        "groups": [{"id": g["id"], "name": g["name"], "weight": g["weight"], "share": g["weight"] / wsum,
                    "users": g["users"], "rate_per_h": g["rate_per_h"], "mix": g["mix"], "diurnal_name": g.get("diurnal", "flat"),
                    "diurnal": _curve(groups_cfg, g.get("diurnal", "flat")),
                    "split_prob": g.get("split_prob", 0)} for g in groups_cfg["groups"]],
        "job_types": {k: {kk: vv for kk, vv in v.items()} for k, v in groups_cfg["job_types"].items()},
        "total_gpus": len(c.gpu_list), "total_capacity": c.total_capacity(),
    }


# ------------------------------------------------------------ 离线回放


@lru_cache(maxsize=8)
def replay(scenario: str, policy: str, seed: int, hours: float | None = None) -> dict:
    r = run_scenario(scenario, policy, seed=seed, record_events=True, drain_h=24)
    events = r["events"]
    if hours:
        events = [e for e in events if e["t"] <= hours * 3600]
    return {"scenario": scenario, "policy": policy, "seed": seed, "summary": r["summary"], "events": events,
            "trajectories": r["trajectories"], "jobs": r["jobs"], "timeseries": r["timeseries"],
            "cluster": cluster_meta(scenario)}


# ------------------------------------------------------------ 批量实验


class LabJob:
    def __init__(self, spec: dict):
        self.id = time.strftime("%m%d-%H%M%S-") + uuid.uuid4().hex[:4]
        self.spec = spec
        self.dir = LAB_DIR / self.id
        self.done = 0
        self.total = len(spec["scenarios"]) * len(spec["policies"]) * len(spec["loads"]) * len(spec["seeds"])
        self.status = "running"
        self.error = ""
        self.results: list[dict] = []
        self.started = time.time()

    def run(self) -> None:
        try:
            self.results = run_experiment(self.spec["scenarios"], self.spec["policies"], self.spec["loads"],
                                          self.spec["seeds"], str(self.dir), save_runs=False,
                                          progress=lambda i, n, s: setattr(self, "done", i))
            if self.spec.get("plots"):
                from gpusim.experiments.plots import make_all
                make_all(str(self.dir))
            self.status = "done"
        except Exception as e:  # noqa: BLE001 —— 把错误带回前端
            self.status = "error"
            self.error = repr(e)

    def view(self) -> dict:
        out = {"id": self.id, "spec": self.spec, "status": self.status, "done": self.done, "total": self.total,
               "elapsed_s": round(time.time() - self.started, 1), "error": self.error}
        if self.status == "done":
            metrics = ["throughput_h", "avg_jct_h", "avg_wait_min", "short_avg_wait_min", "avg_slowdown", "util",
                       "eff_util", "frag_idle", "ddl_miss_rate", "preempts", "goodput_ratio", "jain_satisfaction",
                       "min_group_satisfaction", "worst_group_slowdown"]
            agg = aggregate(self.results, metrics)
            out["table"] = [{"scenario": k[0], "policy": k[1], "load": k[2],
                             **{m: {"mean": v[m][0], "std": v[m][1]} for m in metrics}} for k, v in agg.items()]
            out["groups"] = _read_csv(self.dir / "groups.csv")
            out["files"] = sorted(p.relative_to(self.dir).as_posix() for p in self.dir.rglob("*")
                                  if p.is_file() and p.suffix in (".csv", ".png", ".md"))
        return out


def _read_csv(p: Path) -> list[dict]:
    if not p.exists():
        return []
    with open(p, encoding="utf-8") as f:
        return list(csv.DictReader(f))


JOBS: dict[str, LabJob] = {}
_lock = threading.Lock()


def start_lab(spec: dict) -> LabJob:
    scen_ok = set(list_scenarios())
    if not spec.get("scenarios") or not set(spec["scenarios"]) <= scen_ok:
        raise ValueError("场景无效")
    if not spec.get("policies") or not all(p in PRESETS or "@" in p for p in spec["policies"]):
        raise ValueError("策略无效")
    spec["loads"] = [float(x) for x in spec.get("loads") or []] or [None]
    spec["seeds"] = [int(x) for x in spec.get("seeds") or [1]]
    job = LabJob(spec)
    if job.total > MAX_RUNS:
        raise ValueError(f"一次最多 {MAX_RUNS} 次运行，当前 {job.total}")
    with _lock:
        if any(j.status == "running" for j in JOBS.values()):
            raise ValueError("已有实验在运行，请等待完成")
        JOBS[job.id] = job
    threading.Thread(target=job.run, daemon=True).start()
    return job
