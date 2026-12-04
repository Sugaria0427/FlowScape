"""worker 模式：作为 flowscaped 的子进程运行，通过 stdin/stdout 交换 JSON 行。

守护进程 → 引擎（stdin）：
  {"t":"tick","now":秒,"snap":bool}        推进仿真时钟；snap=true 时回一份快照
  {"t":"job","id":..,"group":..,...}       新任务（由课题组生成器进程产生，守护进程统一编号）
  {"t":"ctl","action":"set_policy","policy":"hcfs"} / node_down / node_up / add_node
  {"t":"quit"}
引擎 → 守护进程（stdout）：
  {"k":"hello",...}   启动信息（集群、课题组、可选策略）
  {"k":"ev",...}      调度事件（arrive/start/preempt/requeue/finish/...，带 explain）
  {"k":"snap",...}    集群快照（卡、队列、各组状态、KPI）
"""

from __future__ import annotations

import argparse
import json
import sys

from .config import load_scenario
from .model.job import JobSpec
from .policy.registry import list_presets, make
from .sim.engine import Engine

JOB_FIELDS = set(JobSpec.__dataclass_fields__)


def _out(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n")


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(prog="gpusim-worker")
    ap.add_argument("--scenario", default="baseline_day")
    ap.add_argument("--policy", default="hcfs")
    ap.add_argument("--id", type=int, default=0)
    args = ap.parse_args(argv)

    cfg = load_scenario(args.scenario)
    eng = Engine(cfg["cluster"], cfg["groups"], make(args.policy), record_events=False)
    eid = args.id
    eng.listeners.append(lambda rec: _out({"k": "ev", "e": eid, **rec}))
    _out({"k": "hello", "e": eid, "policy": eng.scheduler.describe(), "scenario": args.scenario,
          "groups": {g.id: {"name": g.name, "weight": g.weight} for g in eng.groups.values()},
          "nodes": [{"name": n.name, "inter": n.inter, "model": n.gpus[0].model.name, "count": len(n.gpus)}
                    for n in eng.cluster.nodes],
          "presets": [{"name": p["name"], "label": p["label"]} for p in list_presets()]})
    sys.stdout.flush()

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except json.JSONDecodeError:
            continue
        t = msg.get("t")
        if t == "tick":
            eng.advance_to(float(msg["now"]))
            if msg.get("snap"):
                _out({"k": "snap", "e": eid, **eng.snapshot()})
        elif t == "job":
            now = eng.now
            fields = {k: v for k, v in msg.items() if k in JOB_FIELDS}
            fields["submit"] = now
            rel = msg.get("deadline_rel")
            fields["deadline"] = now + float(rel) if rel is not None and float(rel) > 0 else None
            eng.submit(JobSpec(**fields))
        elif t == "ctl":
            action = msg.get("action")
            if action == "set_policy":
                eng.set_scheduler(make(msg["policy"]))
            elif action in ("node_down", "node_up", "add_node"):
                args_ = {k: v for k, v in msg.items() if k not in ("t", "action")}
                eng.control(eng.now, action, **args_)
            elif action == "snapshot":
                _out({"k": "snap", "e": eid, **eng.snapshot()})
        elif t == "quit":
            break
        sys.stdout.flush()


if __name__ == "__main__":
    main()
