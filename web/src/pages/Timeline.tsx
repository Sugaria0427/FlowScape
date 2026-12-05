/** 调度轨迹：按卡看（甘特图）/ 按任务看（排队 → 运行 → 被抢占 → 换卡恢复 → 完成） */
import type * as echarts from 'echarts'
import { useCallback, useMemo, useState } from 'react'

import { useMeta, useReplays } from '../app-state'
import { Chart, baseOption, cssVar, groupCss } from '../charts'
import { STATUS_LABEL, TYPE_LABEL, clock, dur } from '../theme'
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

  return (
    <div className="pad" style={{ maxWidth: 'none' }}>
      <h1>调度轨迹</h1>
      <p className="lead">GPU 任务不是普通进程：启动要加载环境和数据，被抢占要先存 checkpoint，换到别的卡还得重新加载。这里把每个任务在卡与卡之间的流动完整画出来。</p>
      <div className="toolbar">
        <select value={scenario} onChange={(e) => { setScenario(e.target.value); setPicked(null) }} aria-label="场景">
          {meta?.scenarios.map((s) => <option key={s.name} value={s.name}>{s.title}</option>)}
        </select>
        <select value={policy} onChange={(e) => { setPolicy(e.target.value); setPicked(null) }} aria-label="策略">
          {meta?.presets.map((p) => <option key={p.name} value={p.name}>{p.label}</option>)}
        </select>
        <div className="seg" role="group" aria-label="视图">
          <button className={mode === 'job' ? 'on' : ''} onClick={() => setMode('job')}>按任务看</button>
          <button className={mode === 'gpu' ? 'on' : ''} onClick={() => setMode('gpu')}>按卡看</button>
        </div>
        {mode === 'job' && (
          <div className="seg" role="group" aria-label="筛选任务">
            <button className={filter === 'moved' ? 'on' : ''} onClick={() => setFilter('moved')}>被抢占或迁移过的</button>
            <button className={filter === 'multi' ? 'on' : ''} onClick={() => setFilter('multi')}>多卡任务</button>
            <button className={filter === 'all' ? 'on' : ''} onClick={() => setFilter('all')}>全部（前 300 个）</button>
          </div>
        )}
      </div>
      <PhaseLegend />
      {loading && <p className="muted">正在生成轨迹……</p>}
      {error && <p className="error">{error}</p>}
      {r && (
        <div style={{ display: 'grid', gridTemplateColumns: picked != null ? 'minmax(0,1fr) 380px' : '1fr', gap: 16 }}>
          <div className="panel timeline-chart" style={{ padding: 8 }}>
            {mode === 'gpu' ? <GpuGantt r={r} onPick={setPicked} picked={picked} /> : <JobGantt r={r} filter={filter} onPick={setPicked} picked={picked} />}
          </div>
          {picked != null && <JobCard r={r} id={picked} onClose={() => setPicked(null)} />}
        </div>
      )}
    </div>
  )
}

function PhaseLegend() {
  const sw = (bg: string, label: string, extra: React.CSSProperties = {}) => (
    <span><i style={{ display: 'inline-block', width: 18, height: 10, background: bg, marginRight: 4, verticalAlign: -1, ...extra }} />{label}</span>
  )
  return (
    <p className="muted" style={{ display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: 13, margin: '0 0 10px' }}>
      {sw('var(--rail)', '排队')}
      {sw('var(--g-nlp)', '运行（颜色 = 课题组）')}
      {sw('var(--g-nlp)', '启动/恢复（淡色）', { opacity: 0.4 })}
      {sw('#ffffff', '保存 checkpoint', { border: '1px solid var(--rail)' })}
      {sw('var(--critical)', '被抢占宽限期')}
      <span style={{ color: 'var(--critical)' }}>| 重新排队 / 超时</span>
    </p>
  )
}

const PHASE_ALPHA: Record<string, number> = { running: 0.95, starting: 0.4, ckpt: 1, preempting: 1, queue: 1 }

function segColor(phase: string, group: string): string {
  if (phase === 'ckpt') return '#ffffff'
  if (phase === 'preempting') return cssVar('--critical')
  if (phase === 'queue') return cssVar('--rail')
  return groupCss(group)
}

/** custom series：每个数据项 [行, 起, 止, 任务号, 阶段序号] */
const PHASES = ['queue', 'starting', 'running', 'ckpt', 'preempting']

