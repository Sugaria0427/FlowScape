/** 调度轨迹：按卡看（甘特图）/ 按任务看（排队 → 运行 → 被抢占 → 换卡恢复 → 完成） */
import type * as echarts from 'echarts'
import { useCallback, useMemo, useState } from 'react'

import { useApp, useMeta, useReplays } from '../app-state'
import { LogicAnalyzer } from '../components/viz/HeadPanels'
import { Chart, baseOption, cssVar, groupCss, timeAxis } from '../charts'
import { GROUP_ORDER, STATUS_LABEL, TYPE_LABEL, clock, dur } from '../theme'
import type { Explain, Replay } from '../types'

type Mode = 'gpu' | 'job'
type Filter = 'moved' | 'multi' | 'all'

export function TimelinePage() {
  const { meta } = useMeta()
  const [scenario, setScenario] = useState('nlp_flood')
  const [policy, setPolicy] = useState('hcfs')
  const [mode, setMode] = useState<Mode>('job')
  const [filter, setFilter] = useState<Filter>('moved')
  const [picked, setPicked] = useState<number | null>(null)
  const { data, loading, error } = useReplays(scenario, [policy])
  const r = data?.[0]
  // 逻辑分析仪：看选中的任务；没选时挑被抢占加迁移次数最多的那个，最能说明问题
  const scoped = r && (picked != null ? r.jobs.find((j) => j.id === picked) : [...r.jobs].sort((a, b) => b.preempts + b.migrations - (a.preempts + a.migrations))[0])

  return (
    <div className="page-body wide">
      <div className="page-head has-panel">
        <h1>调度轨迹</h1>
        <p>GPU 任务不是普通进程：启动要加载环境和数据，被抢占要先存 checkpoint，换到别的卡还得重新加载。这里把每个任务在卡与卡之间的流动完整画出来，点一行看它的全部经历。</p>
        <LogicAnalyzer job={scoped} segs={scoped && r ? r.trajectories[String(scoped.id)] ?? [] : []} />
      </div>
      <div className="controls">
        <label className="field">
          <span className="lbl">场景</span>
          <select value={scenario} onChange={(e) => { setScenario(e.target.value); setPicked(null) }}>
            {meta?.scenarios.map((s) => <option key={s.name} value={s.name}>{s.title}</option>)}
          </select>
        </label>
        <label className="field">
          <span className="lbl">调度策略</span>
          <select value={policy} onChange={(e) => { setPolicy(e.target.value); setPicked(null) }}>
            {meta?.presets.map((p) => <option key={p.name} value={p.name}>{p.label}</option>)}
          </select>
        </label>
        <div className="field">
          <span className="lbl">纵轴</span>
          <div className="seg" role="group" aria-label="视图">
            <button className={mode === 'job' ? 'on' : ''} onClick={() => setMode('job')}>每行一个任务</button>
            <button className={mode === 'gpu' ? 'on' : ''} onClick={() => setMode('gpu')}>每行一张卡</button>
          </div>
        </div>
        {mode === 'job' && (
          <div className="field">
            <span className="lbl">显示哪些任务</span>
            <div className="seg" role="group" aria-label="筛选任务">
              <button className={filter === 'moved' ? 'on' : ''} onClick={() => setFilter('moved')}>被抢占或迁移过的</button>
              <button className={filter === 'multi' ? 'on' : ''} onClick={() => setFilter('multi')}>多卡任务</button>
              <button className={filter === 'all' ? 'on' : ''} onClick={() => setFilter('all')}>全部（前 300 个）</button>
            </div>
          </div>
        )}
      </div>
      <PhaseLegend />
      {loading && <p className="state">正在生成轨迹</p>}
      {error && <p className="error">{error}</p>}
      {r && (
        <div className={'tl-body' + (picked != null ? ' with-card' : '')}>
          <div className="timeline-chart">
            {mode === 'gpu' ? <GpuGantt r={r} onPick={setPicked} picked={picked} /> : <JobGantt r={r} filter={filter} onPick={setPicked} picked={picked} />}
          </div>
          {picked != null && <JobCard r={r} id={picked} onClose={() => setPicked(null)} />}
        </div>
      )}
    </div>
  )
}

