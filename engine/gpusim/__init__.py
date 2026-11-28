"""FlowScape 仿真引擎：虚拟 GPU 集群上的调度算法仿真。"""

import os
from pathlib import Path

# 仓库根目录下的 config/；可用环境变量 FLOWSCAPE_CONFIG 覆盖
CONFIG_DIR = Path(os.environ.get("FLOWSCAPE_CONFIG", Path(__file__).resolve().parents[2] / "config"))
