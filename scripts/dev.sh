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

if [[ "${1:-}" == "--dev" ]]; then
  echo "==> 启动网关（后台）与 Vite 开发服务器"
  (cd gateway && uv run uvicorn gateway.app:app --port 8765) &
  GW=$!
  trap 'kill $GW 2>/dev/null; [[ -f run/flowscaped.pid ]] && kill "$(cat run/flowscaped.pid)" 2>/dev/null || true' EXIT
  (cd web && npm run dev)
else
  echo "==> 构建前端"
  (cd web && npm run build >/dev/null)
  echo "==> 启动网关：http://127.0.0.1:8765  （Ctrl+C 退出，会一并停止守护进程）"
  trap '[[ -f run/flowscaped.pid ]] && kill "$(cat run/flowscaped.pid)" 2>/dev/null || true' EXIT
  cd gateway && uv run uvicorn gateway.app:app --port 8765
fi
