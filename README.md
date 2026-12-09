# FlowScape

FlowScape 是面向实验室多课题组共享场景的**异构 GPU 集群调度仿真与策略对照平台**。它在虚拟集群上用离散事件仿真运行多种调度算法，把排队、上卡、抢占、借还卡的全过程实时可视化，并用统一指标比较各策略的效率与公平性。

集群、显卡与任务是模拟的；守护进程、进程间通信、共享内存与信号处理是真实的操作系统机制。

![指挥中心](docs/figures/live.png)

## 功能

- **异构集群建模**：H100、A100、V100、RTX 4090/3090 等多种型号，NVLink 拓扑，MIG 切片与 MPS 共享。
- **课题组负载**：六个课题组各有配额、任务画像与昼夜到达曲线，按非齐次泊松过程生成训练、推理、调试等任务。
- **调度策略**：FCFS（含 EASY 回填）、SJF、优先级老化、EDF、MLFQ、Fair-share、Stride、DRF，以及本项目的 **HCFS-Elastic**（分层公平 + 弹性借还卡）和它的 8 个消融变体。排队、放置、回填、抢占四个环节可自由组合。
- **可解释调度**：每条决策附带打分拆解、候选卡与抢占代价，界面以中文字幕和解释卡片展示。
- **实时仿真**：C 守护进程托管生成器与引擎子进程，可在运行中调速、暂停、切换策略、制造突发负载或节点故障。
- **双策略对决**：同一任务流、同一时钟下并排运行两种策略，逐项计分。
- **离线回放与批量实验**：任意场景、策略、时刻可直接回放；批量实验按场景 × 策略 × 负载 × 种子运行，输出 CSV、对比图与汇总表。

## 系统架构

```
 课题组生成器进程 ×6 ──SysV 消息队列──▶ flowscaped（C 守护进程）
                                         │  recv / clock / reader / control 线程
                                         │  supervisor：回收并重启子进程
                  管道（JSON 行）◀────────┤
   调度引擎 gpusim ×1~2（Python）          │ POSIX 共享内存 /flowscape
                                         ▼
                 网关（FastAPI）：共享内存 → WebSocket；控制转发；回放与实验室
                                         │ HTTP / WebSocket
                                         ▼
                 Web 控制台（React + PixiJS + ECharts）
```

控制命令由网关或 `gpuctl` 经 Unix 域套接字发给守护进程。离线回放与批量实验由网关或命令行直接调用引擎，不经过守护进程。详见 [系统架构](docs/architecture.md) 与 [组件图](docs/diagrams/component.png)。

## 目录结构

| 路径 | 内容 |
| --- | --- |
| `config/` | 集群规格、课题组画像与 6 个预设场景 |
| `engine/` | 调度引擎 `gpusim`：资源模型、负载生成、调度策略、仿真内核、指标与批量实验 |
| `daemon/` | 守护进程 `flowscaped` 与控制工具 `gpuctl`（C） |
| `gateway/` | 网关（FastAPI） |
| `web/` | Web 控制台（React + TypeScript） |
| `scripts/` | 一键启动与 OS 行为验证脚本 |
| `docs/` | 架构、OS 原理、仿真假设、实验结果与演示说明 |
| `需求分析/`、`概要设计/`、`详细设计/` | 需求规格、概要设计与详细设计说明书 |

## 环境要求