function PhaseLegend() {
  const sw = (fill: string, label: string, opacity = 1) => (
    <li><svg width="22" height="10" aria-hidden><rect x="0.5" y="0.5" width="21" height="9" rx="2" fill={fill} opacity={opacity} /></svg>{label}</li>
  )
  return (
    <ul className="phase-key" aria-label="图例">
      {sw('var(--rail)', '排队')}
      {sw('var(--g-nlp)', '运行（颜色 = 课题组）')}
      {sw('var(--g-nlp)', '启动 / 恢复', 0.4)}
      {sw('var(--ink)', '保存 checkpoint')}
      {sw('var(--critical)', '被抢占，宽限期内存盘')}
      <li><svg width="12" height="12" aria-hidden><path d="M1 2h10L6 11z" fill="var(--critical)" /></svg>重新排队</li>
      <li><svg width="12" height="12" aria-hidden><path d="M2 2l8 8M10 2l-8 8" stroke="var(--critical)" strokeWidth="2" /></svg>超时被杀</li>
    </ul>
  )
}

const DROP_MARK = 'path://M0,0H10L5,9Z'
const X_MARK = 'path://M1,0L5,4L9,0L10,1L6,5L10,9L9,10L5,6L1,10L0,9L4,5L0,1Z'

function zoomStyle() {
  const rail = cssVar('--rail')
  return {
    borderColor: rail, backgroundColor: 'transparent', fillerColor: cssVar('--rail-2') + 'aa',
    handleStyle: { color: cssVar('--ink-2'), borderColor: cssVar('--ink-2') }, moveHandleStyle: { color: rail },
    dataBackground: { lineStyle: { color: rail }, areaStyle: { color: rail } },
    selectedDataBackground: { lineStyle: { color: cssVar('--ink-2') }, areaStyle: { color: cssVar('--ink-2') } },
    textStyle: { color: cssVar('--ink-2') },
  }
}

const PHASE_ALPHA: Record<string, number> = { running: 0.95, starting: 0.4, ckpt: 1, preempting: 1, queue: 1 }

function segColor(phase: string, group: string): string {
  if (phase === 'ckpt') return cssVar('--ink')
  if (phase === 'preempting') return cssVar('--critical')
  if (phase === 'queue') return cssVar('--rail')
  return groupCss(group)
}

/** custom series：每个数据项 [行, 起, 止, 任务号, 阶段序号] */
const PHASES = ['queue', 'starting', 'running', 'ckpt', 'preempting']

