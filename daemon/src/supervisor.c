/*
 * supervisor.c —— 子进程监护：收到 SIGCHLD 后用 waitpid(WNOHANG) 回收所有已退出的子进程，
 * 避免僵尸进程；引擎或生成器意外退出时自动重启（守护进程关闭过程中则不重启）。
 */
#include <sys/wait.h>

#include "flowscaped.h"

static void describe(int status, char *buf, size_t cap)
{
    if (WIFEXITED(status))
        snprintf(buf, cap, "退出码 %d", WEXITSTATUS(status));
    else if (WIFSIGNALED(status))
        snprintf(buf, cap, "被信号 %d 终止", WTERMSIG(status));
    else
        snprintf(buf, cap, "状态 %d", status);
}

void supervisor_reap(void)
{
    int status;
    pid_t pid;
    char why[64];
    while ((pid = waitpid(-1, &status, WNOHANG)) > 0) {
        describe(status, why, sizeof why);
        for (int e = 0; e < G.n_engines; e++) {
            if (G.engines[e].pid != pid)
                continue;
            log_msg("WARN", "引擎 %d（pid %d）%s", e, pid, why);
            G.engines[e].pid = -1;
            if (!G.stop && engine_restart(&G.engines[e]) == 0)
                log_msg("INFO", "引擎 %d 已重启（新 pid %d），调度状态从当前时刻重新开始", e, G.engines[e].pid);
        }
        for (int g = 0; g < G.gen.n_groups; g++) {
            if (G.gen_pid[g] != pid)
                continue;
            log_msg("WARN", "生成器 %s（pid %d）%s", G.gen.groups[g].id, pid, why);
            G.gen_pid[g] = -1;
            if (!G.stop) {
                pid_t np = groupgen_spawn(g);
                pthread_mutex_lock(&G.state_mu);
                G.gen_pid[g] = np;
                shm_hdr_begin(G.shm);
                G.shm->hdr.groups[g].gen_pid = np;
                shm_hdr_end(G.shm);
                pthread_mutex_unlock(&G.state_mu);
                log_msg("INFO", "生成器 %s 已重启（新 pid %d）", G.gen.groups[g].id, np);
            }
        }
    }
}
