"""策略预设：名字 → Scheduler 工厂。实验、前端、守护进程都按名字取策略。"""

from __future__ import annotations

from typing import Callable

from .base import Scheduler
from .place import BestFit, FirstFit, Pack, Topology, TopoHetero
from .queue_basic import EDF, FCFS, SJF, PriorityAging

PLACEMENTS = {"firstfit": FirstFit, "bestfit": BestFit, "topo": Topology, "topo_hetero": TopoHetero, "pack": Pack}

PRESETS: dict[str, tuple[str, Callable[[], Scheduler]]] = {}


def preset(name: str, label: str):
    def deco(fn: Callable[[], Scheduler]):
        PRESETS[name] = (label, fn)
        return fn
    return deco


@preset("fcfs", "FCFS（严格先来先服务）")
def _fcfs():
    return Scheduler("fcfs", FCFS(), FirstFit(), backfill="none", label="FCFS")


@preset("fcfs_easy", "FCFS + EASY 回填")
def _fcfs_easy():
    return Scheduler("fcfs_easy", FCFS(), Topology(), backfill="easy", label="FCFS+EASY")


@preset("sjf", "SJF（按自报时长）")
def _sjf():
    return Scheduler("sjf", SJF(), FirstFit(), backfill="greedy", label="SJF")


@preset("priority", "优先级 + 老化")
def _priority():
    return Scheduler("priority", PriorityAging(), FirstFit(), backfill="greedy", label="Priority+Aging")


@preset("edf", "EDF（最早截止优先）")
def _edf():
    return Scheduler("edf", EDF(), FirstFit(), backfill="greedy", label="EDF")


def make(name: str) -> Scheduler:
    """按预设名创建调度器；也支持 "排队策略名@放置策略名" 形式临时组合。"""
    if name in PRESETS:
        return PRESETS[name][1]()
    if "@" in name:
        base, pl = name.split("@", 1)
        s = make(base)
        s.placement = PLACEMENTS[pl]()
        s.name = name
        s.label = f"{s.label}@{pl}"
        return s
    raise KeyError(f"未知策略 {name}，可选：{', '.join(PRESETS)}")


def list_presets() -> list[dict]:
    return [{"name": k, "label": v[0], **v[1]().describe()} for k, v in PRESETS.items()]
