# 系统架构

## 协议

### 守护进程 ⇄ 引擎（管道，每行一个 JSON）

- 守护进程 → 引擎：
  - `{"t":"tick","now":秒,"snap":bool}` 推进仿真时钟到 now；
  - `{"t":"job",...}` 新任务；
  - `{"t":"ctl","action":"set_policy|node_down|node_up|add_node|snapshot",...}` 控制命令；
  - `{"t":"quit"}` 退出。
- 引擎 → 守护进程：
  - `{"k":"hello",...}` 启动信息；
  - `{"k":"ev","e":引擎号,"t":..,"ev":"arrive|start|phase|ckpt|preempt|requeue|finish|timeout|fail|ddl_miss|reserve|node_down|node_up|policy",...}` 调度事件；
  - `{"k":"snap",...}` 快照。

### 控制命令（Unix 域套接字，一行命令一行回复）

`STATUS`、`SPEED x`、`PAUSE`、`RESUME`、`POLICY <引擎号> <策略名>`、`BURST <组> <倍数> [任务类型]`、`CALM <组>`、
`NODE_DOWN <节点> <小时>`、`NODE_UP <节点>`、`ADD_NODE <名称> <型号> <卡数>`、`SNAPSHOT`、`QUIT`。
回复以 `OK` 或 `ERR` 开头。

### 共享内存布局

见 `daemon/include/protocol.h`。运行 `flowscaped --layout` 可输出各字段偏移。

## 调度框架

每轮调度，引擎构造一个 `SchedulerView`，里面只有调度器能观测到的信息：`JobInfo` 读不到真实工作量，训练任务只能看到带噪声的进度上报。调度器返回 `Decision` 列表：

1. 排队策略给出排序（每个任务附带打分拆解）；
2. 放置策略在 `FreeState` 上试放；
3. 按回填模式（none / greedy / EASY）决定被堵住之后是否继续往后放；
4. 抢占策略为被堵住的任务挑选牺牲者：先按资格过滤，再按代价排序，然后验证释放的卡确实放得下受益者，最后做"值不值"检查；
5. 需要时生成排空预留（reserve）。

每个决策都带 `explain`，由引擎翻译成中文解说，交给前端的字幕流和解释卡片展示。
