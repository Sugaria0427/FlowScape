/** 指挥中心的周边部件：时钟与 KPI、解说字幕、迷你图、导演面板、图例 */
import { useMemo } from 'react'

import { Chart, baseOption, groupCss } from '../charts'
import type { ClusterStore, Kpi } from '../store'
import { clock } from '../theme'

export function Clock({ t }: { t: number }) {
  const c = clock(t)
  return (
    <div className="clock" aria-label={`仿真时间 第 ${c.day} 天 ${c.hhmm}`}>
      <span className="hhmm">{c.hhmm}</span>
      <span className="day">第 {c.day} 天</span>
    </div>
  )
}

export function Kpis({ k }: { k: Kpi }) {
  const items: [string, string, boolean?][] = [
    ['吞吐量（个/时）', k.throughputH.toFixed(1)],
    ['平均排队', `${k.avgWaitMin.toFixed(0)} 分`],
    ['占卡率', `${(k.util * 100).toFixed(0)}%`],
    ['排队中', String(k.queue)],
    ['组间公平 Jain', k.jain.toFixed(3)],
    ['DDL 错过', String(k.ddlMissed), k.ddlMissed > 0],
    ['抢占', String(k.preempts)],
  ]
  return (
    <div className="kpis">
      {items.map(([l, v, bad]) => (
        <div className="kpi" key={l}>
          <span className={'v' + (bad ? ' bad' : '')}>{v}</span>
          <span className="l">{l}</span>
        </div>
      ))}
    </div>
  )
}

export function Ticker({ store, onPick }: { store: ClusterStore; onPick: (id: number) => void }) {
  const items = store.ticker.slice(-60).reverse()
  return (
    <div className="ticker">
      <h3>调度解说</h3>
      <ul aria-live="off">
        {items.length === 0 && <li><span /> <span className="muted">等待第一个调度决策……</span></li>}
        {items.map((it, i) => (
          <li key={`${it.t}-${i}`} className={it.kind} onClick={() => it.job != null && onPick(it.job)}>
            <span className="t">{clock(it.t).hhmm}</span>
            <span className="x">{it.text}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

/** 各组占用卡数的堆叠面积 + 排队长度 */
export function MiniCharts({ store, version }: { store: ClusterStore; version: number }) {
  const option = useMemo(() => {
    const ts = store.series.slice(-400)
    const base = baseOption()
    return {
      ...base,
      grid: { left: 40, right: 12, top: 26, bottom: 22 },
      legend: { ...(base.legend as object), data: store.groups.map((g) => g.name), textStyle: { fontSize: 11, color: (base.textStyle as { color: string }).color } },
      tooltip: { ...(base.tooltip as object), valueFormatter: (v: unknown) => (typeof v === 'number' ? v.toFixed(1) : String(v)) },
      xAxis: { ...(base.xAxis as object), type: 'value', min: ts[0]?.t, max: ts[ts.length - 1]?.t, axisLabel: { formatter: (v: number) => clock(v).hhmm, color: (base.textStyle as { color: string }).color } },
      yAxis: { ...(base.yAxis as object), type: 'value', name: '占用卡数', nameTextStyle: { fontSize: 11 } },
      animation: false,
      series: store.groups.map((g) => ({
        name: g.name,
        type: 'line',
        stack: 'held',
        showSymbol: false,
        lineStyle: { width: 0 },
        areaStyle: { color: groupCss(g.id), opacity: 0.85 },
        itemStyle: { color: groupCss(g.id) },
        data: ts.map((s) => [s.t, s.groups[g.id]?.held ?? 0]),
      })),
    }
    // version 触发重算
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, Math.floor(version / 20)])
  return (
    <div className="minis">
      <h3>各课题组占卡（堆叠）</h3>
      <div style={{ height: 'calc(100% - 22px)' }}>
        <Chart option={option as never} />
      </div>
    </div>
  )
}

interface DirectorProps {
  send: (cmd: string) => void
  disabled?: boolean
}

/** 导演面板：一键制造场面（实时模式经守护进程落到信号 / 共享内存 / 引擎命令） */
export function Director({ send, disabled }: DirectorProps) {
  const acts: [string, string, string][] = [
    ['NLP 组刷屏', 'BURST nlp 8 train_dist', '给 NLP 组生成器进程发 SIGUSR1，到达率 ×8，全是多卡训练'],
    ['DDL 来袭', 'BURST conf 6 ddl', '投会议组集中提交带截止时间的冲刺任务'],
    ['本科生作业周', 'BURST ug 6 debug', '本科课设组调试任务暴增'],
    ['恢复平静', 'CALM nlp', '取消 NLP 组突发'],
    ['node2 宕机 3 小时', 'NODE_DOWN node2 3', '上面的任务回滚到 checkpoint 重新排队'],
    ['新卡上架', 'ADD_NODE node9 H100-80G 8', '新增一台 8×H100 服务器'],
  ]
  return (
    <div className="director" role="group" aria-label="导演面板">
      {acts.map(([label, cmd, tip]) => (
        <button key={label} className="btn" title={tip} disabled={disabled} onClick={() => {
          send(cmd)
          if (label === '恢复平静') ['conf', 'ug'].forEach((g) => send(`CALM ${g}`))
        }}>{label}</button>
      ))}
    </div>
  )
}

export function Legend() {
  return (
    <div className="legend" aria-label="图例">
      <span><i className="circle" />调试</span>
      <span><i className="diamond" />推理</span>
      <span><i />训练</span>
      <span>⬡ 分布式训练</span>
      <span>★ DDL（外圈为剩余时间）</span>
      <span><i className="hollow" />借卡（可被收回）</span>
      <span><i className="hatch" />启动中</span>
      <span style={{ color: 'var(--warning)' }}>▢ 预留</span>
    </div>
  )
}
