/*
 * pidlock.c —— 用 flock 锁住 PID 文件，保证同一运行目录只有一个守护进程实例
 *
 * flock 是建议性锁，锁跟随"打开的文件描述"：进程退出（含崩溃）时内核自动释放，
 * 不会像"检查 PID 文件是否存在"那样留下陈旧文件导致无法启动。
 */
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <unistd.h>

#include "flowscaped.h"

/* 启动前检查：已有实例持锁返回其 pid，否则返回 0（用于在守护化前给终端报错） */
int pidlock_check(const char *path)
{
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0)
        return 0;
    int held = 0;
    if (flock(fd, LOCK_EX | LOCK_NB) < 0 && errno == EWOULDBLOCK) {
        char buf[32] = {0};
        if (read(fd, buf, sizeof buf - 1) > 0)
            held = atoi(buf);
        if (held <= 0)
            held = -1;
    }
    close(fd); /* 关闭即释放试探性加上的锁 */
    return held;
}

/* 守护化之后加锁并写入 pid；返回持锁 fd（整个生命周期保持打开） */
int pidlock_acquire(const char *path)
{
    int fd = open(path, O_RDWR | O_CREAT | O_CLOEXEC, 0644);
    if (fd < 0)
        return -1;
    if (flock(fd, LOCK_EX | LOCK_NB) < 0) {
        close(fd);
        return -1;
    }
    char buf[32];
    int n = snprintf(buf, sizeof buf, "%d\n", getpid());
    if (ftruncate(fd, 0) < 0 || pwrite(fd, buf, (size_t)n, 0) != n) {
        close(fd);
        return -1;
    }
    return fd;
}
