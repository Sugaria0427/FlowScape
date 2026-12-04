/*
 * gpuctl —— flowscaped 的命令行控制工具：连接 Unix 域套接字，发一行命令，打印一行回复
 *
 *   gpuctl status
 *   gpuctl speed 300
 *   gpuctl burst nlp 8 train_dist      # 导演：NLP 组刷屏
 *   gpuctl node_down node2 6
 *   gpuctl policy 0 stride
 * 运行目录由 -r 指定，或环境变量 FLOWSCAPE_RUN，默认 ./run
 */
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

int main(int argc, char **argv)
{
    const char *run = getenv("FLOWSCAPE_RUN") ? getenv("FLOWSCAPE_RUN") : "run";
    int i = 1;
    if (argc > 2 && strcmp(argv[1], "-r") == 0) {
        run = argv[2];
        i = 3;
    }
    if (i >= argc) {
        fprintf(stderr, "用法：gpuctl [-r 运行目录] <命令> [参数...]\n"
                        "命令：status | speed X | pause | resume | policy E NAME | burst GROUP FACTOR [TYPE]\n"
                        "      calm GROUP | node_down NODE HOURS | node_up NODE | add_node NAME MODEL COUNT | quit\n");
        return 2;
    }
    struct sockaddr_un addr = {.sun_family = AF_UNIX};
    /* 路径可能超过 sun_path 的 108 字节：经由目录 fd 的 /proc/self/fd/N/ 短路径连接 */
    int dirfd = open(run, O_PATH | O_DIRECTORY);
    if (dirfd < 0) {
        fprintf(stderr, "运行目录不存在：%s\n", run);
        return 1;
    }
    snprintf(addr.sun_path, sizeof addr.sun_path, "/proc/self/fd/%d/flowscaped.sock", dirfd);
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0 || connect(fd, (struct sockaddr *)&addr, sizeof addr) < 0) {
        fprintf(stderr, "无法连接 %s/flowscaped.sock（守护进程是否在运行？）\n", run);
        return 1;
    }
    close(dirfd);
    char cmd[512] = "";
    size_t n = 0;
    for (; i < argc && n < sizeof cmd - 2; i++)
        n += (size_t)snprintf(cmd + n, sizeof cmd - n, "%s%s", n ? " " : "", argv[i]);
    cmd[n++] = '\n';
    if (write(fd, cmd, n) != (ssize_t)n) {
        perror("write");
        return 1;
    }
    shutdown(fd, SHUT_WR); /* 告诉服务端命令发完了 */
    char buf[4096];
    ssize_t r, tot = 0;
    while ((r = read(fd, buf + tot, sizeof buf - 1 - (size_t)tot)) > 0)
        tot += r;
    buf[tot > 0 ? tot : 0] = '\0';
    fputs(buf, stdout);
    close(fd);
    return strncmp(buf, "OK", 2) == 0 ? 0 : 1;
}
