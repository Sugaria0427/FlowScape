"""把课题组画像导出为 C 生成器能直接解析的纯文本（避免在 C 里解析 JSON）。

格式（每行一条，空格分隔，列表用逗号，键值对用冒号）：
  load <f>
  type <name> prio <i> demand <f> ckpt <0|1> preempt <0|1> share <0|1> report <0|1> startup <f> ckint <f>
       nvlink <0|1> mem <lo> <hi> work <lo> <hi> slack <lo> <hi> gpus <n:w,...>
  group <idx> <id> weight <f> users <i> rate <f> est <mu> <sigma> split <f> mix <type:w,...> diurnal <24 个值>
"""

from __future__ import annotations

from ..config import load_scenario
from ..model.group import load_groups


def export(scenario: str) -> str:
    cfg = load_scenario(scenario)
    gc = cfg["groups"]
    lines = [f"load {cfg['scenario'].get('load', 1.0)}"]
    for name, t in gc["job_types"].items():
        slack = t.get("deadline_slack", [0, 0])
        gpus = ",".join(f"{n}:{w}" for n, w in t["gpus"])
        lines.append(
            f"type {name} prio {t['priority']} demand {t['demand']} ckpt {int(t['checkpointable'])} "
            f"preempt {int(t['preemptible'])} share {int(t['shareable'])} report {int(t['reports_progress'])} "
            f"startup {t['startup_s']} ckint {t['ckpt_interval_s']} nvlink {int(t['need_nvlink'])} "
            f"mem {t['mem'][0]} {t['mem'][1]} work {t['work'][0]} {t['work'][1]} slack {slack[0]} {slack[1]} gpus {gpus}")
    for i, g in enumerate(load_groups(gc)):
        mix = ",".join(f"{k}:{v}" for k, v in g.mix.items())
        diurnal = ",".join(f"{x:.4f}" for x in g.diurnal)
        lines.append(f"group {i} {g.id} weight {g.weight} users {g.users} rate {g.rate_per_h} "
                     f"est {g.est_bias[0]} {g.est_bias[1]} split {g.split_prob} mix {mix} diurnal {diurnal}")
    return "\n".join(lines) + "\n"
