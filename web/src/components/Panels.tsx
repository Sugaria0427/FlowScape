/** 指挥中心的周边部件：状态牌、解说字幕、底部小图、导演弹层、图例 */
import { useMemo, useState } from 'react'

import { useApp } from '../app-state'
import { useRollIn } from '../motion'
import { Chart, baseOption, bucketMean, cssVar, groupCss, timeAxis } from '../charts'
import type { ClusterStore } from '../store'
import { clock } from '../theme'
import { GpuStrip } from './viz/GpuStrip'
import { SevenSeg } from './viz/SevenSeg'
import { SatBars } from './viz/SatBars'
import { Sparkline } from './viz/Sparkline'

/** paused：像真设备一样让显示窗闪烁，一眼看出时钟停了 */
export function Clock({ t, paused }: { t: number; paused?: boolean }) {
  const c = clock(t)
  return (
    <div className={'clock' + (paused ? ' paused' : '')} role="img" aria-label={`仿真时间 第 ${c.day} 天 ${c.hhmm}${paused ? '，已暂停' : ''}`}>
      <span className="vfd"><SevenSeg text={c.hhmm} /></span>
      <span className="day">第 {c.day} 天{paused && <em>已暂停</em>}</span>
    </div>
  )
}

/** 状态牌：左边"现在几点、谁在调度"，中间三块主指标各配一个小图，右边一列次要指标 */
export function Board({ store, title, sub, paused }: { store: ClusterStore; title: string; sub: React.ReactNode; paused?: boolean }) {
  const k = store.kpi()
  const gs = store.groupStatus()
  const healthy = [...store.gpus.values()].filter((g) => g.healthy).length
  const recent = store.series.filter((s) => s.t >= store.t - 6 * 3600)
  const step = Math.max(1, Math.floor(recent.length / 120))
  const qpts = recent.filter((_, i) => i % step === 0 || i === recent.length - 1).map((s) => [s.t, s.queue] as [number, number])
  const hourAgo = recent.find((s) => s.t >= store.t - 3600)
  const dq = hourAgo ? k.queue - hourAgo.queue : 0
  const worst = gs.reduce((a, b) => (b.satNow < a.satNow ? b : a), gs[0])
  // 首次亮屏：各读数像仪表一样从 0 滚到当前值，从左到右错开一点
  const rollP = useRollIn(1, 1100)
  const roll = (v: number, i: number) => v * Math.min(1, Math.max(0, rollP * 1.5 - i * 0.12))
  return (
    <header className="board">
      <div className="board-id">
        <Clock t={store.t} paused={paused} />
        <div className="who">
          <strong>{title}</strong>
          <span>{sub}</span>
        </div>
      </div>
      <div className="metric">
        <span className="m-l">占卡率</span>
        <span className="m-v num">{Math.round(roll(k.util * 100, 0))}<small>%</small></span>
        <div className="m-viz">
          <GpuStrip store={store} width={236} height={24} />
          <span className="m-note">{healthy < store.gpus.size ? `${store.gpus.size - healthy} 张卡故障，` : ''}{k.running} 个任务在跑</span>
        </div>
      </div>
      <div className="metric">
        <span className="m-l">排队中</span>
        <span className="m-v num">{Math.round(roll(k.queue, 1))}<small>个</small></span>
        <div className="m-viz">
          <Sparkline points={qpts} width={150} height={26} label="近 6 小时排队任务数" />
          <span className="m-note">平均等待 {k.avgWaitMin.toFixed(0)} 分钟{hourAgo ? `，1 小时内${dq === 0 ? '持平' : dq > 0 ? ` ↑${dq}` : ` ↓${-dq}`}` : ''}</span>
        </div>
      </div>
      <div className="metric">
        <span className="m-l">组间公平 Jain</span>
        <span className="m-v num">{roll(k.jain, 2).toFixed(3)}</span>
        <div className="m-viz">
          <SatBars groups={gs} height={24} />
          <span className="m-note">{worst && worst.satNow < 0.999 ? `最吃亏：${worst.name} ${(worst.satNow * 100).toFixed(0)}%` : '各组保底份额都已满足'}</span>
        </div>
      </div>
      <dl className="board-minor">
        <div><dt>吞吐</dt><dd className="num">{roll(k.throughputH, 3).toFixed(1)}<small> 个/时</small></dd></div>
        <div><dt>已完成</dt><dd className="num">{Math.round(roll(k.done, 3))}</dd></div>
        <div className={k.ddlMissed > 0 ? 'bad' : ''}><dt>DDL 错过</dt><dd className="num">{k.ddlMissed > 0 && <Warn />}{k.ddlMissed}</dd></div>
        <div><dt>抢占</dt><dd className="num">{Math.round(roll(k.preempts, 3))}</dd></div>
      </dl>
    </header>
  )
}

function Warn() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-label="警告" style={{ marginRight: 4, verticalAlign: -1 }}>
      <path d="M7 1 13 12.5H1Z" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
      <path d="M7 5.5v3.2M7 10.3v.4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  )
}