function ganttOption(rows: string[], items: (number | string)[][], groupOf: Map<number, string>, marks: (number | string)[][], xmax: number, picked: number | null, rowGroups?: string[]): echarts.EChartsOption {
  const base = baseOption()
  const ink2 = cssVar('--ink-2')
  return {
    ...base,
    grid: { left: 110, right: 48, top: 10, bottom: 56 },
    tooltip: {
      trigger: 'item', backgroundColor: cssVar('--panel'), borderColor: cssVar('--rail'), textStyle: { color: cssVar('--ink') },
      formatter: (p: unknown) => {
        const d = (p as { value: (number | string)[] }).value
        if (!d || d.length < 5) return ''
        return `#${d[3]} ${PHASE_LABEL[PHASES[Number(d[4])]]}<br/>${clock(Number(d[1])).hhmm} → ${clock(Number(d[2])).hhmm}（${dur(Number(d[2]) - Number(d[1]))}）`
      },
    },
    xAxis: { ...timeAxis(0, xmax, 8), splitLine: { show: true, lineStyle: { color: cssVar('--rail'), opacity: 0.4 } } },
    yAxis: {
      type: 'category', data: rows, inverse: true, axisTick: { show: false }, axisLine: { lineStyle: { color: cssVar('--rail') } },
      axisLabel: rowGroups
        ? { color: ink2, fontSize: 11, formatter: (v: string, i: number) => `${v}  {g_${rowGroups[i]}|}`, rich: Object.fromEntries(GROUP_ORDER.map((g) => [`g_${g}`, { width: 8, height: 8, borderRadius: 2, backgroundColor: groupCss(g) }])) }
        : { color: ink2, fontSize: 11 },
    },
    dataZoom: [
      { type: 'inside', xAxisIndex: 0, filterMode: 'weakFilter' },
      { type: 'slider', xAxisIndex: 0, height: 20, bottom: 8, filterMode: 'weakFilter', ...zoomStyle() },
      { type: 'slider', yAxisIndex: 0, width: 14, right: 8, startValue: 0, endValue: Math.min(rows.length - 1, 39), ...zoomStyle(), showDataShadow: false },
    ],
    animation: false,
    series: [
      {
        type: 'custom',
        encode: { x: [1, 2], y: 0 },
        data: items,
        renderItem: (params, api) => {
          const row = api.value(0) as number
          const a = api.coord([api.value(1), row])
          const b = api.coord([api.value(2), row])
          const h = (api.size!([0, 1]) as number[])[1] * 0.62
          const job = api.value(3) as number
          const ph = PHASES[api.value(4) as number]
          const rect = { x: a[0], y: a[1] - h / 2, width: Math.max(1, b[0] - a[0]), height: h }
          const clipped = (params.coordSys as unknown as { x: number; y: number; width: number; height: number })
          const shape = clip(rect, clipped)
          if (!shape) return null
          return {
            type: 'rect', shape,
            style: { fill: segColor(ph, groupOf.get(job) ?? 'nlp'), opacity: PHASE_ALPHA[ph] ?? 1, stroke: job === picked ? cssVar('--ink') : undefined, lineWidth: job === picked ? 1.5 : 0 },
          } as never
        },
      },
      {
        type: 'scatter', symbol: (v: (number | string)[]) => (v[3] === 'timeout' ? X_MARK : DROP_MARK), symbolSize: 10, itemStyle: { color: cssVar('--critical') }, data: marks, z: 5,
        tooltip: { formatter: (p: unknown) => String((p as { value: (number | string)[] }).value[2]) },
      },
    ],
  }
}

const PHASE_LABEL: Record<string, string> = { queue: '排队', starting: '启动/恢复', running: '运行', ckpt: '保存 checkpoint', preempting: '被抢占宽限期' }

function clip(r: { x: number; y: number; width: number; height: number }, c: { x: number; y: number; width: number; height: number }) {
  const x1 = Math.max(r.x, c.x)
  const x2 = Math.min(r.x + r.width, c.x + c.width)
  const y1 = Math.max(r.y, c.y)
  const y2 = Math.min(r.y + r.height, c.y + c.height)
  if (x2 <= x1 || y2 <= y1) return null
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 }
}

function useClick(onPick: (id: number) => void) {
  return useCallback((p: unknown) => {
    const v = (p as { value?: (number | string)[] }).value
    if (v && v.length >= 4 && typeof v[3] === 'number') onPick(v[3])
  }, [onPick])
}

/** 甘特图 x 轴全程，用于缩放后重选刻度间隔 */
const zoomRange = (o: object): [number, number] => [0, (o as { xAxis: { max: number } }).xAxis.max]

