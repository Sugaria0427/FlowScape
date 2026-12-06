import os
import tempfile
from pathlib import Path

# 网关的路径配置在导入时读取环境变量：测试使用独立的运行目录，不碰 run/
_RUN = Path(tempfile.mkdtemp(prefix="flowscape-gw-test-"))
os.environ["FLOWSCAPE_RUN"] = str(_RUN)
os.environ["FLOWSCAPE_LAB"] = str(_RUN / "lab")
