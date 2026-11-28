"""课题组画像。"""

from __future__ import annotations

from dataclasses import dataclass, field


@dataclass
class GroupProfile:
    id: str
    name: str
    weight: float  # 出资/配额权重
    users: int
    rate_per_h: float
    mix: dict[str, float]
    diurnal: list[float]
    est_bias: tuple[float, float]  # log(walltime / 真实时长) ~ N(mu, sigma)
    split_prob: float = 0.0
    extra: dict = field(default_factory=dict)

    @staticmethod
    def from_cfg(g: dict, diurnal_table: dict[str, list[float]]) -> "GroupProfile":
        curve = g.get("diurnal", "flat")
        curve = diurnal_table[curve] if isinstance(curve, str) else curve
        mean = sum(curve) / len(curve)
        return GroupProfile(
            id=g["id"], name=g["name"], weight=float(g["weight"]), users=int(g["users"]),
            rate_per_h=float(g["rate_per_h"]), mix=dict(g["mix"]),
            diurnal=[c / mean for c in curve],
            est_bias=tuple(g.get("est_bias", [0.7, 0.3])), split_prob=float(g.get("split_prob", 0.0)),
        )

    def user_name(self, i: int) -> str:
        return f"{self.id}-u{i + 1}"


def load_groups(groups_cfg: dict) -> list[GroupProfile]:
    return [GroupProfile.from_cfg(g, groups_cfg["diurnal"]) for g in groups_cfg["groups"]]
