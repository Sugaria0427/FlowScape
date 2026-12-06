/*
 * log.c —— 守护进程日志（stdout 已重定向到 /dev/null，只能写文件）
 *
 * 多个线程和子进程可能同时追加同一个文件：O_APPEND 保证每次 write 原子地追加到末尾，
 * 再用 flock 把"格式化好的一整行"包成临界区，避免与外部工具（如 logrotate 截断）交错。
 */
#include <fcntl.h>
#include <stdarg.h>
#include <stdio.h>
#include <string.h>
#include <sys/file.h>
#include <time.h>
#include <unistd.h>

#include "flowscaped.h"

static int log_fd = -1;

/*
 * 重新打开（SIGHUP，配合日志轮转）时不能"先 close 旧 fd 再换新 fd"：其他线程可能正在写，
 * 会写到已关闭甚至被复用的 fd。改用 dup2 把新文件原子地替换到原来的 fd 号上。
 */
int log_open(const char *path)
{
    int fd = open(path, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0644);
    if (fd < 0)
        return -1;
    if (log_fd < 0) {
        log_fd = fd;
        return 0;
    }
    int r = dup3(fd, log_fd, O_CLOEXEC);
    close(fd);
    return r < 0 ? -1 : 0;
}

void log_append_locked(int fd, const char *buf, size_t len)
{
    if (fd < 0)
        return;
    flock(fd, LOCK_EX);
    size_t off = 0;
    while (off < len) {
        ssize_t n = write(fd, buf + off, len - off);
        if (n <= 0)
            break;
        off += (size_t)n;
    }
    flock(fd, LOCK_UN);
}

void log_msg(const char *level, const char *fmt, ...)
{
    char line[2048];
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    struct tm tm;
    localtime_r(&ts.tv_sec, &tm);
    int n = snprintf(line, sizeof line, "%04d-%02d-%02d %02d:%02d:%02d.%03ld [%s] [pid %d] ",
                     tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday, tm.tm_hour, tm.tm_min, tm.tm_sec,
                     ts.tv_nsec / 1000000, level, getpid());
    va_list ap;
    va_start(ap, fmt);
    n += vsnprintf(line + n, sizeof line - (size_t)n - 1, fmt, ap);
    va_end(ap);
    if (n > (int)sizeof line - 2)
        n = (int)sizeof line - 2;
    line[n++] = '\n';
    if (log_fd >= 0)
        log_append_locked(log_fd, line, (size_t)n);
    else
        fwrite(line, 1, (size_t)n, stderr);
}
