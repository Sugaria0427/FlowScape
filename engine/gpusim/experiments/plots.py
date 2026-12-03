"""论文出图：读取实验目录（summary.csv / groups.csv / gpu_hours.csv / runs/*.json），输出 PNG 与 Markdown 表。

配色约定（与前端一致）：课题组按固定顺序占用分类色板前 6 位；策略对比图中策略是坐标轴而非颜色，
统一用中性灰，本项目算法（HCFS 系列）用蓝色高亮。只有一个 y 轴，网格淡化。
"""

from __future__ import annotations

import csv
import json
from collections import defaultdict
from pathlib import Path
from statistics import mean, pstdev

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
from matplotlib import font_manager  # noqa: E402

GROUP_ORDER = ["nlp", "cv", "sys", "ug", "conf", "rl"]
GROUP_COLORS = ["#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#e87ba4", "#008300"]
SERIES = ["#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#e87ba4"]  # 折线最多 5 条
HIGHLIGHT, NEUTRAL = "#2a78d6", "#b9b8b2"
INK, INK2, MUTED, GRID = "#0b0b0b", "#52514e", "#898781", "#e1e0d9"
SEQ = ["#cde2fb", "#9ec5f4", "#6da7ec", "#3987e5", "#256abf", "#184f95", "#0d366b"]

METRIC_LABEL = {
    "throughput_h": ("吞吐量（任务/小时）", True), "avg_jct_h": ("平均完成时间 JCT（小时）", False),
    "avg_wait_min": ("平均排队等待（分钟）", False), "short_avg_wait_min": ("短任务平均等待（分钟）", False),
    "avg_slowdown": ("平均 slowdown", False), "util": ("名义利用率", True), "eff_util": ("有效利用率", True),
    "ddl_miss_rate": ("DDL 错过率", False), "preempts": ("抢占次数", False), "goodput_ratio": ("Goodput 比例", True),
    "jain_satisfaction": ("组间 Jain 公平指数", True), "min_group_satisfaction": ("最低组配额满足率", True),
    "worst_group_slowdown": ("最惨组平均 slowdown", False), "frag_idle": ("排队时空闲卡比例", False),
}
KEY_METRICS = ["avg_wait_min", "min_group_satisfaction", "jain_satisfaction", "ddl_miss_rate",
               "worst_group_slowdown", "throughput_h", "preempts", "goodput_ratio"]


def _setup_font() -> None:
    names = {f.name for f in font_manager.fontManager.ttflist}
    for cand in ("Source Han Sans CN", "Noto Sans CJK SC", "WenQuanYi Micro Hei", "SimHei"):
        if cand in names:
            plt.rcParams["font.sans-serif"] = [cand, "DejaVu Sans"]
            break
    plt.rcParams.update({
        "axes.unicode_minus": False, "axes.edgecolor": "#c3c2b7", "axes.labelcolor": INK2,
        "xtick.color": MUTED, "ytick.color": MUTED, "axes.grid": True, "grid.color": GRID, "grid.linewidth": 0.6,
        "axes.spines.top": False, "axes.spines.right": False, "figure.dpi": 150, "savefig.bbox": "tight",
        "font.size": 9, "axes.titlesize": 10, "axes.titlecolor": INK, "legend.frameon": False,
    })


def is_ours(policy: str) -> bool:
    return policy.startswith("hcfs")


def _read_csv(p: Path) -> list[dict]:
    with open(p, encoding="utf-8") as f:
        return list(csv.DictReader(f))


def _num(x):
    try:
        return float(x)
    except (TypeError, ValueError):
        return None


def _agg(rows: list[dict], keys: tuple, metric: str) -> dict[tuple, tuple[float, float]]:
    b: dict[tuple, list[float]] = defaultdict(list)
    for r in rows:
        v = _num(r[metric])
        if v is not None:
            b[tuple(r[k] for k in keys)].append(v)
    return {k: (mean(v), pstdev(v) if len(v) > 1 else 0.0) for k, v in b.items()}


def _policy_order(rows: list[dict]) -> list[str]:
    seen = []
    for r in rows:
        if r["policy"] not in seen:
            seen.append(r["policy"])
    return sorted(seen, key=lambda p: (is_ours(p), p))  # 基线在前，本项目算法在后


# ------------------------------------------------------------------ 1. 各指标 × 各场景 小多图




# ------------------------------------------------------------------ 2. 组 × 策略 热力图




# ------------------------------------------------------------------ 3. 占卡时间去向（goodput 拆解）




# ------------------------------------------------------------------ 4. 等待时间 CDF / 5. 各组占卡时间线（需要 runs/）








# ------------------------------------------------------------------ 6. 负载扫描




# ------------------------------------------------------------------ Markdown 表