function ganttOption(rows: string[], items: (number | string)[][], groupOf: Map<number, string>, marks: (number | string)[][], xmax: number, picked: number | null): echarts.EChartsOption {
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
    xAxis: { type: 'value', min: 0, max: xmax, axisLabel: { color: ink2, formatter: (v: number) => `${Math.floor(v / 86400) + 1}天${clock(v).hhmm}` }, splitLine: { lineStyle: { color: cssVar('--rail'), opacity: 0.4 } } },
    yAxis: { type: 'category', data: rows, inverse: true, axisLabel: { color: ink2, fontSize: 11 }, axisLine: { lineStyle: { color: cssVar('--rail') } } },
    dataZoom: [
      { type: 'inside', xAxisIndex: 0, filterMode: 'weakFilter' },
      { type: 'slider', xAxisIndex: 0, height: 18, bottom: 8, filterMode: 'weakFilter' },
      { type: 'slider', yAxisIndex: 0, width: 14, right: 8, startValue: 0, endValue: Math.min(rows.length - 1, 39) },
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
        type: 'scatter', symbol: 'rect', symbolSize: [2, 14], itemStyle: { color: cssVar('--critical') }, data: marks, z: 5,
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

function GpuGantt({ r, onPick, picked }: { r: Replay; onPick: (id: number) => void; picked: number | null }) {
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
        for (const g of e.gpus as string[]) if (rowIdx.has(g)) marks.push([e.t, rowIdx.get(g)!, e.ev === 'requeue' ? `#${e.job} 重新排队` : `#${e.job} 超时`])
    return ganttOption(rows, items, groupOf, marks.map((m) => [m[0], m[1], m[2]]), xmax, picked)
  }, [r, picked])
  // 按卡视图的散点标记用 [t, 行] 编码，与 custom series 的 [行, 起, 止] 不同，这里改写 encode
  const fixed = useMemo(() => ({ ...opt, series: [(opt.series as object[])[0], { ...(opt.series as object[])[1], encode: { x: 0, y: 1 } }] }), [opt])
  return <Chart option={fixed as echarts.EChartsOption} onClick={useClick(onPick)} />
}

function JobGantt({ r, filter, onPick, picked }: { r: Replay; filter: Filter; onPick: (id: number) => void; picked: number | null }) {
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
      if ((e.ev === 'requeue' || e.ev === 'timeout') && rowOf.has(e.job as number)) marks.push([e.t, rowOf.get(e.job as number)!, e.ev === 'requeue' ? `重新排队${e.reason === 'node_down' ? '（节点故障）' : ''}` : '超时被杀'])
    const o = ganttOption(rows, items, groupOf, marks, xmax, picked)
    return { ...o, series: [(o.series as object[])[0], { ...(o.series as object[])[1], encode: { x: 0, y: 1 } }] }
  }, [r, filter, picked])
  const count = useMemo(() => r.jobs.filter((j) => j.preempts > 0 || j.migrations > 0).length, [r])
  return (
    <>
      {filter === 'moved' && count === 0 && <p className="muted" style={{ margin: 8 }}>这个策略在这个场景下没有抢占或迁移，换成"全部"看看。</p>}
      <Chart option={opt as echarts.EChartsOption} onClick={useClick(onPick)} />
    </>
  )
}

function JobCard({ r, id, onClose }: { r: Replay; id: number; onClose: () => void }) {
  const j = r.jobs.find((x) => x.id === id)
  const segs = r.trajectories[String(id)] ?? []
  const evs = r.events.filter((e) => e.job === id)
  if (!j) return null
  const name = r.cluster.groups.find((g) => g.id === j.group)?.name ?? j.group
  return (
    <div className="panel" style={{ alignSelf: 'start', maxHeight: '78vh', overflowY: 'auto' }}>
      <button className="btn" style={{ float: 'right' }} onClick={onClose}>关闭</button>
      <h3 style={{ borderLeft: `4px solid ${groupCss(j.group)}`, paddingLeft: 8 }}>{name}的{TYPE_LABEL[j.type] ?? j.type} #{j.id}</h3>
      <p className="sub">{STATUS_LABEL[j.status] ?? j.status}，{j.gpu_count} 卡，每卡 {j.mem}G</p>
      <div className="kv">
        <span>真实工作量</span><span>{dur(j.work)}（V100 当量）</span>
        <span>自报时长</span><span>{dur(j.walltime)}</span>
        <span>累计排队</span><span>{dur(j.queue_time)}</span>
        <span>完成用时 JCT</span><span>{dur(j.jct)}</span>
        <span>slowdown</span><span>{j.slowdown ?? '—'}</span>
        <span>抢占 / 迁移 / 故障</span><span>{j.preempts} / {j.migrations} / {j.fails}</span>
        <span>作废工作量</span><span>{dur(j.lost_work)}</span>
        <span>占卡去向</span><span>启动 {dur(j.acc.startup)}，运行 {dur(j.acc.running)}，存盘 {dur(j.acc.ckpt)}，宽限 {dur(j.acc.preempt)}</span>
      </div>
      <h4 style={{ margin: '14px 0 4px', fontSize: 13, color: 'var(--ink-2)' }}>每一段</h4>
      <ul className="hist">
        {segs.map((s, i) => (
          <li key={i}><span className="t">{clock(s.start).hhmm}</span><span>{PHASE_LABEL[s.phase]}，{s.gpus.join('、')}{s.rate ? `，速率 ${s.rate}` : ''}{s.note ? `（${s.note}）` : ''}</span></li>
        ))}
      </ul>
      <h4 style={{ margin: '14px 0 4px', fontSize: 13, color: 'var(--ink-2)' }}>调度器的解释</h4>
      {evs.filter((e) => e.explain).map((e, i) => (
        <div className="explain" key={i} style={{ marginBottom: 8 }}>
          <p style={{ margin: 0 }}><span className="num muted">{clock(e.t).hhmm}</span> {(e.explain as Explain).text}</p>
        </div>
      ))}
    </div>
  )
}
