# FlowScape 顶层构建
.PHONY: all build daemon engine gateway web test verify-os diagrams experiments clean

all: build

build: daemon engine gateway web

daemon:
	$(MAKE) -C daemon CFLAGS='-O2 -g -Wall -Wextra -Werror'

engine:
	cd engine && uv sync -q

gateway:
	cd gateway && uv sync -q

web:
	cd web && npm install --silent && npm run build

test: daemon
	cd engine && uv run pytest -q
	cd gateway && uv run --group dev pytest -q

# 守护进程的 OS 行为（守护化、IPC、信号、监护、优雅退出），约 25 秒
verify-os: daemon
	scripts/verify_os.sh

# PlantUML 图：未安装 plantuml 时只提示不报错（Arch：sudo pacman -S plantuml）
diagrams:
	@if command -v plantuml >/dev/null 2>&1; then \
		plantuml -tpng -charset UTF-8 docs/diagrams/*.puml && echo "已生成 docs/diagrams/*.png"; \
	else \
		echo "未找到 plantuml，跳过渲染（.puml 源文件在 docs/diagrams/）。安装：sudo pacman -S plantuml"; \
	fi

# 论文用的三组实验（32 核约 5 分钟），结果写入 results/
experiments:
	cd engine && uv run gpusim experiment --policies fcfs_easy,sjf,edf,mlfq,fairshare,stride,drf,hcfs --seeds 1..5 --out ../results/main --plots
	cd engine && uv run gpusim experiment --policies hcfs,hcfs_notier,hcfs_noreclaim,hcfs_nolend,hcfs_noclamp,hcfs_flat,hcfs_firstfit,hcfs_noddl,hcfs_drain,hcfs_pack --seeds 1..5 --out ../results/ablation --plots
	cd engine && uv run gpusim experiment --scenarios baseline_day,nlp_flood,tide --policies hcfs,stride,drf,mlfq,fcfs_easy --loads 0.6,0.8,1.0,1.2,1.4 --seeds 1..3 --out ../results/loadsweep --plots

clean:
	$(MAKE) -C daemon clean
	rm -rf web/dist run
