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


TABLE_METRICS = ["throughput_h", "avg_jct_h", "avg_wait_min", "short_avg_wait_min", "avg_slowdown", "util",
                 "eff_util", "ddl_miss_rate", "preempts", "goodput_ratio", "jain_satisfaction",
                 "min_group_satisfaction", "worst_group_slowdown"]


def _csv_list(s: str | None, conv=str) -> list:
    return [conv(x) for x in s.split(",")] if s else []


def _seeds(s: str) -> list[int]:
    if ".." in s:
        a, b = s.split("..")
        return list(range(int(a), int(b) + 1))
    return _csv_list(s, int)


def print_table(results: list[dict], metrics: list[str] = TABLE_METRICS) -> None:
    from .experiments.runner import aggregate

    agg = aggregate(results, metrics)
    scen_seen = None
    for (scen, pol, load), m in sorted(agg.items(), key=lambda x: (x[0][0], x[0][2] or 0)):
        if scen != scen_seen:
            scen_seen = scen
            print(f"\n## {scen}")
            print("policy".ljust(16) + "".join(k[:11].rjust(12) for k in metrics))
        print(pol.ljust(16) + "".join(f"{m[k][0]:.3f}".rjust(12) for k in metrics))


def cmd_experiment(args) -> None:
    from .config import list_scenarios as ls
    from .experiments.runner import run_experiment

    scen = ls() if args.scenarios == "all" else _csv_list(args.scenarios)
    pols = _csv_list(args.policies)
    loads = _csv_list(args.loads, float) if args.loads else [None]
    seeds = _seeds(args.seeds)
    total = len(scen) * len(pols) * len(loads) * len(seeds)
    print(f"共 {total} 次运行 → {args.out}")

    def prog(i, n, s):
        if i % max(1, n // 20) == 0 or i == n:
            print(f"  [{i}/{n}] {s['scenario']} {s['policy']} seed={s['seed']} ({s['wall_s']}s)", flush=True)

    res = run_experiment(scen, pols, loads, seeds, args.out, save_runs=not args.no_runs, workers=args.workers,
                         progress=prog)
    print_table(res)
    if args.plots:
        from .experiments.plots import make_all

        make_all(args.out)
        print(f"图表已写入 {args.out}/figs")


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

    e = sub.add_parser("experiment", help="批量实验：场景 × 策略 × 负载 × 种子")
    e.add_argument("--scenarios", default="all", help="逗号分隔，或 all")
    e.add_argument("--policies", required=True, help="逗号分隔")
    e.add_argument("--loads", help="逗号分隔的负载系数；缺省用场景自带值")
    e.add_argument("--seeds", default="1..3", help="如 1..5 或 1,2,3")
    e.add_argument("--out", default="results/exp")
    e.add_argument("--workers", type=int)
    e.add_argument("--no-runs", action="store_true", help="不保存每次运行的明细 JSON")
    e.add_argument("--plots", action="store_true", help="跑完直接出图")
    e.set_defaults(fn=cmd_experiment)

    g = sub.add_parser("genconf", help="导出给 C 生成器进程读取的纯文本画像")
    g.add_argument("scenario", nargs="?", default="baseline_day")
    g.set_defaults(fn=lambda a: sys.stdout.write(__import__("gpusim.workload.genconf", fromlist=["export"]).export(a.scenario)))

    w = sub.add_parser("worker", help="作为 flowscaped 子进程运行（stdin/stdout JSON 行）")
    w.add_argument("--scenario", default="baseline_day")
    w.add_argument("--policy", default="hcfs")
    w.add_argument("--id", type=int, default=0)
    w.set_defaults(fn=lambda a: __import__("gpusim.worker", fromlist=["main"]).main(
        ["--scenario", a.scenario, "--policy", a.policy, "--id", str(a.id)]))

    pl = sub.add_parser("plots", help="对已有实验目录重新出图")
    pl.add_argument("dir")
    pl.add_argument("--focus", help="CDF/时间线/负载扫描重点对比的策略，逗号分隔（≤5）")
    pl.set_defaults(fn=lambda a: [print(p) for p in __import__("gpusim.experiments.plots", fromlist=["make_all"])
                                  .make_all(a.dir, _csv_list(a.focus) or None)])

    args = ap.parse_args(argv)
    args.fn(args)


if __name__ == "__main__":
    main()
