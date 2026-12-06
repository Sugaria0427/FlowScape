#!/usr/bin/env bash
# 一键启动 FlowScape：编译守护进程 → 安装依赖 → 构建前端 → 启动网关
#   scripts/dev.sh            构建前端并由网关托管，浏览器打开 http://127.0.0.1:8765
#   scripts/dev.sh --dev      网关 + Vite 开发服务器（热更新），浏览器打开 http://127.0.0.1:5173
# 守护进程由前端"启动实时仿真"按钮拉起，也可以手动：
#   ./daemon/build/flowscaped -r run -e engine -s nlp_flood -p hcfs,stride -x 120
set -euo pipefail
cd "$(dirname "$0")/.."

need() { command -v "$1" >/dev/null 2>&1 || { echo "缺少 $1：$2" >&2; exit 1; }; }
need cc   "请安装 gcc"
need make "请安装 make"
need uv   "见 https://docs.astral.sh/uv/"
need npm  "请安装 Node.js 18+"

echo "==> 编译守护进程"
make -s -C daemon CFLAGS='-O2 -g -Wall -Wextra -Werror'
echo "==> 同步 Python 依赖"
(cd engine && uv sync -q)
(cd gateway && uv sync -q)
echo "==> 安装前端依赖"
(cd web && npm install --silent)
mkdir -p run

# 退出时经控制通道让守护进程优雅退出；不直接 kill PID 文件里的 pid（守护进程被 kill -9 后
# PID 文件会残留，里面的 pid 可能已被别的进程复用）
stop_daemon() { ./daemon/build/gpuctl -r run quit >/dev/null 2>&1 || true; }

if [[ "${1:-}" == "--dev" ]]; then
  echo "==> 启动网关（后台）与 Vite 开发服务器"
  (cd gateway && uv run uvicorn gateway.app:app --port 8765) &
  GW=$!
  trap 'kill $GW 2>/dev/null; stop_daemon' EXIT
  (cd web && npm run dev)
else
  echo "==> 构建前端"
  (cd web && npm run build >/dev/null)
  echo "==> 启动网关：http://127.0.0.1:8765  （Ctrl+C 退出，会一并停止守护进程）"
  trap stop_daemon EXIT
  (cd gateway && uv run uvicorn gateway.app:app --port 8765)
fi
