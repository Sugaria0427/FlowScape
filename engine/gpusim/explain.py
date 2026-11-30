"""把调度决策翻译成中文解说（前端字幕流 / 解释卡片）。"""

from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .model.job import JobState
    from .policy.base import Decision, SchedulerView

TYPE_LABEL = {"debug": "调试", "inference": "推理", "train": "训练", "train_dist": "分布式训练", "ddl": "DDL 冲刺"}
LINK_LABEL = {"local": "单卡", "nvlink": "同 NVLink 域", "pcie": "同节点 PCIe", "ib": "跨节点 IB", "eth": "跨节点以太网"}
MODE_LABEL = {"exclusive": "独占", "mig": "MIG 切片", "mps": "MPS 合租"}


def gname(view: "SchedulerView", gid: str) -> str:
    g = view.groups.get(gid)
    return g.name if g else gid


def _gpus_text(gpus: list[str]) -> str:
    nodes: dict[str, list[str]] = {}
    for g in gpus:
        n, i = g.split("/")
        nodes.setdefault(n, []).append(i)
    return "、".join(f"{n}[{','.join(v)}]" for n, v in nodes.items())


def start_text(s: "JobState", d: "Decision", view: "SchedulerView") -> str:
    sp = s.spec
    pl = d.placement
    ex = d.explain
    parts = [f"{gname(view, sp.group)}的{TYPE_LABEL.get(sp.type, sp.type)}任务 #{sp.id}（{sp.gpu_count} 卡）"]
    why = ex.get("breakdown", {}).get("why")
    if why:
        parts.append(why)
    parts.append(f"在队列第 {ex.get('rank')}/{ex.get('queue_len')} 位被选中")
    if ex.get("backfilled"):
        parts.append("以回填方式插空")
    where = f"放到 {_gpus_text(pl.gpus)}（{MODE_LABEL.get(pl.mode, pl.mode)}，{LINK_LABEL.get(pl.link, pl.link)}）"
    if pl.note:
        where += f"，{pl.note}"
    parts.append(where)
    if "guaranteed" in ex and view is not None and ex.get("breakdown", {}).get("hcfs"):
        parts.append("保证型，不会被抢占" if d.guaranteed else "机会型借卡，配额主人回来可能被收回")
    if s.progress > 0:
        parts.append(f"从 checkpoint {s.progress / sp.work:.0%} 处恢复")
    return "，".join(parts) + "。"


def preempt_text(s: "JobState", d: "Decision", view: "SchedulerView", ben: "JobState | None") -> str:
    sp = s.spec
    c = d.explain.get("cost", {})
    v = d.explain.get("verdict", {})
    who = f"{gname(view, ben.spec.group)}的任务 #{ben.id}" if ben else "高优先级任务"
    how = "强杀（无 checkpoint，进度全部作废）" if c.get("killed") else f"优雅抢占（先存 checkpoint，约丢 {c.get('lost_s', 0) / 60:.0f} 分钟进度）"
    reason = d.explain.get("reason", "")
    return (f"为给{who}腾卡，{how}{gname(view, sp.group)}的任务 #{sp.id}"
            f"{'，' + reason if reason else ''}；收益 {v.get('gain', 0) / 3600:.1f} 卡时 > 代价 {v.get('cost', 0) / 3600:.2f} 卡时。")
