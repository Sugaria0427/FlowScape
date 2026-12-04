"""网关路径配置（可用环境变量覆盖）。"""

import os
from pathlib import Path

REPO = Path(os.environ.get("FLOWSCAPE_REPO", Path(__file__).resolve().parents[2]))
RUN_DIR = Path(os.environ.get("FLOWSCAPE_RUN", REPO / "run")).resolve()
ENGINE_DIR = Path(os.environ.get("FLOWSCAPE_ENGINE", REPO / "engine")).resolve()
DAEMON_BIN = Path(os.environ.get("FLOWSCAPE_DAEMON", REPO / "daemon" / "build" / "flowscaped")).resolve()
WEB_DIST = Path(os.environ.get("FLOWSCAPE_WEB", REPO / "web" / "dist")).resolve()
LAB_DIR = Path(os.environ.get("FLOWSCAPE_LAB", REPO / "results" / "lab")).resolve()
REPLAY_DIR = REPO / "web" / "public" / "replays"
