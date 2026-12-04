/*
 * msgq.c —— System V 消息队列：课题组生成器进程 → 守护进程
 *
 * 用 ftok(PID 文件, 'G') 生成 key，队列权限 0600（只有同用户进程可读写）。
 * 每条消息的 mtype = 组号 + 1：接收端 msgrcv(type=0) 按到达顺序取任意组的消息；
 * 如需按组区分（例如只取某组）可传入对应 mtype。
 */
#include <sys/ipc.h>
#include <sys/msg.h>

#include "flowscaped.h"

int msgq_create(const char *keyfile)
{
    key_t key = ftok(keyfile, 'G');
    if (key == (key_t)-1)
        return -1;
    int id = msgget(key, IPC_CREAT | 0600);
    if (id < 0)
        return -1;
    /* 清掉上次异常退出残留在队列里的消息 */
    struct job_msg m;
    while (msgrcv(id, &m, sizeof m.p, 0, IPC_NOWAIT) >= 0)
        ;
    return id;
}

void msgq_destroy(int msqid)
{
    if (msqid >= 0)
        msgctl(msqid, IPC_RMID, NULL);
}
