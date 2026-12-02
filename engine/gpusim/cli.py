"""命令行入口：gpusim batch / list / experiment / worker。"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from .config import list_scenarios
from .policy.registry import list_presets


def cmd_list(_args) -> None:
    print("场景：", ", ".join(list_scenarios()))
    print("策略：")
    for p in list_presets():
        print(f"  {p['name']:<14} {p['label']:<24} queue={p['queue']} place={p['placement']} "
              f"backfill={p['backfill']} preempt={p['preempt']}")


def cmd_batch(args) -> None:
    from .sim.run import run_scenario

    r = run_scenario(args.scenario, args.policy, seed=args.seed, load=args.load, record_events=args.events)
    if args.out:
        Path(args.out).parent.mkdir(parents=True, exist_ok=True)
        with open(args.out, "w", encoding="utf-8") as f:
            json.dump(r, f, ensure_ascii=False)
        print(f"已写入 {args.out}")
    s = dict(r["summary"])
    groups = s.pop("groups")
    json.dump(s, sys.stdout, ensure_ascii=False, indent=1)
    print()
    for gid, g in groups.items():
        print(f"  {g['name']:<10} 完成 {g['done']:>4}/{g['jobs']:<4} 平均等待 {g['avg_wait_min']:>8.1f} 分钟  "
              f"slowdown {g['avg_slowdown']:>7.2f}  满足率 {g['satisfaction']:.2f}  份额 {g['share']:.2f}/{g['entitled_share']:.2f}")


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(prog="gpusim", description="实验室 GPU 集群调度仿真")
    sub = ap.add_subparsers(dest="cmd", required=True)

    sub.add_parser("list", help="列出场景与策略").set_defaults(fn=cmd_list)

    b = sub.add_parser("batch", help="跑一个场景 × 一个策略")
    b.add_argument("scenario")
    b.add_argument("policy")
    b.add_argument("--seed", type=int)
    b.add_argument("--load", type=float)
    b.add_argument("--events", action="store_true", help="记录事件与任务轨迹（给前端回放）")
    b.add_argument("--out", help="结果 JSON 路径")
    b.set_defaults(fn=cmd_batch)

    args = ap.parse_args(argv)
    args.fn(args)


if __name__ == "__main__":
    main()
