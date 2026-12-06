#!/usr/bin/env bash
# 自动验证守护进程的 OS 行为（答辩前可一键复查）：
#   守护化、单实例文件锁、消息队列与共享内存、控制套接字、导演信号、
#   子进程崩溃重启、子进程信号屏蔽字、SIGHUP 日志轮转、优雅退出后无残留
# 用法：scripts/verify_os.sh        （约 25 秒；使用独立运行目录 run/verify，不影响正在运行的实例）
set -uo pipefail
cd "$(dirname "$0")/.."
RUN=run/verify
BIN=./daemon/build/flowscaped
CTL=./daemon/build/gpuctl
pass=0
fail=0
ok() { printf '  \033[32m通过\033[0m %s\n' "$1"; pass=$((pass + 1)); }
bad() { printf '  \033[31m失败\033[0m %s\n' "$1"; fail=$((fail + 1)); }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }
ctl() { "$CTL" -r "$RUN" "$@"; }
children() { ps -o pid= --ppid "$1" | tr -d ' '; }

make -s -C daemon CFLAGS='-O2 -g -Wall -Wextra -Werror' || { echo "编译失败"; exit 1; }
[[ -x engine/.venv/bin/python ]] || (cd engine && uv sync -q)
if [[ -f /dev/shm/flowscape ]]; then
  echo "检测到 /dev/shm/flowscape：已有守护进程在运行（共享内存名全局唯一），请先停止它再验证。"
  exit 2
fi
mkdir -p "$RUN"
rm -f "$RUN"/flowscaped.log* "$RUN"/state-*.json
queues_before=$(ipcs -q | grep -c "$(id -un)")

echo "== 启动"
out=$($BIN -r "$RUN" -e engine -s baseline_day -p hcfs,stride -x 600 2>&1)
sleep 3
PID=$(cat "$RUN/flowscaped.pid" 2>/dev/null || echo 0)
check "守护进程在运行（pid $PID）" "kill -0 $PID 2>/dev/null"
[[ $PID -gt 0 ]] || { echo "$out"; exit 1; }

echo "== 守护化（课件 P9 流程）"
read -r ppid sid tty < <(ps -o ppid=,sid=,tty= -p "$PID")
check "没有控制终端（TTY=$tty）" "[[ '$tty' == '?' ]]"
check "不是会话首进程（PID $PID ≠ SID $sid，二次 fork 生效）" "[[ $PID -ne $sid ]]"
check "父进程已退出，被 init / subreaper 收养（PPID=$ppid）" "[[ $ppid -ne $$ ]]"
check "stdin 指向 /dev/null" "[[ \$(readlink /proc/$PID/fd/0) == /dev/null ]]"
check "工作目录为 /" "[[ \$(readlink /proc/$PID/cwd) == / ]]"
kids=$(children "$PID" | wc -l)
check "子进程：6 个生成器 + 2 个引擎（实际 $kids）" "[[ $kids -eq 8 ]]"

echo "== IPC 与文件锁"
check "SysV 消息队列已创建" "[[ \$(ipcs -q | grep -c \"\$(id -un)\") -gt $queues_before ]]"
check "POSIX 共享内存 /dev/shm/flowscape 存在" "[[ -f /dev/shm/flowscape ]]"
check "控制套接字权限为 0600" "[[ \$(stat -c %a $RUN/flowscaped.sock) == 600 ]]"
$BIN -r "$RUN" -e engine >/dev/null 2>&1
check "第二个实例被 flock 拒绝（退出码 1）" "[[ $? -eq 1 ]]"

echo "== 控制通道与导演信号"
j1=$(ctl status | grep -o 'jobs=[0-9]*' | cut -d= -f2)
check "gpuctl status 回复 OK" "ctl status | grep -q '^OK'"
check "BURST：写共享内存 + SIGUSR1" "ctl burst nlp 10 train_dist | grep -q '^OK'"
sleep 3
j2=$(ctl status | grep -o 'jobs=[0-9]*' | cut -d= -f2)
check "生成器进程持续提交任务（$j1 → $j2）" "[[ $j2 -gt $j1 ]]"
check "非法参数被拒绝" "! ctl burst nlp 999 | grep -q '^OK'"
ctl calm nlp >/dev/null

echo "== 子进程信号屏蔽字"
eng=$(ctl status | grep -o 'hcfs(pid [0-9]*' | grep -o '[0-9]*$')
gen=$(ctl status | grep -o 'cv(pid [0-9]*' | grep -o '[0-9]*$')
check "引擎子进程 SigBlk 为 0（exec 前已恢复）" "grep -q '^SigBlk:\s*0*$' /proc/$eng/status"
check "生成器子进程 SigBlk 为 0" "grep -q '^SigBlk:\s*0*$' /proc/$gen/status"
# 主线程阻塞在 sigtimedwait 时，内核会临时把等待的信号从它的屏蔽字里去掉（real_blocked），
# 所以看工作线程：它们创建时继承了屏蔽字，且从不调用 sigtimedwait
blocked_threads=$(grep -L '^SigBlk:\s*0*$' /proc/$PID/task/*/status 2>/dev/null | wc -l)
check "守护进程的工作线程屏蔽了 TERM/INT/HUP/CHLD（$blocked_threads 个线程）" "[[ $blocked_threads -ge 3 ]]"

echo "== 监护：子进程崩溃自动重启"
kill -9 "$eng"
kill -9 "$gen"
sleep 2
eng2=$(ctl status | grep -o 'hcfs(pid [0-9]*' | grep -o '[0-9]*$')
gen2=$(ctl status | grep -o 'cv(pid [0-9]*' | grep -o '[0-9]*$')
check "引擎被 kill -9 后重启（$eng → $eng2）" "[[ -n '$eng2' && '$eng2' != '$eng' ]] && kill -0 $eng2"
check "生成器被 kill -9 后重启（$gen → $gen2）" "[[ -n '$gen2' && '$gen2' != '$gen' ]] && kill -0 $gen2"
check "没有僵尸子进程" "! ps -o stat= --ppid $PID | grep -q Z"

echo "== SIGHUP：日志轮转"
mv "$RUN/flowscaped.log" "$RUN/flowscaped.log.1"
kill -HUP "$PID"
sleep 1
check "SIGHUP 后在原路径重新创建日志" "grep -q SIGHUP $RUN/flowscaped.log"

echo "== 优雅退出"
ctl quit >/dev/null
for _ in $(seq 1 50); do kill -0 "$PID" 2>/dev/null || break; sleep 0.2; done
check "守护进程已退出" "! kill -0 $PID 2>/dev/null"
check "子进程全部退出" "! kill -0 $eng2 2>/dev/null && ! kill -0 $gen2 2>/dev/null"
check "共享内存已删除" "[[ ! -e /dev/shm/flowscape ]]"
check "消息队列已删除" "[[ \$(ipcs -q | grep -c \"\$(id -un)\") -eq $queues_before ]]"
check "套接字与 PID 文件已删除" "[[ ! -e $RUN/flowscaped.sock && ! -e $RUN/flowscaped.pid ]]"
check "退出前最后一份快照已落盘" "[[ -s $RUN/state-0.json && -s $RUN/state-1.json ]]"

echo
echo "通过 $pass 项，失败 $fail 项"
[[ $fail -eq 0 ]]
