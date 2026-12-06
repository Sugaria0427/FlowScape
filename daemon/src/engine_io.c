/*
 * engine_io.c —— 调度引擎子进程（Python）的启动与管道通信
 *
 *   守护进程 ──pipe──▶ 引擎 stdin   （tick / job / ctl，JSON 行）
 *   守护进程 ◀──pipe── 引擎 stdout  （hello / ev / snap，JSON 行）
 *   引擎 stderr → run/engine-<id>.err
 *
 * 每个引擎一个 reader 线程：逐行读 stdout，事件行写入共享内存环形缓冲区并追加到
 * events-<id>.jsonl（flock 保护），快照行写入共享内存快照区。守护进程不解析 JSON，
 * 只看行首的 "k" 字段做分流。
 */
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include "flowscaped.h"

static void *reader_main(void *arg)
{
    struct engine *e = arg;
    char *line = NULL;
    size_t cap = 0;
    ssize_t n;
    int warned = 0;
    while ((n = getline(&line, &cap, e->from)) > 0) {
        if (strncmp(line, "{\"k\":\"snap\"", 11) == 0) {
            if ((size_t)n > GS_SNAP_SZ) {
                if (!warned++)
                    log_msg("WARN", "引擎 %d 的快照 %zd 字节超过共享内存快照区（%u），已跳过", e->id, n, GS_SNAP_SZ);
                continue;
            }
            shm_snap_write(G.shm, e->id, line, (size_t)n);
        } else {
            if ((size_t)n > GS_RING_SLOT_SZ - 4 && !warned++)
                log_msg("WARN", "引擎 %d 的事件行 %zd 字节超过环形缓冲区槽位，将被截断", e->id, n);
            shm_ring_push(G.shm, e->id, line, (size_t)n);
            if (strncmp(line, "{\"k\":\"ev\"", 9) == 0)
                log_append_locked(e->events_fd, line, (size_t)n);
        }
    }
    free(line);
    log_msg("WARN", "引擎 %d（%s）输出结束", e->id, e->policy);
    return NULL;
}

int engine_start(struct engine *e)
{
    int in[2], out[2];
    /* O_CLOEXEC：父进程这一侧的管道 fd 不会泄漏给以后 exec 的任何子进程；子进程 dup2 到 0/1 的副本不带该标志 */
    if (pipe2(in, O_CLOEXEC) < 0)
        return -1;
    if (pipe2(out, O_CLOEXEC) < 0) {
        close(in[0]);
        close(in[1]);
        return -1;
    }
    /* fork 之前准备好所有字符串：多线程进程 fork 后到 exec 前只做 async-signal-safe 的调用 */
    char idbuf[16], errpath[PATH_LEN + 32];
    snprintf(idbuf, sizeof idbuf, "%d", e->id);
    snprintf(errpath, sizeof errpath, "%s/engine-%d.err", G.run_dir, e->id);
    pid_t pid = fork();
    if (pid < 0)
        return -1;
    if (pid == 0) {
        child_reset_signals();
        dup2(in[0], STDIN_FILENO);
        dup2(out[1], STDOUT_FILENO);
        int efd = open(errpath, O_WRONLY | O_CREAT | O_APPEND, 0644);
        if (efd >= 0)
            dup2(efd, STDERR_FILENO);
        /* 关闭其余继承的 fd（锁文件、监听套接字、其他引擎的管道等） */
        for (int fd = 3; fd < 1024; fd++)
            close(fd);
        if (chdir(G.engine_dir) < 0)
            _exit(126);
        execl(G.python, G.python, "-m", "gpusim.worker", "--scenario", G.scenario, "--policy", e->policy,
              "--id", idbuf, (char *)NULL);
        _exit(127);
    }
    close(in[0]);
    close(out[1]);
    e->pid = pid;
    e->to_fd = in[1];
    e->from = fdopen(out[0], "r");
    if (e->events_fd < 0) {
        char path[PATH_LEN + 32];
        snprintf(path, sizeof path, "%s/events-%d.jsonl", G.run_dir, e->id);
        e->events_fd = open(path, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0644);
    }
    pthread_mutex_lock(&G.state_mu);
    shm_hdr_begin(G.shm);
    G.shm->hdr.engine_pid[e->id] = pid;
    snprintf(G.shm->hdr.policy[e->id], GS_NAME_LEN, "%s", e->policy);
    shm_hdr_end(G.shm);
    pthread_mutex_unlock(&G.state_mu);
    if (pthread_create(&e->reader, NULL, reader_main, e) != 0)
        return -1;
    e->reader_running = 1;
    log_msg("INFO", "引擎 %d 启动：pid %d，策略 %s", e->id, pid, e->policy);
    return 0;
}

void engine_send(struct engine *e, const char *line)
{
    pthread_mutex_lock(&e->write_mu);
    if (e->to_fd >= 0) {
        size_t len = strlen(line), off = 0;
        while (off < len) {
            ssize_t n = write(e->to_fd, line + off, len - off);
            if (n < 0 && errno == EINTR)
                continue;
            if (n <= 0)
                break; /* EPIPE：引擎已退出，由 supervisor 重启 */
            off += (size_t)n;
        }
    }
    pthread_mutex_unlock(&e->write_mu);
}

/* 关闭写端并回收 reader 线程（引擎进程本身由调用者或 supervisor 回收） */
static void engine_detach(struct engine *e)
{
    pthread_mutex_lock(&e->write_mu);
    if (e->to_fd >= 0)
        close(e->to_fd);
    e->to_fd = -1;
    pthread_mutex_unlock(&e->write_mu);
    if (e->reader_running) {
        pthread_join(e->reader, NULL); /* 引擎退出后 stdout 管道 EOF，reader 自然结束 */
        e->reader_running = 0;
    }
    if (e->from) {
        fclose(e->from);
        e->from = NULL;
    }
}

int engine_restart(struct engine *e)
{
    engine_detach(e);
    pthread_mutex_lock(&G.state_mu);
    shm_hdr_begin(G.shm);
    G.shm->hdr.engine_restarts[e->id]++;
    shm_hdr_end(G.shm);
    pthread_mutex_unlock(&G.state_mu);
    return engine_start(e);
}

void engine_stop(struct engine *e)
{
    if (e->pid <= 0)
        return;
    engine_send(e, "{\"t\":\"quit\"}\n");
    pthread_mutex_lock(&e->write_mu);
    if (e->to_fd >= 0)
        close(e->to_fd); /* stdin EOF 也会让引擎退出 */
    e->to_fd = -1;
    pthread_mutex_unlock(&e->write_mu);
    int status;
    for (int i = 0; i < 50; i++) { /* 最多等 5 秒 */
        if (waitpid(e->pid, &status, WNOHANG) == e->pid)
            goto reaped;
        struct timespec ts = {0, 100 * 1000 * 1000};
        nanosleep(&ts, NULL);
    }
    log_msg("WARN", "引擎 %d 未按时退出，发送 SIGKILL", e->id);
    kill(e->pid, SIGKILL);
    waitpid(e->pid, &status, 0);
reaped:
    e->pid = -1;
    engine_detach(e);
    if (e->events_fd >= 0)
        close(e->events_fd);
    e->events_fd = -1;
}