const KIND_LABEL: Record<string, string> = { preempt: '抢占', fail: '故障', timeout: '超时', reserve: '预留', start: '开工', ddl: 'DDL', node: '节点', policy: '策略' }

export function Ticker({ store, onPick }: { store: ClusterStore; onPick: (id: number) => void }) {
  const items = store.ticker.slice(-60).reverse()
  return (
    <section className="ticker" aria-label="调度解说">
      <h3>调度解说<span className="muted">点一条查看任务详情</span></h3>
      <ul aria-live="off">
        {items.length === 0 && <li className="empty">等第一个调度决策……</li>}
        {items.map((it, i) => (
          <li key={`${it.t}-${i}`} className={'k-' + it.kind}>
            <button type="button" onClick={() => it.job != null && onPick(it.job)} disabled={it.job == null}>
              <span className="t num">{clock(it.t).hhmm}</span>
              <span className="tag">{it.group && <i style={{ background: `var(--g-${it.group})` }} />}{KIND_LABEL[it.kind] ?? '调度'}</span>
              <span className="x">{it.text}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}

/** 底部小图：上 = 各组占卡堆叠（虚线为全集群卡数），下 = 排队任务数；共用时间轴，不做双 y 轴 */
export function MiniCharts({ store, version }: { store: ClusterStore; version: number }) {
  const { theme } = useApp() // 主题变化时按新的 CSS 变量重算配色
  const option = useMemo(() => {
    const ts = store.series.slice(-480)
    const base = baseOption()
    const ink2 = cssVar('--ink-2')
    const x0 = ts[0]?.t
    const x1 = ts[ts.length - 1]?.t
    const ta = timeAxis(x0 ?? 0, x1 ?? 0, 5)
    const xa = (i: number, show: boolean) => ({
      ...(base.xAxis as object), ...ta, gridIndex: i, axisLabel: { ...(ta.axisLabel as object), show },
    })
    const ya = (i: number, name: string, max?: number) => ({
      ...(base.yAxis as object), type: 'value', gridIndex: i, name, max, splitNumber: 2, minInterval: 1,
      nameLocation: 'middle', nameRotate: 90, nameGap: 28, nameTextStyle: { color: ink2, fontSize: 11 },
    })
    // 占卡按 10 分钟取均值：逐事件的阶梯太碎，堆叠后看不出谁在涨谁在跌
    const held = (gid: string) => bucketMean(ts, 600, (s) => s.groups[gid]?.held ?? 0)
    const total = store.gpus.size
    return {
      ...base,
      grid: [{ left: 48, right: 14, top: 26, height: '36%' }, { left: 48, right: 14, bottom: 24, height: '24%' }],
      legend: { ...(base.legend as object), data: store.groups.map((g) => g.name), left: 'auto', right: 8, top: 0, itemGap: 10, itemWidth: 8, itemHeight: 8, textStyle: { color: ink2, fontSize: 11 } },
      axisPointer: { link: [{ xAxisIndex: 'all' }] },
      tooltip: {
        ...(base.tooltip as object),
        formatter: (ps: { seriesName: string; value: number[]; color: string }[]) => {
          if (!ps.length) return ''
          const rows = ps.filter((p) => p.value[1] > 0.05).map((p) => `<span style="display:inline-block;width:8px;height:8px;border-radius:2px;background:${p.color};margin-right:6px"></span>${p.seriesName} <b>${p.value[1].toFixed(p.seriesName === '排队任务' ? 0 : 1)}</b>`)
          const c = clock(ps[0].value[0])
          return `第 ${c.day} 天 ${c.hhmm}<br/>${rows.join('<br/>')}`
        },
      },
      xAxis: [xa(0, false), xa(1, true)],
      yAxis: [ya(0, '占卡', total), ya(1, '排队')],
      animation: false,
      series: [
        ...store.groups.map((g, i) => ({
          name: g.name, type: 'line', stack: 'held', xAxisIndex: 0, yAxisIndex: 0, showSymbol: false,
          lineStyle: { width: 0 }, areaStyle: { color: groupCss(g.id), opacity: 0.85 }, itemStyle: { color: groupCss(g.id) },
          data: held(g.id),
          ...(i === 0 ? { markLine: { silent: true, symbol: 'none', label: { show: false }, lineStyle: { color: ink2, type: 'dashed', width: 1 }, data: [{ yAxis: total }] } } : {}),
        })),
        {
          name: '排队任务', type: 'line', xAxisIndex: 1, yAxisIndex: 1, showSymbol: false, step: 'end',
          lineStyle: { width: 2, color: cssVar('--ink-2') }, itemStyle: { color: cssVar('--ink-2') },
          areaStyle: { color: cssVar('--ink'), opacity: 0.06 },
          data: ts.map((s) => [s.t, s.queue]),
        },
      ],
    }
    // version 触发重算
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, Math.floor(version / 20), theme])
  return (
    <section className="minis" aria-label="各课题组占卡与排队走势">
      <h3>占卡与排队<span className="muted">虚线为全集群 {store.gpus.size} 卡</span></h3>
      <div className="minis-chart">
        <Chart option={option as never} />
        {store.series.length < 2 && <p className="minis-empty"><span>仿真运行后，这里会画出各组占卡与排队的走势</span></p>}
      </div>
    </section>
  )
}

const ACTS: [string, string, string][] = [
  ['NLP 组刷屏', 'BURST nlp 8 train_dist', '给 NLP 组生成器进程发 SIGUSR1，到达率 ×8，全是多卡训练'],
  ['DDL 来袭', 'BURST conf 6 ddl', '投会议组集中提交带截止时间的冲刺任务'],
  ['本科生作业周', 'BURST ug 6 debug', '本科课设组调试任务暴增'],
  ['恢复平静', 'CALM nlp', '取消所有突发，到达率回到平时'],
  ['node2 宕机 3 小时', 'NODE_DOWN node2 3', '上面的任务回滚到 checkpoint 重新排队'],
  ['新卡上架', 'ADD_NODE node9 H100-80G 8', '新增一台 8×H100 服务器'],
]

/** 导演面板：一键制造场面（实时模式经守护进程落到信号 / 共享内存 / 引擎命令） */
export function Director({ send, close }: { send: (cmd: string) => void; close: () => void }) {
  return (
    <div className="director" aria-label="制造场面">
      <p className="pop-h">往正在跑的仿真里加一点变化</p>
      {ACTS.map(([label, cmd, tip]) => (
        <button key={label} type="button" className="act" onClick={() => {
          send(cmd)
          if (label === '恢复平静') ['conf', 'ug'].forEach((g) => send(`CALM ${g}`))
          close()
        }}>
          <b>{label}</b>
          <span>{tip}</span>
        </button>
      ))}
    </div>
  )
}

/** 停止实时仿真：守护进程与各组生成器进程都会退出，所以要二次确认 */
export function StopConfirm({ onStop, close }: { onStop: () => Promise<unknown>; close: () => void }) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  return (
    <div className="stop-pop" aria-label="停止实时仿真">
      <p className="pop-h">停止这次实时仿真？</p>
      <p className="muted">守护进程和各课题组的生成器进程都会退出，画面回到启动页。已经跑出的结果不会保存；想留存数据请用"实验室"。</p>
      {err && <p className="error">{err}</p>}
      <div className="pop-foot">
        <button type="button" className="btn" onClick={close}>继续运行</button>
        <button type="button" className="btn danger" disabled={busy} onClick={() => {
          setBusy(true)
          onStop().then(close).catch((e) => { setErr(`停止失败：${(e as Error).message}`); setBusy(false) })
        }}>{busy ? '正在停止' : '停止仿真'}</button>
      </div>
    </div>
  )
}

/** 图例：图标与舞台上的形状一致 */
export function Legend() {
  const S = 14
  const box = (children: React.ReactNode) => <svg width={S} height={S} viewBox="0 0 14 14" aria-hidden>{children}</svg>
  const c = 'var(--ink-2)'
  const items: [React.ReactNode, string][] = [
    [box(<circle cx="7" cy="7" r="4.5" fill={c} />), '调试'],
    [box(<path d="M7 1.5 12.5 7 7 12.5 1.5 7Z" fill={c} />), '推理'],
    [box(<rect x="2.5" y="2.5" width="9" height="9" rx="1.5" fill={c} />), '训练'],
    [box(<path d="M7 1.3 12 4.2v5.6L7 12.7 2 9.8V4.2Z" fill={c} />), '分布式训练'],
    [box(<path d="M7 1 8.6 5.2 13 5.4 9.6 8.2 10.7 12.6 7 10.1 3.3 12.6 4.4 8.2 1 5.4 5.4 5.2Z" fill={c} />), 'DDL（外圈为剩余时间）'],
    [box(<rect x="2" y="2" width="10" height="10" rx="1.5" fill={c} fillOpacity={0.35} stroke={c} strokeWidth="1.5" />), '借卡，可被收回'],
    [box(<><rect x="2" y="2" width="10" height="10" rx="1.5" fill={c} fillOpacity={0.45} /><path d="M2 8 8 2M5 12l7-7" stroke="var(--bg)" strokeWidth="1.5" /></>), '启动中'],
    [box(<path d="M2 5V2h3M9 2h3v3M12 9v3H9M5 12H2V9" fill="none" stroke="var(--warning)" strokeWidth="1.8" />), '为大任务预留'],
    [box(<><circle cx="7" cy="7" r="4" fill="var(--ink)" /></>), '队头灯亮：有排队'],
    [box(<><circle cx="7" cy="7" r="4" fill="var(--critical)" /></>), '队头灯红：等超 2 小时'],
    [box(<><circle cx="7" cy="7" r="3.5" fill="var(--run)" /></>), '托架灯绿：在跑'],
    [box(<><circle cx="7" cy="7" r="3.5" fill="var(--uid)" /></>), '蓝灯：选中任务所在'],
  ]
  return (
    <div className="legend" aria-label="图例">
      {items.map(([icon, label]) => <span key={label}>{icon}{label}</span>)}
    </div>
  )
}