function GpuGantt({ r, onPick, picked }: { r: Replay; onPick: (id: number) => void; picked: number | null }) {
  const { theme } = useApp() // 主题变化时按新的 CSS 变量重算配色
  const opt = useMemo(() => {
    const rows = r.cluster.nodes.flatMap((n) => n.gpus.map((g) => g.id))
    const rowIdx = new Map(rows.map((id, i) => [id, i]))
    const groupOf = new Map(r.jobs.map((j) => [j.id, j.group]))
    const items: (number | string)[][] = []
    let xmax = 0
    for (const [jid, segs] of Object.entries(r.trajectories))
      for (const s of segs) {
        const end = s.end ?? s.start
        xmax = Math.max(xmax, end)
        for (const g of s.gpus) if (rowIdx.has(g)) items.push([rowIdx.get(g)!, s.start, end, Number(jid), PHASES.indexOf(s.phase)])
      }
    const marks: (number | string)[][] = []
    for (const e of r.events)
      if ((e.ev === 'requeue' || e.ev === 'timeout') && Array.isArray(e.gpus))
        for (const g of e.gpus as string[]) if (rowIdx.has(g)) marks.push([e.t, rowIdx.get(g)!, e.ev === 'requeue' ? `#${e.job} 重新排队` : `#${e.job} 超时`, e.ev])
    return ganttOption(rows, items, groupOf, marks, xmax, picked)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [r, picked, theme])
  // 按卡视图的散点标记用 [t, 行] 编码，与 custom series 的 [行, 起, 止] 不同，这里改写 encode
  const fixed = useMemo(() => ({ ...opt, series: [(opt.series as object[])[0], { ...(opt.series as object[])[1], encode: { x: 0, y: 1 } }] }), [opt])
  return <Chart option={fixed as echarts.EChartsOption} onClick={useClick(onPick)} timeZoom={zoomRange(fixed)} />
}

function JobGantt({ r, filter, onPick, picked }: { r: Replay; filter: Filter; onPick: (id: number) => void; picked: number | null }) {
  const { theme } = useApp() // 主题变化时按新的 CSS 变量重算配色
  const opt = useMemo(() => {
    let jobs = [...r.jobs].sort((a, b) => a.submit - b.submit)
    if (filter === 'moved') jobs = jobs.filter((j) => j.preempts > 0 || j.migrations > 0 || j.fails > 0)
    else if (filter === 'multi') jobs = jobs.filter((j) => j.gpu_count > 1)
    jobs = jobs.slice(0, 300)
    const rows = jobs.map((j) => `#${j.id} ${TYPE_LABEL[j.type] ?? j.type}×${j.gpu_count}`)
    const groupOf = new Map(r.jobs.map((j) => [j.id, j.group]))
    const items: (number | string)[][] = []
    let xmax = 0
    jobs.forEach((j, row) => {
      const segs = r.trajectories[String(j.id)] ?? []
      let cursor = j.submit
      for (const s of segs) {
        if (s.phase === 'starting' && s.start > cursor) items.push([row, cursor, s.start, j.id, 0])
        const end = s.end ?? s.start
        items.push([row, s.start, end, j.id, PHASES.indexOf(s.phase)])
        cursor = end
        xmax = Math.max(xmax, end)
      }
      if (!segs.length && j.finish == null) items.push([row, j.submit, j.submit + 3600, j.id, 0])
    })
    const marks: (number | string)[][] = []
    const rowOf = new Map(jobs.map((j, i) => [j.id, i]))
    for (const e of r.events)
      if ((e.ev === 'requeue' || e.ev === 'timeout') && rowOf.has(e.job as number)) marks.push([e.t, rowOf.get(e.job as number)!, e.ev === 'requeue' ? `重新排队${e.reason === 'node_down' ? '（节点故障）' : ''}` : '超时被杀', e.ev])
    const o = ganttOption(rows, items, groupOf, marks, xmax, picked, jobs.map((j) => j.group))
    return { ...o, series: [(o.series as object[])[0], { ...(o.series as object[])[1], encode: { x: 0, y: 1 } }] }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [r, filter, picked, theme])
  const count = useMemo(() => r.jobs.filter((j) => j.preempts > 0 || j.migrations > 0).length, [r])
  return (
    <>
      {filter === 'moved' && count === 0 && <p className="muted" style={{ margin: 8 }}>这个策略在这个场景下没有抢占或迁移，换成"全部"看看。</p>}
      <Chart option={opt as echarts.EChartsOption} onClick={useClick(onPick)} timeZoom={zoomRange(opt)} />
    </>
  )
}

function JobCard({ r, id, onClose }: { r: Replay; id: number; onClose: () => void }) {
  useApp() // 订阅主题：色块直接读 CSS 变量，切换主题时要重新渲染
  const j = r.jobs.find((x) => x.id === id)
  const segs = r.trajectories[String(id)] ?? []
  const evs = r.events.filter((e) => e.job === id)
  if (!j) return null
  const name = r.cluster.groups.find((g) => g.id === j.group)?.name ?? j.group
  const t0 = j.submit
  const t1 = Math.max(j.finish ?? 0, ...segs.map((s) => s.end ?? s.start), t0 + 1)
  const W = 340
  const x = (t: number) => ((t - t0) / (t1 - t0)) * W
  const acc: [string, number, string, number][] = [
    ['运行', j.acc.running ?? 0, groupCss(j.group), 1],
    ['启动', j.acc.startup ?? 0, groupCss(j.group), 0.4],
    ['存盘', j.acc.ckpt ?? 0, cssVar('--ink'), 1],
    ['宽限', j.acc.preempt ?? 0, cssVar('--critical'), 1],
  ]
  const accSum = acc.reduce((a, b) => a + b[1], 0) || 1
  let ax = 0
  return (
    <aside className="drawer static" aria-label={`任务 ${j.id} 的轨迹`}>
      <button className="btn close" onClick={onClose}>关闭</button>
      <h2 style={{ borderLeft: `4px solid ${groupCss(j.group)}`, paddingLeft: 10 }}>{name}的{TYPE_LABEL[j.type] ?? j.type} #{j.id}</h2>
      <p className="muted" style={{ margin: '4px 0 0' }}>{STATUS_LABEL[j.status] ?? j.status}，{j.gpu_count} 卡，每卡 {j.mem}G</p>

      <h4>从提交到结束</h4>
      <svg width="100%" viewBox={`0 0 ${W} 30`} role="img" aria-label="生命周期：灰色为排队，彩色为运行">
        <rect x={0} y={11} width={W} height={8} rx={2} fill="var(--rail)" />
        {segs.map((sg, i) => (
          <rect key={i} x={x(sg.start)} y={6} width={Math.max(1.5, x(sg.end ?? sg.start) - x(sg.start))} height={18} rx={2}
            fill={segColor(sg.phase, j.group)} opacity={PHASE_ALPHA[sg.phase] ?? 1}>
            <title>{`${PHASE_LABEL[sg.phase]}：${clock(sg.start).hhmm} 起，${dur((sg.end ?? sg.start) - sg.start)}`}</title>
          </rect>
        ))}
      </svg>
      <div className="track-ends muted"><span>{clock(t0).hhmm} 提交</span><span>{j.finish != null ? `${clock(j.finish).hhmm} 结束` : '未结束'}</span></div>

      <h4>占卡时间都花在哪</h4>
      <svg width="100%" viewBox={`0 0 ${W} 14`} role="img" aria-label="占卡时间构成">
        {acc.map(([l, v, c, o]) => {
          const w = (v / accSum) * W
          const el = w > 0.5 ? <rect key={l} x={ax} y={0} width={Math.max(0, w - 2)} height={14} rx={2} fill={c} opacity={o}><title>{`${l} ${dur(v)}`}</title></rect> : null
          ax += w
          return el
        })}
      </svg>
      <ul className="acc-key">
        {acc.map(([l, v, c, o]) => <li key={l}><i style={{ background: c, opacity: o }} />{l}<b className="num">{dur(v)}</b><span className="muted">{((v / accSum) * 100).toFixed(0)}%</span></li>)}
      </ul>

      <div className="kv" style={{ marginTop: 14 }}>
        <span>真实工作量</span><span>{dur(j.work)}（V100 当量）</span>
        <span>自报时长</span><span>{dur(j.walltime)}</span>
        <span>累计排队</span><span>{dur(j.queue_time)}</span>
        <span>完成用时 JCT</span><span>{dur(j.jct)}</span>
        <span>slowdown</span><span>{j.slowdown ?? '—'}</span>
        <span>抢占 / 迁移 / 故障</span><span>{j.preempts} / {j.migrations} / {j.fails}</span>
        <span>作废工作量</span><span>{dur(j.lost_work)}</span>
      </div>
      <h4>每一段</h4>
      <ul className="hist">
        {segs.map((sg, i) => (
          <li key={i}><span className="t">{clock(sg.start).hhmm}</span><span>{PHASE_LABEL[sg.phase]}，{sg.gpus.join('、')}{sg.rate ? `，速率 ${sg.rate}` : ''}{sg.note ? `（${sg.note}）` : ''}</span></li>
        ))}
      </ul>
      <h4>调度器的解释</h4>
      {evs.filter((e) => e.explain).map((e, i) => (
        <div className="explain" key={i} style={{ marginBottom: 8 }}>
          <p style={{ margin: 0 }}><span className="num muted">{clock(e.t).hhmm}</span> {(e.explain as Explain).text}</p>
        </div>
      ))}
    </aside>
  )
}
