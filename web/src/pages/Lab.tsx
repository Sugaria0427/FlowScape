/** 实验室：批量运行（场景 × 策略 × 种子 × 负载），名次矩阵、误差点图、结果表、CSV/PNG 下载 */
import { useEffect, useMemo, useRef, useState } from 'react'

import { api, type LabJob } from '../api'
import { useApp, useMeta } from '../app-state'
import { Chart, baseOption, cellSeries, cssVar, exportChart, isOurs, policyColor, policySymbol, seqRamp, shortLabel } from '../charts'
import { Chip } from '../components/viz/Chip'
import { LedMatrix } from '../components/viz/HeadPanels'
import { InlineBar } from '../components/viz/InlineBar'
import type { Meta } from '../types'

const METRICS: [string, string, boolean][] = [
  ['avg_wait_min', '平均排队（分钟）', false],
  ['min_group_satisfaction', '最吃亏组的配额满足率', true],
  ['jain_satisfaction', '组间 Jain 公平指数', true],
  ['worst_group_slowdown', '最吃亏组平均 slowdown', false],
  ['throughput_h', '吞吐量（任务/小时）', true],
  ['avg_jct_h', '平均完成时间 JCT（小时）', false],
  ['short_avg_wait_min', '短任务平均排队（分钟）', false],
  ['ddl_miss_rate', 'DDL 错过率', false],
  ['util', '名义占卡率', true],
  ['eff_util', '有效利用率', true],
  ['goodput_ratio', 'Goodput 比例', true],
  ['preempts', '抢占次数', false],
]

