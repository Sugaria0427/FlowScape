/*
 * daemonize.c —— 标准守护进程化流程（课件 P9）
 *
 *   1. fork，父进程退出：子进程成为孤儿，被 init 收养，且一定不是进程组组长（setsid 的前提）
 *   2. setsid：创建新会话，脱离控制终端
 *   3. 再 fork 一次，会话首进程退出：保证进程永远无法重新获得控制终端
 *   4. umask(0)：不继承调用者的文件创建掩码
 *   5. chdir("/")：不占用任何挂载点，避免阻止卸载
 *   6. 关闭所有继承的文件描述符
 *   7. 打开 /dev/null，dup2 到 0/1/2：之后任何误写 stdout/stderr 都不会出错或写到终端
 */
#include <signal.h>
#include <fcntl.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <unistd.h>

#include "flowscaped.h"

int daemonize(void)
{
    pid_t pid = fork();
    if (pid < 0)
        return -1;
    if (pid > 0)
        _exit(0); /* 1. 父进程退出 */

    if (setsid() < 0) /* 2. 新会话 */
        return -1;

    signal(SIGHUP, SIG_IGN); /* 会话首进程退出时子进程会收到 SIGHUP */
    pid = fork();
    if (pid < 0)
        return -1;
    if (pid > 0)
        _exit(0); /* 3. 会话首进程退出 */

    umask(0); /* 4. */
    if (chdir("/") < 0) /* 5. */
        return -1;

    /* 6. 关闭继承的所有 fd */
    struct rlimit rl;
    long maxfd = 1024;
    if (getrlimit(RLIMIT_NOFILE, &rl) == 0 && rl.rlim_max != RLIM_INFINITY && rl.rlim_max < 65536)
        maxfd = (long)rl.rlim_max;
    for (long fd = 0; fd < maxfd; fd++)
        close((int)fd);

    /* 7. 0/1/2 → /dev/null */
    int fd = open("/dev/null", O_RDWR);
    if (fd < 0)
        return -1;
    dup2(fd, STDIN_FILENO);
    dup2(fd, STDOUT_FILENO);
    dup2(fd, STDERR_FILENO);
    if (fd > STDERR_FILENO)
        close(fd);
    signal(SIGHUP, SIG_DFL);
    return 0;
}
