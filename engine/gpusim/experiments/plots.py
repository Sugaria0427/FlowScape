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


def plot_metric_bars(rows, figs: Path) -> list[Path]:
    out = []
    scens = sorted({r["scenario"] for r in rows})
    pols = _policy_order(rows)
    for m in KEY_METRICS:
        label, higher = METRIC_LABEL[m]
        agg = _agg(rows, ("scenario", "policy"), m)
        ncol = min(3, len(scens))
        nrow = (len(scens) + ncol - 1) // ncol
        fig, axes = plt.subplots(nrow, ncol, figsize=(3.6 * ncol, 0.28 * len(pols) * nrow + 0.9 * nrow), squeeze=False)
        for i, s in enumerate(scens):
            ax = axes[i // ncol][i % ncol]
            vals = [agg.get((s, p), (0, 0)) for p in pols]
            colors = [HIGHLIGHT if is_ours(p) else NEUTRAL for p in pols]
            y = range(len(pols))
            ax.barh(y, [v[0] for v in vals], xerr=[v[1] for v in vals], color=colors, height=0.62,
                    error_kw={"elinewidth": 0.8, "ecolor": MUTED, "capsize": 1.5})
            ax.set_yticks(list(y), pols)
            ax.invert_yaxis()
            ax.set_title(s)
            ax.grid(axis="y", visible=False)
            best = max(vals, key=lambda v: v[0])[0] if higher else min(vals, key=lambda v: v[0])[0]
            for yi, v in zip(y, vals):
                ax.text(v[0] + v[1], yi, f" {v[0]:.3g}", va="center", fontsize=7,
                        color=INK if abs(v[0] - best) < 1e-12 else INK2,
                        fontweight="bold" if abs(v[0] - best) < 1e-12 else "normal")
        for j in range(len(scens), nrow * ncol):
            axes[j // ncol][j % ncol].axis("off")
        fig.suptitle(f"{label}（{'越高越好' if higher else '越低越好'}，均值 ± 标准差）", color=INK, fontsize=11)
        fig.tight_layout()
        p = figs / f"bar_{m}.png"
        fig.savefig(p)
        plt.close(fig)
        out.append(p)
    return out


# ------------------------------------------------------------------ 2. 组 × 策略 热力图


def plot_group_heatmaps(grows, figs: Path, metric: str = "satisfaction") -> list[Path]:
    from matplotlib.colors import LinearSegmentedColormap

    cmap = LinearSegmentedColormap.from_list("seq", SEQ)
    out = []
    for s in sorted({r["scenario"] for r in grows}):
        rs = [r for r in grows if r["scenario"] == s]
        pols = _policy_order(rs)
        agg = _agg(rs, ("policy", "group"), metric)
        names = {r["group"]: r["name"] for r in rs}
        groups = [g for g in GROUP_ORDER if g in names]
        data = [[agg.get((p, g), (float("nan"), 0))[0] for g in groups] for p in pols]
        fig, ax = plt.subplots(figsize=(1.1 * len(groups) + 2.2, 0.36 * len(pols) + 1.2))
        im = ax.imshow(data, cmap=cmap, vmin=0, vmax=1, aspect="auto")
        ax.set_xticks(range(len(groups)), [names[g] for g in groups], rotation=20, ha="right")
        ax.set_yticks(range(len(pols)), pols)
        ax.grid(False)
        for i, row in enumerate(data):
            for j, v in enumerate(row):
                ax.text(j, i, f"{v:.2f}", ha="center", va="center", fontsize=7, color="white" if v > 0.6 else INK)
        fig.colorbar(im, ax=ax, fraction=0.04, pad=0.02)
        ax.set_title(f"{s}：各组配额满足率（1 = 需求内的应得份额全部满足）")
        p = figs / f"heat_satisfaction_{s}.png"
        fig.savefig(p)
        plt.close(fig)
        out.append(p)
    return out


# ------------------------------------------------------------------ 3. 占卡时间去向（goodput 拆解）


def plot_gpu_hours(hrows, figs: Path) -> list[Path]:
    parts = [("goodput", "有效计算", "#2a78d6"), ("startup", "启动/恢复", "#9ec5f4"), ("ckpt", "保存 checkpoint", "#1baf7a"),
             ("preempt", "抢占宽限", "#eda100"), ("lost", "回滚作废", "#e34948"), ("timeout_waste", "超时作废", "#e87ba4")]
    out = []
    for s in sorted({r["scenario"] for r in hrows}):
        rs = [r for r in hrows if r["scenario"] == s]
        pols = _policy_order(rs)
        fig, ax = plt.subplots(figsize=(7, 0.34 * len(pols) + 1.2))
        left = [0.0] * len(pols)
        for key, lab, col in parts:
            agg = _agg(rs, ("policy",), key)
            vals = [agg.get((p,), (0, 0))[0] for p in pols]
            ax.barh(range(len(pols)), vals, left=left, color=col, height=0.62, label=lab, edgecolor="white", linewidth=1)
            left = [a + b for a, b in zip(left, vals)]
        ax.set_yticks(range(len(pols)), pols)
        ax.invert_yaxis()
        ax.grid(axis="y", visible=False)
        ax.set_xlabel("卡·小时")
        ax.legend(ncol=3, loc="lower center", bbox_to_anchor=(0.5, 1.0), fontsize=7)
        ax.set_title(f"{s}：占卡时间去向", pad=26)
        p = figs / f"gpu_hours_{s}.png"
        fig.savefig(p)
        plt.close(fig)
        out.append(p)
    return out


# ------------------------------------------------------------------ 4. 等待时间 CDF / 5. 各组占卡时间线（需要 runs/）


def _runs(out_dir: Path) -> dict[tuple, dict]:
    res = {}
    for p in sorted((out_dir / "runs").glob("*.json")):
        scen, pol, load, seed = p.stem.split("__")
        if seed != "s1" and (scen, pol) in {(k[0], k[1]) for k in res}:
            continue  # 时间线/CDF 用第一个种子作代表
        with open(p, encoding="utf-8") as f:
            res[(scen, pol, load, seed)] = json.load(f)
    return res






# ------------------------------------------------------------------ 6. 负载扫描




# ------------------------------------------------------------------ Markdown 表