export function LabPage() {
  const { meta } = useMeta()
  const [scen, setScen] = useState<string[]>(['baseline_day', 'nlp_flood', 'tide'])
  const [pols, setPols] = useState<string[]>(['hcfs', 'stride', 'drf', 'mlfq', 'fcfs_easy'])
  const [seeds, setSeeds] = useState(3)
  const [loads, setLoads] = useState('')
  const [plots, setPlots] = useState(false)
  const [job, setJob] = useState<LabJob | null>(null)
  const [err, setErr] = useState('')
  const [metric, setMetric] = useState('avg_wait_min')
  const timer = useRef<number | undefined>(undefined)

  const [recent, setRecent] = useState<LabJob[] | null>(null)

  useEffect(() => () => window.clearTimeout(timer.current), [])
  // 打开已有实验：表单同步成该实验的配置，避免显示的勾选与结果不符
  const open = (id: string) => {
    setErr('')
    api.labJob(id).then((j) => {
      setScen(j.spec.scenarios)
      setPols(j.spec.policies)
      setSeeds(j.spec.seeds.length)
      setLoads(j.spec.loads.filter((x) => x != null).join(','))
      poll(id)
    }).catch((e) => setErr(`找不到实验 ${id}：${e.message}（网关重启后实验记录会清空）`))
  }
  // 深链接：/lab?job=<实验编号> 打开已有实验结果
  useEffect(() => {
    const id = new URLSearchParams(location.search).get('job')
    if (id) open(id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  // 最近运行：进入页面时和每次实验结束后刷新
  useEffect(() => {
    if (job?.status === 'running') return
    api.labJobs().then((js) => setRecent([...js].reverse())).catch(() => setRecent([]))
  }, [job?.status])

  const poll = (id: string) => {
    api.labJob(id).then((j) => {
      setJob(j)
      if (j.status === 'running') timer.current = window.setTimeout(() => poll(id), 800)
      else if (j.status === 'done') history.replaceState(null, '', `/lab?job=${id}`)
    }).catch((e) => setErr(e.message))
  }

  const run = async () => {
    setErr('')
    try {
      const ld = loads.split(/[,，\s]+/).filter(Boolean).map(Number).filter((x) => x > 0)
      const j = await api.labRun({ scenarios: scen, policies: pols, seeds: Array.from({ length: seeds }, (_, i) => i + 1), loads: ld, plots })
      setJob(j)
      poll(j.id)
    } catch (e) {
      setErr((e as Error).message)
    }
  }

  const nLoads = loads.split(/[,，\s]+/).filter(Boolean).length
  const total = scen.length * pols.length * seeds * Math.max(1, nLoads)
  const toggle = (xs: string[], set: (v: string[]) => void, v: string) => set(xs.includes(v) ? xs.filter((x) => x !== v) : [...xs, v])
  const running = job?.status === 'running'
  const eta = running && job.done > 0 ? Math.round((job.elapsed_s / job.done) * (job.total - job.done)) : null

  return (
    <div className="page-body">
      <div className="page-head has-panel">
        <h1>实验室</h1>
        <p>批量跑"场景 × 策略 × 随机种子"，按种子取均值和标准差。这里的数字和图可以直接放进论文；每个人可以挑自己关心的场景和指标出自己的图。</p>
        {/* 一颗灯一次仿真：行 = 场景（× 负载档），列 = 策略 × 种子；运行中按真实进度点亮 */}
        <LedMatrix rows={job ? job.spec.scenarios.length * Math.max(1, job.spec.loads.length) : scen.length * Math.max(1, nLoads)}
          cols={job ? job.spec.policies.length * job.spec.seeds.length : pols.length * seeds}
          done={job ? job.done : 0} running={running}
          caption={job ? `${job.spec.scenarios.length} 场景 × ${job.spec.policies.length} 策略 × ${job.spec.seeds.length} 种子` : `${scen.length} 场景 × ${pols.length} 策略 × ${seeds} 种子`} />
      </div>
      {meta && (
        <section className="config plate" aria-label="实验配置">
          <div className="field">
            <span className="lbl">场景</span>
            <div className="chips">
              {meta.scenarios.map((s) => <Chip key={s.name} on={scen.includes(s.name)} title={s.description} onClick={() => toggle(scen, setScen, s.name)}>{s.title}</Chip>)}
            </div>
          </div>
          <PolicyChips meta={meta} pols={pols} onToggle={(p) => toggle(pols, setPols, p)} />
          <div className="config-row">
            <label className="field">
              <span className="lbl">随机种子数</span>
              <input type="number" min={1} max={10} value={seeds} onChange={(e) => setSeeds(Math.max(1, Math.min(10, Number(e.target.value))))} style={{ width: 90 }} />
            </label>
            <label className="field grow">
              <span className="lbl">负载系数（留空用场景默认；做负载扫描就填 0.6,0.8,1.0,1.2）</span>
              <input type="text" placeholder="例如 0.6,0.8,1.0,1.2" value={loads} onChange={(e) => setLoads(e.target.value)} />
            </label>
            <label className="switch" style={{ alignSelf: 'end', height: 32 }}><input type="checkbox" checked={plots} onChange={(e) => setPlots(e.target.checked)} />同时生成论文用 PNG（matplotlib，稍慢）</label>
          </div>
          <div className="actions">
            <button className="btn primary big" disabled={!scen.length || !pols.length || running} onClick={run}>
              {running ? '正在运行' : `运行 ${total} 次仿真`}
            </button>
            {!running && <span className="muted">{scen.length} 个场景 × {pols.length} 个策略 × {seeds} 个种子{total > 60 ? '，次数较多，可能要几分钟' : ''}</span>}
            {running && (
              <div className="runbar" role="progressbar" aria-valuemin={0} aria-valuemax={job.total} aria-valuenow={job.done}>
                <div className="progress"><span style={{ width: `${(job.done / job.total) * 100}%` }} /></div>
                <span className="muted num">{job.done} / {job.total}，已用 {job.elapsed_s} 秒{eta != null ? `，大约还要 ${eta} 秒` : ''}</span>
              </div>
            )}
          </div>
          {err && <p className="error">{err}</p>}
          {job?.status === 'error' && <p className="error">实验出错：{job.error}</p>}
        </section>
      )}
      {job?.status === 'done' && job.table && meta
        ? <Results job={job} meta={meta} metric={metric} setMetric={setMetric} />
        : !running && meta && recent && <Recent jobs={recent} meta={meta} onOpen={open} />}
    </div>
  )
}

/** 还没有结果可看时：列出本次网关启动以来跑过的实验，点一下载入 */
function Recent({ jobs, meta, onOpen }: { jobs: LabJob[]; meta: Meta; onOpen: (id: string) => void }) {
  const title = (n: string) => meta.scenarios.find((s) => s.name === n)?.title ?? n
  const pol = (n: string) => shortLabel(meta.presets.find((p) => p.name === n)?.label ?? n)
  if (!jobs.length) return <p className="lab-empty">选好场景和策略，点“运行”，名次矩阵、误差点图和结果表会出现在这里。</p>
  return (
    <section className="section recent">
      <header><h2>最近运行</h2><span className="sub">本次网关启动以来跑过的实验，点一条载入结果；网关重启后会清空。</span></header>
      <ul>
        {jobs.map((j) => (
          <li key={j.id}>
            <button type="button" onClick={() => onOpen(j.id)} disabled={j.status !== 'done'}>
              <span className="recent-what">{j.spec.scenarios.map(title).join('、')}</span>
              <span className="muted">{j.spec.policies.length <= 3 ? j.spec.policies.map(pol).join('、') : `${j.spec.policies.length} 个策略`} × {j.spec.seeds.length} 个种子{j.spec.loads.some((x) => x != null) ? ` × ${j.spec.loads.length} 档负载` : ''}</span>
              <span className={'recent-st num' + (j.status === 'error' ? ' bad' : '')}>{j.status === 'done' ? `${j.total} 次，用时 ${j.elapsed_s} 秒` : j.status === 'error' ? '出错' : `${j.done} / ${j.total}`}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}

function PolicyChips({ meta, pols, onToggle }: { meta: Meta; pols: string[]; onToggle: (p: string) => void }) {
  const groups: [string, Meta['presets']][] = [
    ['对照基线', meta.presets.filter((p) => !isOurs(p.name))],
    ['HCFS 及消融', meta.presets.filter((p) => isOurs(p.name))],
  ]
  return (
    <div className="policy-groups">
      {groups.map(([title, ps]) => (
        <div className="field" key={title}>
          <span className="lbl">{title}</span>
          <div className="chips">
            {ps.map((p) => <Chip key={p.name} on={pols.includes(p.name)} color={policyColor(p.name)} title={p.label} onClick={() => onToggle(p.name)}>{shortLabel(p.label)}</Chip>)}
          </div>
        </div>
      ))}
    </div>
  )
}

type Row = NonNullable<LabJob['table']>[number]
const val = (r: Row, m: string) => (r[m] as { mean: number; std: number }) ?? { mean: 0, std: 0 }

function Results({ job, meta, metric, setMetric }: { job: LabJob; meta: Meta; metric: string; setMetric: (m: string) => void }) {
  const table = job.table!
  const { theme } = useApp() // 主题变化时按新的 CSS 变量重算配色
  const scenarios = useMemo(() => [...new Set(table.map((r) => r.scenario))], [table])
  const policies = job.spec.policies
  const [label, higher] = METRICS.find((m) => m[0] === metric)!.slice(1) as [string, boolean]
  const chartBox = useRef<HTMLDivElement>(null)
  const loads = useMemo(() => [...new Set(table.map((r) => r.load))], [table])
  const sweep = loads.length > 1
  const pl = (p: string) => shortLabel(meta.presets.find((x) => x.name === p)?.label ?? p)
  const sl = (s: string) => meta.scenarios.find((x) => x.name === s)?.title ?? s
  const cell = (s: string, p: string) => table.find((x) => x.scenario === s && x.policy === p && (!sweep || x.load === loads[loads.length - 1]))
  const better = (a: number, b: number) => (higher ? b - a : a - b)

  // 每个场景内各策略的名次（1 = 最好）
  const ranks = useMemo(() => {
    const m = new Map<string, Map<string, number>>()
    for (const s of scenarios) {
      const vs = policies.map((p) => ({ p, v: cell(s, p) ? val(cell(s, p)!, metric).mean : NaN })).filter((x) => isFinite(x.v))
      vs.sort((a, b) => better(a.v, b.v))
      m.set(s, new Map(vs.map((x, i) => [x.p, i + 1])))
    }
    return m
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [table, metric])

  const heat = useMemo(() => {
    const base = baseOption()
    const ramp = seqRamp(cssVar('--ink'), 0.1)
    const n = policies.length
    const data = scenarios.flatMap((s, y) => policies.map((p, x) => {
      const r = ranks.get(s)?.get(p)
      const t = r ? 1 - (r - 1) / Math.max(1, n - 1) : 0
      const c = cell(s, p)
      return { value: [x, y, r ?? '—'], itemStyle: { color: ramp(t * 0.85) }, label: r ? String(r) : '—', labelColor: t > 0.55 ? cssVar('--bg') : cssVar('--ink'), raw: c ? val(c, metric) : null }
    }))
    return {
      ...base,
      grid: { left: 110, right: 12, top: 8, bottom: 64 },
      tooltip: {
        ...(base.tooltip as object), trigger: 'item',
        formatter: (p: { data: { value: [number, number, number]; raw: { mean: number; std: number } | null } }) =>
          `${sl(scenarios[p.data.value[1]])} / ${pl(policies[p.data.value[0]])}<br/>第 ${p.data.value[2]} 名，${p.data.raw ? `${fmt(p.data.raw.mean)} ± ${fmt(p.data.raw.std)}` : '无数据'}`,
      },
      xAxis: { type: 'category', data: policies.map(pl), axisLine: { show: false }, axisTick: { show: false }, axisLabel: { color: cssVar('--ink'), interval: 0, fontSize: 12, width: 90, overflow: 'break' } },
      yAxis: { type: 'category', data: scenarios.map(sl), inverse: true, axisLine: { show: false }, axisTick: { show: false }, axisLabel: { color: cssVar('--ink'), fontSize: 13 } },
      series: [cellSeries(data, 18)],
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ranks, scenarios, policies, theme])

  const dots = useMemo(() => {
    const base = baseOption()
    const ink2 = cssVar('--ink-2')
    if (sweep) {
      const s0 = scenarios[0]
      return {
        ...base,
        grid: { left: 56, right: 140, top: 40, bottom: 40 },
        legend: { ...(base.legend as object), data: policies.map(pl) },
        xAxis: { ...(base.xAxis as object), type: 'value', name: '负载系数', nameLocation: 'middle', nameGap: 28, axisLabel: { color: ink2 } },
        yAxis: { ...(base.yAxis as object), type: 'value', name: label },
        series: policies.map((p) => ({
          name: pl(p), type: 'line', symbol: policySymbol(p), symbolSize: 9, lineStyle: { width: isOurs(p) ? 3 : 2, color: policyColor(p) }, itemStyle: { color: policyColor(p) },
          endLabel: { show: true, formatter: '{a}', color: ink2, fontSize: 11 }, labelLayout: { moveOverlap: 'shiftY' },
          data: table.filter((r) => r.policy === p && r.scenario === s0).map((r) => [r.load, val(r, metric).mean]).sort((a, b) => Number(a[0]) - Number(b[0])),
        })),
      }
    }
    // 每个场景一个横向小图：策略按表现排序（最好的在上），点为均值，横线为 ± 1 个标准差
    const n = scenarios.length
    const cols = Math.min(3, n)
    const rowsN = Math.ceil(n / cols)
    const gw = 100 / cols
    const gh = 100 / rowsN
    const grids = scenarios.map((_, i) => ({ left: `${(i % cols) * gw + 1}%`, width: `${gw - 4}%`, top: `${Math.floor(i / cols) * gh + 8}%`, height: `${gh - 16}%`, containLabel: true }))
    const order = scenarios.map((s) => {
      const r = ranks.get(s)!
      return [...policies].filter((p) => r.has(p)).sort((a, b) => r.get(a)! - r.get(b)!)
    })
    return {
      ...base,
      title: scenarios.map((s, i) => ({ text: sl(s), left: grids[i].left, top: `${parseFloat(grids[i].top) - 6}%`, textStyle: { fontSize: 13, fontWeight: 600, color: cssVar('--ink') } })),
      grid: grids,
      tooltip: { ...(base.tooltip as object), trigger: 'item', formatter: (p: { data: { v: { mean: number; std: number }; p: string } }) => `${pl(p.data.p)}<br/>${fmt(p.data.v.mean)} ± ${fmt(p.data.v.std)}` },
      // 点图比的是点与点的距离，不需要零基线：按数据范围取轴，差距才看得出来
      xAxis: scenarios.map((_, i) => ({ ...(base.xAxis as object), gridIndex: i, type: 'value', scale: true, splitNumber: 3, axisLine: { show: false }, splitLine: { show: true, lineStyle: { color: cssVar('--rail-2'), type: 'dashed' } }, axisLabel: { color: ink2, fontFamily: cssVar('--num'), formatter: (v: number) => String(+v.toFixed(Math.abs(v) >= 100 ? 0 : Math.abs(v) >= 10 ? 1 : 2)) } })),
      yAxis: scenarios.map((_, i) => ({ gridIndex: i, type: 'category', inverse: true, data: order[i].map(pl), axisLine: { show: false }, axisTick: { show: false }, axisLabel: { color: cssVar('--ink'), fontSize: 12 } })),
      series: scenarios.flatMap((s, i) => [
        {
          type: 'custom', xAxisIndex: i, yAxisIndex: i, silent: true,
          data: order[i].map((p, k) => { const v = val(cell(s, p)!, metric); return [v.mean - v.std, v.mean + v.std, k] }),
          renderItem: (_: unknown, api: { value: (i: number) => number; coord: (p: number[]) => number[] }) => {
            const a = api.coord([Math.max(0, api.value(0)), api.value(2)])
            const b = api.coord([api.value(1), api.value(2)])
            return { type: 'group', children: [
              { type: 'line', shape: { x1: a[0], y1: a[1], x2: b[0], y2: b[1] }, style: { stroke: ink2, lineWidth: 1.5 } },
              { type: 'line', shape: { x1: a[0], y1: a[1] - 4, x2: a[0], y2: a[1] + 4 }, style: { stroke: ink2, lineWidth: 1.5 } },
              { type: 'line', shape: { x1: b[0], y1: b[1] - 4, x2: b[0], y2: b[1] + 4 }, style: { stroke: ink2, lineWidth: 1.5 } },
            ] }
          },
        },
        {
          type: 'scatter', xAxisIndex: i, yAxisIndex: i, z: 3,
          data: order[i].map((p, k) => {
            const v = val(cell(s, p)!, metric)
            const show = isOurs(p) || k === 0
            return {
              value: [v.mean, k], p, v, symbol: policySymbol(p), symbolSize: isOurs(p) ? 13 : 10,
              itemStyle: { color: policyColor(p), borderColor: cssVar('--bg'), borderWidth: 2 },
              label: { show, position: 'right', distance: 10, color: cssVar('--ink'), fontFamily: cssVar('--num'), fontSize: 13, formatter: () => fmt(v.mean) },
            }
          }),
        },
      ]),
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [table, scenarios, policies, metric, label, sweep, ranks, theme])

  const main = policies.find((p) => p === 'hcfs') ?? policies.find(isOurs)
  const wins = main ? scenarios.filter((s) => ranks.get(s)?.get(main) === 1).length : 0
  const others = main ? scenarios.filter((s) => ranks.get(s)?.get(main) !== 1) : []

  return (
    <>
      <div className="controls results-bar">
        <label className="field">
          <span className="lbl">看哪个指标</span>
          <select value={metric} onChange={(e) => setMetric(e.target.value)}>
            {METRICS.map(([k, l, h]) => <option key={k} value={k}>{l}（{h ? '越高越好' : '越低越好'}）</option>)}
          </select>
        </label>
        <button className="btn" onClick={() => exportChart(chartBox.current, `${metric}`)}>导出点图 PNG</button>
      </div>
      {main && !sweep && (
        <p className="finding">
          按「{label}」，{pl(main)} 在 <b>{scenarios.length}</b> 个场景里有 <b>{wins}</b> 个排第一
          {others.length ? `；在${others.map((s) => `「${sl(s)}」排第 ${ranks.get(s)?.get(main) ?? '—'}`).join('、')}` : ''}。
        </p>
      )}
      {!sweep && (
        <section className="section">
          <header><h2>名次矩阵</h2><span className="sub">每个场景内按「{label}」排名，1 为最好，颜色越醒目名次越靠前。悬停看均值与标准差。</span></header>
          <Chart option={heat as never} className="chart" style={{ height: 84 + scenarios.length * 56 }} />
        </section>
      )}
      <section className="section" ref={chartBox}>
        <header><h2>{label}{sweep ? `：${sl(scenarios[0])} 的负载扫描` : '：各场景的均值与波动'}</h2></header>
        <p className="sub">{sweep ? '横轴为负载系数，线尾标策略名。' : `点为 ${job.spec.seeds.length} 个种子的均值，横线为 ± 1 个标准差；每个小图里策略按表现从好到坏排列，蓝色圆点是本项目算法。`}</p>
        <Chart option={dots as never} className="chart" style={{ height: sweep ? 420 : Math.ceil(scenarios.length / 3) * (80 + policies.length * 34) }} />
      </section>
      <section className="section">
        <header><h2>结果表</h2><span className="sub">均值 ± 标准差（{job.spec.seeds.length} 个种子），每个场景内每列最优值高亮。</span></header>
        <div style={{ overflowX: 'auto' }}>
          <table className="data">
            <thead>
              <tr><th>场景 / 策略</th>{sweep && <th>负载</th>}{METRICS.map(([k, l]) => <th key={k}>{l}</th>)}</tr>
            </thead>
            <tbody>
              {table.map((r, i) => {
                const same = table.filter((x) => x.scenario === r.scenario && x.load === r.load)
                return (
                  <tr key={i} className={isOurs(r.policy) ? 'ours' : ''}>
                    <td>{sl(r.scenario)} / {pl(r.policy)}</td>
                    {sweep && <td>{r.load ?? '—'}</td>}
                    {METRICS.map(([k, , hi]) => {
                      const v = val(r, k)
                      const vs = same.map((x) => val(x, k).mean)
                      const best = (hi ? Math.max : Math.min)(...vs)
                      const max = Math.max(...vs.map(Math.abs), 1e-9)
                      return <td key={k}><InlineBar text={<>{fmt(v.mean)}<span className="muted"> ± {fmt(v.std)}</span></>} frac={Math.abs(v.mean) / max} best={v.mean === best} color={policyColor(r.policy)} /></td>
                    })}
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </section>
      {job.files && (
        <section className="section">
          <header><h2>下载</h2><span className="sub">CSV 可以直接用 Excel 打开；figs/ 下是 matplotlib 生成的论文图。</span></header>
          <ul className="files">
            {job.files.map((f) => <li key={f}><a href={`/api/lab/jobs/${job.id}/file/${f}`}>{f}</a></li>)}
          </ul>
        </section>
      )}
    </>
  )
}

function fmt(x: number): string {
  if (!isFinite(x)) return '—'
  const a = Math.abs(x)
  return a >= 100 ? x.toFixed(0) : a >= 10 ? x.toFixed(1) : x.toFixed(3)
}
