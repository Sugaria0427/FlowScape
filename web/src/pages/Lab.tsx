/** 实验室：批量运行（场景 × 策略 × 种子 × 负载），对比图、结果表、CSV/PNG 下载 */
import { useEffect, useMemo, useRef, useState } from 'react'

import { api, type LabJob } from '../api'
import { useMeta } from '../app-state'
import { Chart, baseOption, cssVar, exportChart } from '../charts'
import { policyColor } from './Fairness'

const METRICS: [string, string, boolean][] = [
  ['avg_wait_min', '平均排队（分钟）', false],
  ['min_group_satisfaction', '最低组配额满足率', true],
  ['jain_satisfaction', '组间 Jain 公平指数', true],
  ['worst_group_slowdown', '最惨组平均 slowdown', false],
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

  useEffect(() => () => window.clearTimeout(timer.current), [])
  // 深链接：/lab?job=<实验编号> 打开已有实验结果
  useEffect(() => {
    const id = new URLSearchParams(location.search).get('job')
    if (!id) return
    api.labJob(id).then((j) => {
      // 表单同步成该实验的配置，避免显示的勾选与结果不符
      setScen(j.spec.scenarios)
      setPols(j.spec.policies)
      setSeeds(j.spec.seeds.length)
      setLoads(j.spec.loads.filter((x) => x != null).join(','))
      poll(id)
    }).catch((e) => setErr(`找不到实验 ${id}：${e.message}（网关重启后实验记录会清空）`))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const poll = (id: string) => {
    api.labJob(id).then((j) => {
      setJob(j)
      if (j.status === 'running') timer.current = window.setTimeout(() => poll(id), 800)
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

  const total = scen.length * pols.length * seeds * Math.max(1, loads.split(/[,，\s]+/).filter(Boolean).length)
  const toggle = (xs: string[], set: (v: string[]) => void, v: string) => set(xs.includes(v) ? xs.filter((x) => x !== v) : [...xs, v])

  return (
    <div className="pad">
      <h1>实验室</h1>
      <p className="lead">批量跑"场景 × 策略 × 随机种子"，按种子取均值和标准差。这里的数字和图可以直接放进论文；每个人可以选自己关心的场景和指标出自己的图。</p>
      {meta && (
        <div className="panel" style={{ marginBottom: 16 }}>
          <div className="form" style={{ gridTemplateColumns: '90px 1fr' }}>
            <span>场景</span>
            <div className="checks">
              {meta.scenarios.map((s) => <label key={s.name} title={s.description}><input type="checkbox" checked={scen.includes(s.name)} onChange={() => toggle(scen, setScen, s.name)} />{s.title}</label>)}
            </div>
            <span>策略</span>
            <div className="checks">
              {meta.presets.map((p) => <label key={p.name}><input type="checkbox" checked={pols.includes(p.name)} onChange={() => toggle(pols, setPols, p.name)} />{p.label}</label>)}
            </div>
            <label htmlFor="seeds">随机种子数</label>
            <input id="seeds" type="number" min={1} max={10} value={seeds} onChange={(e) => setSeeds(Math.max(1, Math.min(10, Number(e.target.value))))} style={{ width: 80 }} />
            <label htmlFor="loads">负载系数</label>
            <input id="loads" type="text" placeholder="留空用场景默认；负载扫描如 0.6,0.8,1.0,1.2" value={loads} onChange={(e) => setLoads(e.target.value)} />
            <span />
            <label><input type="checkbox" checked={plots} onChange={(e) => setPlots(e.target.checked)} /> 同时生成论文用 PNG（matplotlib，稍慢）</label>
          </div>
          <div className="actions">
            <button className="btn primary" disabled={!scen.length || !pols.length || job?.status === 'running'} onClick={run}>
              运行 {total} 次仿真
            </button>
            {job?.status === 'running' && <span className="muted">已完成 {job.done} / {job.total}，用时 {job.elapsed_s} 秒</span>}
          </div>
          {job?.status === 'running' && <div className="progress" style={{ marginTop: 10 }}><span style={{ width: `${(job.done / job.total) * 100}%` }} /></div>}
          {err && <p className="error">{err}</p>}
          {job?.status === 'error' && <p className="error">实验出错：{job.error}</p>}
        </div>
      )}
      {job?.status === 'done' && job.table && <Results job={job} metric={metric} setMetric={setMetric} />}
    </div>
  )
}

type Row = NonNullable<LabJob['table']>[number]
const val = (r: Row, m: string) => (r[m] as { mean: number; std: number }) ?? { mean: 0, std: 0 }

function Results({ job, metric, setMetric }: { job: LabJob; metric: string; setMetric: (m: string) => void }) {
  const table = job.table!
  const scenarios = [...new Set(table.map((r) => r.scenario))]
  const policies = job.spec.policies
  const [label, higher] = METRICS.find((m) => m[0] === metric)!.slice(1) as [string, boolean]
  const chartBox = useRef<HTMLDivElement>(null)
  const loads = [...new Set(table.map((r) => r.load))]
  const sweep = loads.length > 1

  const option = useMemo(() => {
    const base = baseOption()
    const ink2 = cssVar('--ink-2')
    if (sweep) {
      const s0 = scenarios[0]
      return {
        ...base,
        legend: { ...(base.legend as object), data: policies },
        xAxis: { ...(base.xAxis as object), type: 'value', name: '负载系数', axisLabel: { color: ink2 } },
        yAxis: { ...(base.yAxis as object), type: 'value', name: label },
        series: policies.slice(0, 5).map((p, i) => ({
          name: p, type: 'line', symbolSize: 7, lineStyle: { width: p.startsWith('hcfs') ? 3 : 2, color: policyColor(p, i) }, itemStyle: { color: policyColor(p, i) },
          data: table.filter((r) => r.policy === p && r.scenario === s0).map((r) => [r.load, val(r, metric).mean]).sort((a, b) => Number(a[0]) - Number(b[0])),
        })),
      }
    }
    // 每个场景一个小图（grid），策略为类目轴；本项目算法蓝色，其余灰色
    const n = scenarios.length
    const cols = Math.min(3, n)
    const grids = scenarios.map((_, i) => ({ left: `${(i % cols) * (100 / cols) + 7}%`, width: `${100 / cols - 10}%`, top: `${Math.floor(i / cols) * (100 / Math.ceil(n / cols)) + 9}%`, height: `${100 / Math.ceil(n / cols) - 18}%` }))
    return {
      ...base,
      title: scenarios.map((s, i) => ({ text: s, left: grids[i].left, top: `${parseFloat(grids[i].top) - 7}%`, textStyle: { fontSize: 12, color: cssVar('--ink') } })),
      grid: grids,
      tooltip: { trigger: 'item', backgroundColor: cssVar('--panel'), borderColor: cssVar('--rail'), textStyle: { color: cssVar('--ink') } },
      xAxis: scenarios.map((_, i) => ({ gridIndex: i, type: 'category', data: policies, axisLabel: { color: ink2, rotate: 30, fontSize: 10 }, axisLine: { lineStyle: { color: cssVar('--rail') } } })),
      yAxis: scenarios.map((_, i) => ({ gridIndex: i, type: 'value', axisLabel: { color: ink2, fontSize: 10 }, splitLine: { lineStyle: { color: cssVar('--rail'), opacity: 0.5 } } })),
      series: scenarios.flatMap((s, i) => [
        {
          type: 'bar', xAxisIndex: i, yAxisIndex: i, barWidth: '60%',
          data: policies.map((p, k) => {
            const r = table.find((x) => x.scenario === s && x.policy === p)
            return { value: r ? +val(r, metric).mean.toFixed(4) : 0, itemStyle: { color: policyColor(p, k), borderRadius: [3, 3, 0, 0] } }
          }),
          label: { show: true, position: 'top', fontSize: 9, color: ink2, formatter: (p: { value: number }) => (Math.abs(p.value) >= 100 ? p.value.toFixed(0) : p.value.toPrecision(3)) },
        },
        {
          type: 'custom', xAxisIndex: i, yAxisIndex: i, z: 3,
          data: policies.map((p, k) => {
            const r = table.find((x) => x.scenario === s && x.policy === p)
            const v = r ? val(r, metric) : { mean: 0, std: 0 }
            return [k, v.mean - v.std, v.mean + v.std]
          }),
          renderItem: (_: unknown, api: { value: (i: number) => number; coord: (p: number[]) => number[] }) => {
            const lo = api.coord([api.value(0), api.value(1)])
            const hi = api.coord([api.value(0), api.value(2)])
            return { type: 'line', shape: { x1: lo[0], y1: lo[1], x2: hi[0], y2: hi[1] }, style: { stroke: ink2, lineWidth: 1 } }
          },
          tooltip: { show: false },
        },
      ]),
    }
  }, [table, scenarios, policies, metric, label, sweep, loads])

  return (
    <>
      <div className="toolbar">
        <select value={metric} onChange={(e) => setMetric(e.target.value)} aria-label="指标">
          {METRICS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </select>
        <span className="muted">{higher ? '越高越好' : '越低越好'}，竖线为 ± 1 个标准差</span>
        <button className="btn" onClick={() => exportChart(chartBox.current, `${metric}`)}>导出 PNG</button>
      </div>
      <div className="panel tall" ref={chartBox} style={{ marginBottom: 18 }}>
        <h3>{label}{sweep ? `（${scenarios[0]}，负载扫描）` : ''}</h3>
        <p className="sub">本项目算法为蓝色，基线为灰色。</p>
        <Chart option={option as never} />
      </div>
      <div className="panel" style={{ overflowX: 'auto', marginBottom: 18 }}>
        <h3>结果表</h3>
        <p className="sub">均值 ± 标准差（{job.spec.seeds.length} 个种子）。每个场景内每列最优值加粗。</p>
        <table className="data">
          <thead>
            <tr><th>场景 / 策略</th>{sweep && <th>负载</th>}{METRICS.map(([k, l]) => <th key={k}>{l}</th>)}</tr>
          </thead>
          <tbody>
            {table.map((r, i) => {
              const same = table.filter((x) => x.scenario === r.scenario && x.load === r.load)
              return (
                <tr key={i} className={r.policy.startsWith('hcfs') ? 'ours' : ''}>
                  <td>{r.scenario} / {r.policy}</td>
                  {sweep && <td>{r.load ?? '—'}</td>}
                  {METRICS.map(([k, , hi]) => {
                    const v = val(r, k)
                    const best = (hi ? Math.max : Math.min)(...same.map((x) => val(x, k).mean))
                    return <td key={k} className={v.mean === best ? 'best' : ''}>{fmt(v.mean)}<span className="muted"> ± {fmt(v.std)}</span></td>
                  })}
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      {job.files && (
        <div className="panel">
          <h3>下载</h3>
          <p className="sub">CSV 可直接用 Excel 打开；figs/ 下是 matplotlib 生成的论文图。</p>
          <div className="checks">
            {job.files.map((f) => <a key={f} href={`/api/lab/jobs/${job.id}/file/${f}`}>{f}</a>)}
          </div>
        </div>
      )}
    </>
  )
}

function fmt(x: number): string {
  if (!isFinite(x)) return '—'
  const a = Math.abs(x)
  return a >= 100 ? x.toFixed(0) : a >= 10 ? x.toFixed(1) : x.toFixed(3)
}
