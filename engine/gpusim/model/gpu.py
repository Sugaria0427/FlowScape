"""GPU 型号与单卡状态。

一张卡有三种占用模式：
- exclusive：整卡独占（默认，实验室最常见的用法）
- mig：硬件切片（仅 A100/H100），固定分区，切片粒度导致内碎片
- mps：多进程共享 SM，按显存装箱，同卡任务互相干扰
显存始终是硬约束；算力是软约束（共享时变慢）。
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field

MIG_PROFILES = (1, 2, 3, 4, 7)  # 允许的切片数（对应 1g/2g/3g/4g/7g 规格）


@dataclass(frozen=True)
class GpuModel:
    name: str
    mem: float  # GB
    speed: float  # 相对 V100 的算力
    mig: bool
    mps: bool
    nvlink: bool
    arch: int
    tier: int  # 贵重程度，1 最低


@dataclass
class Alloc:
    """一个任务在一张卡上的占用。"""

    job_id: int
    mem: float
    mode: str  # exclusive | mig | mps
    share: float  # 占用的算力比例（exclusive=1，mig=切片/7，mps=任务需求）
    slices: int = 0


@dataclass
class Gpu:
    id: str
    node: str
    index: int  # 节点内序号
    model: GpuModel
    domain: str | None  # NVLink 域 id；无 NVLink 时为 None
    healthy: bool = True
    allocs: dict[int, Alloc] = field(default_factory=dict)

    @property
    def mode(self) -> str:
        if not self.allocs:
            return "idle"
        return next(iter(self.allocs.values())).mode

    @property
    def used_mem(self) -> float:
        return sum(a.mem for a in self.allocs.values())

    @property
    def free_mem(self) -> float:
        return self.model.mem - self.used_mem

    @property
    def used_slices(self) -> int:
        return sum(a.slices for a in self.allocs.values())

    @property
    def demand_sum(self) -> float:
        return sum(a.share for a in self.allocs.values())

    @property
    def held_fraction(self) -> float:
        """这张卡被占用的比例（用于利用率统计）。"""
        if not self.allocs:
            return 0.0
        m = self.mode
        if m == "exclusive":
            return 1.0
        if m == "mig":
            return self.used_slices / 7
        return min(1.0, self.demand_sum)


def mig_slice_mem(model: GpuModel, n_slices_total: int = 7) -> float:
    """每个 MIG 切片的显存（1g.10gb @ 80G：显存按 8 份切，7 份可用）。"""
    return model.mem / (n_slices_total + 1)


def mig_slices_needed(model: GpuModel, mem: float, demand: float, n_slices_total: int = 7) -> int | None:
    """任务需要的切片数，向上取整到合法规格；装不下返回 None。"""
    need = max(math.ceil(mem / mig_slice_mem(model, n_slices_total) - 1e-9), math.ceil(demand * n_slices_total - 1e-9), 1)
    for p in MIG_PROFILES:
        if p >= need:
            return p
    return None
