"""策略预设：名字 → Scheduler 工厂。实验、前端、守护进程都按名字取策略。"""

from __future__ import annotations

from typing import Callable

from .base import Scheduler
from .hcfs_elastic import HCFSElastic, HCFSReclaim
from .place import BestFit, FirstFit, Pack, Topology, TopoHetero
from .preempt import EDFPreempt, MLFQPreempt, PriorityPreempt
from .queue_basic import EDF, FCFS, SJF, PriorityAging
from .queue_fair import DRF, MLFQ, FairShare, Stride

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


@preset("priority_preempt", "优先级 + 老化 + 抢占")
def _priority_preempt():
    return Scheduler("priority_preempt", PriorityAging(), Topology(), backfill="greedy",
                     preempt=PriorityPreempt(), label="Priority+Preempt")


@preset("edf", "EDF + DDL 抢占")
def _edf():
    return Scheduler("edf", EDF(), Topology(), backfill="greedy", preempt=EDFPreempt(), label="EDF")


@preset("mlfq", "MLFQ（Tiresias 式 LAS + 抢占）")
def _mlfq():
    q = MLFQ()
    return Scheduler("mlfq", q, Topology(), backfill="greedy", preempt=MLFQPreempt(q), label="MLFQ")


@preset("fairshare", "Fair-share（Slurm 式衰减用量）")
def _fairshare():
    return Scheduler("fairshare", FairShare(), Topology(), backfill="easy", label="Fair-share")


@preset("stride", "Stride（按配额分票）")
def _stride():
    return Scheduler("stride", Stride(), Topology(), backfill="greedy", label="Stride")


@preset("drf", "DRF（主导资源公平）")
def _drf():
    return Scheduler("drf", DRF(), Topology(), backfill="greedy", label="DRF")


@preset("hcfs", "HCFS-Elastic（分层 CFS + 弹性借还，本项目）")
def _hcfs():
    q = HCFSElastic()
    return Scheduler("hcfs", q, TopoHetero(), backfill="greedy", preempt=HCFSReclaim(q), label="HCFS-Elastic")


@preset("hcfs_pack", "HCFS + MIG/MPS 共享装箱（演示切片合租）")
def _hcfs_pack():
    q = HCFSElastic()
    return Scheduler("hcfs_pack", q, Pack(TopoHetero()), backfill="greedy", preempt=HCFSReclaim(q), label="HCFS+装箱")


# ---- 消融：逐项去掉 HCFS 的组成部分，看各自贡献
@preset("hcfs_noddl", "HCFS 消融：无 DDL 紧急加速")
def _hcfs_noddl():
    q = HCFSElastic(ddl_boost_h=None)
    return Scheduler("hcfs_noddl", q, TopoHetero(), backfill="greedy", preempt=HCFSReclaim(q), label="HCFS-无DDL加速")


@preset("hcfs_drain", "HCFS 变体：防饿死提级 + 排空预留")
def _hcfs_drain():
    q = HCFSElastic(starve_h=4.0)
    return Scheduler("hcfs_drain", q, TopoHetero(), backfill="greedy", preempt=HCFSReclaim(q, drain=True), label="HCFS+排空")


@preset("hcfs_notier", "HCFS 消融：纯 CFS 排序（无保底层）")
def _hcfs_notier():
    q = HCFSElastic(tiering=False)
    return Scheduler("hcfs_notier", q, TopoHetero(), backfill="greedy", preempt=HCFSReclaim(q), label="HCFS-纯CFS")


@preset("hcfs_noreclaim", "HCFS 消融：不回收借出的卡")
def _hcfs_noreclaim():
    return Scheduler("hcfs_noreclaim", HCFSElastic(), TopoHetero(), backfill="greedy", label="HCFS-无回收")


@preset("hcfs_nolend", "HCFS 消融：不允许借卡（硬配额）")
def _hcfs_nolend():
    return Scheduler("hcfs_nolend", HCFSElastic(lend=False), TopoHetero(), backfill="greedy", label="HCFS-硬配额")


@preset("hcfs_noclamp", "HCFS 消融：不限制闲置补偿")
def _hcfs_noclamp():
    q = HCFSElastic(clamp_h=None)
    return Scheduler("hcfs_noclamp", q, TopoHetero(), backfill="greedy", preempt=HCFSReclaim(q), label="HCFS-无补偿上限")


@preset("hcfs_flat", "HCFS 消融：不分用户层")
def _hcfs_flat():
    q = HCFSElastic(hierarchical=False)
    return Scheduler("hcfs_flat", q, TopoHetero(), backfill="greedy", preempt=HCFSReclaim(q), label="HCFS-单层")


@preset("hcfs_firstfit", "HCFS 消融：朴素放置（FirstFit）")
def _hcfs_firstfit():
    q = HCFSElastic()
    return Scheduler("hcfs_firstfit", q, FirstFit(), backfill="greedy", preempt=HCFSReclaim(q), label="HCFS-朴素放置")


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