- Linux（依赖 `/proc`、`/dev/shm` 与 System V IPC）
- gcc 与 make
- Python 3.11 及以上，[uv](https://docs.astral.sh/uv/)
- Node.js 18 及以上与 npm
- 可选：PlantUML（重新渲染 `docs/diagrams/` 下的图）

## 快速开始

```bash
scripts/dev.sh          # 编译、安装依赖、构建前端并启动网关
```

浏览器打开 <http://127.0.0.1:8765>。在“指挥中心”选择场景与策略，点“启动实时仿真”即可；不启动守护进程也可以直接离线回放。按 Ctrl+C 退出时守护进程会一并停止。

前端开发时使用 `scripts/dev.sh --dev`，打开 <http://127.0.0.1:5173>（Vite 热更新）。

| 页面 | 作用 |
| --- | --- |
| 指挥中心 `/` | 实时或回放观察集群、队列与调度解说；导演面板注入突发负载与故障 |
| 算法对决 `/duel` | 两种策略同步对照与计分 |
| 公平性 `/fairness` | 各组配额满足率、份额与 Jain 指数 |
| 调度轨迹 `/timeline` | 任务在各卡上的排队、运行、抢占与恢复过程 |
| 实验室 `/lab` | 提交批量实验，查看结果表与名次矩阵，下载 CSV |
| 集群与课题组 `/cluster` | 机房布局、配额构成与课题组负载画像 |

## 构建与测试

| 命令 | 作用 |
| --- | --- |
| `make build` | 编译守护进程、同步 Python 依赖、构建前端 |
| `make test` | 引擎与网关的单元测试和集成测试 |
| `cd web && npm test` | 前端测试 |
| `make verify-os` | 逐项验证守护化、IPC、信号、监护与优雅退出（约 25 秒） |
| `make experiments` | 复现三组论文实验，结果写入 `results/` |
| `make diagrams` | 渲染 PlantUML 图 |
| `make clean` | 清理构建产物与运行目录 |

## 命令行

```bash
# 调度引擎
cd engine
uv run gpusim list                                   # 列出场景与策略预设
uv run gpusim batch nlp_flood hcfs --seed 1          # 单次无头运行
uv run gpusim experiment --scenarios tide --policies hcfs,stride,drf --seeds 1..3 --plots

# 守护进程（通常由界面拉起，也可手动启动）
./daemon/build/flowscaped -r run -e engine -s nlp_flood -p hcfs,stride -x 120
./daemon/build/gpuctl -r run status                  # 查看状态
./daemon/build/gpuctl -r run burst nlp 8             # NLP 组到达率 ×8
./daemon/build/gpuctl -r run quit                    # 优雅退出
```

`gpuctl` 还支持 `speed`、`pause`、`resume`、`policy`、`calm`、`node_down`、`node_up`、`add_node` 等命令，完整说明见 [守护进程与进程托管](详细设计/daemon/进程托管.md)。

## 实验结果

在 40 卡、6 课题组的默认集群上，每个“场景 × 策略”跑 5 个随机种子：HCFS-Elastic 在 6 个场景中的 5 个里取得最高的最低组配额满足率，比最好的基线高 4%～12%；代价是平均排队时间更长，并有少量抢占开销。完整数据、图表与分析见 [实验结果与分析](docs/results.md)。

## 文档

| 文档 | 内容 |
| --- | --- |
| [需求规格说明书](需求分析/需求规格说明书.md) | 角色、用例、功能与非功能需求、验收条件 |
| [概要设计说明书](概要设计/概要设计.md) | 技术选型、总体架构、模块划分、数据与接口 |
| [详细设计说明书](详细设计/详细设计.md) | 各模块实现契约与验收方法 |
| [系统架构](docs/architecture.md) | 进程结构、协议与调度框架 |
| [OS 原理](docs/os-principles.md) | 守护进程用到的操作系统机制 |
| [仿真假设](docs/assumptions.md) | 模型参数与取值依据 |
| [演示说明](docs/demo.md) | 演示顺序与操作要点 |

## 开发规范

- **流程**：需求分析 → 概要设计 → 详细设计 → 编码 → 测试与验收，每个阶段的产出经组内评审后进入下一阶段。
- **分支**：`main` 保持可构建、可运行；新功能在 `feature/<主题>`、缺陷修复在 `fix/<主题>`、调研在 `research/<主题>` 分支开发，完成后以合并提交并入 `main`。
- **提交信息**：遵循 [Conventional Commits](https://www.conventionalcommits.org/zh-hans/)，格式为 `类型(范围): 中文描述`，类型包括 `feat`、`fix`、`docs`、`test`、`build`、`refactor`、`perf`、`style`、`chore`；正文说明改动原因与影响。
- **代码质量**：C 代码以 `-Wall -Wextra -Werror` 编译；Python 使用 Pyright 类型检查（`pyrightconfig.json`）；前端构建包含 TypeScript 类型检查，并用 oxlint 做静态检查。
- **测试**：提交前运行 `make test` 与 `cd web && npm test`；改动守护进程时同时运行 `make verify-os`。
