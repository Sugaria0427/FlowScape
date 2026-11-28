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







