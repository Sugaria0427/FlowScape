/** 启动面板：选场景与策略，启动实时仿真（守护进程）或离线回放 */
import { useState } from 'react'

import { api } from '../api'
import { shortLabel } from '../charts'
import { GROUP_ORDER } from '../theme'
import type { Meta, ScenarioMeta } from '../types'

interface Props {
  meta: Meta
  duel?: boolean
  onReplay: (scenario: string, policies: string[]) => void
  title: string
  lead: string
  pending?: string
}

export function Launch({ meta, duel, onReplay, title, lead, pending }: Props) {
  const [scenario, setScenario] = useState('nlp_flood')
  const [p1, setP1] = useState('hcfs')
  const [p2, setP2] = useState('stride')
  const [speed, setSpeed] = useState(120)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const policies = duel ? [p1, p2] : [p1]
  const label = (name: string) => shortLabel(meta.presets.find((p) => p.name === name)?.label ?? name)
  const main = meta.presets.filter((p) => !p.name.startsWith('hcfs_') || p.name === 'hcfs_pack')
  const maxH = Math.max(...meta.scenarios.map((s) => s.duration_h))
  // 所有场景共用一个 y 比例：条与条之间的高低可以直接比
  const peak = Math.max(1, ...meta.scenarios.map((s) => stackPeak(s)))

  const start = async () => {
    setBusy(true)
    setErr('')
    try {
      await api.daemonStart({ scenario, policies, speed })
    } catch (e) {
      setErr(`启动失败：${(e as Error).message}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="launch">
      <div className="launch-hero">
        <h1>{title}</h1>
        <p className="lead">{lead}</p>
        <RackMap groups={meta.cluster.groups.map((g) => g.id)} duel={duel ? [label(p1), label(p2)] : undefined} />
        <p className="launch-note">
          实时仿真会拉起 flowscaped 守护进程：每个课题组一个生成器进程，经消息队列把任务交给调度引擎，画面数据来自共享内存。
          离线回放直接在网关里跑完整场景，不需要守护进程，适合没有 Linux 环境时演示。
        </p>
      </div>
      <div className="launch-form plate">
        <fieldset className="scenarios">
          <legend className="lbl">场景<span className="sc-key">曲线为各组每小时提交的任务数（堆叠），暗底为夜间 0–8 点，红色斜纹为节点故障</span></legend>
          {meta.scenarios.map((s) => (
            <label key={s.name} className={'sc' + (s.name === scenario ? ' on' : '')}>
              <input type="radio" name="scenario" value={s.name} checked={s.name === scenario} onChange={() => setScenario(s.name)} />
              <span className="sc-t">{s.title}</span>
              <em className="sc-len num">{s.duration_h} 小时</em>
              <ScenarioStrip s={s} maxH={maxH} peak={peak} />
              {s.name === scenario && <span className="sc-d">{s.description}</span>}
            </label>
          ))}
        </fieldset>
        <div className="launch-row">
          <label className="field">
            <span className="lbl">{duel ? '上方策略' : '调度策略'}</span>
            <select value={p1} onChange={(e) => setP1(e.target.value)}>
              {main.map((p) => <option key={p.name} value={p.name}>{shortLabel(p.label)}</option>)}
            </select>
          </label>
          {duel && (
            <label className="field">
              <span className="lbl">下方策略</span>
              <select value={p2} onChange={(e) => setP2(e.target.value)}>
                {main.map((p) => <option key={p.name} value={p.name}>{shortLabel(p.label)}</option>)}
              </select>
            </label>
          )}
          <label className="field">
            <span className="lbl">实时倍速</span>
            <select value={speed} onChange={(e) => setSpeed(Number(e.target.value))}>
              {[30, 60, 120, 300, 600, 1200].map((x) => <option key={x} value={x}>×{x}（1 秒 = {x >= 60 ? `${x / 60} 分钟` : `${x} 秒`}）</option>)}
            </select>
          </label>
        </div>
        <div className="actions">
          <button className="btn primary big" disabled={busy} onClick={start}>
            {busy ? '正在启动守护进程' : '启动实时仿真'}
          </button>
          <button className="btn big" disabled={Boolean(pending)} onClick={() => onReplay(scenario, policies)}>离线回放</button>
        </div>
        {pending && <p className="state">{pending}</p>}
        {err && <p className="error">{err}</p>}
      </div>
    </div>
  )
}

const stackPeak = (s: ScenarioMeta) => {
  const rows = Object.values(s.arrivals ?? {})
  return rows.length ? Math.max(...rows[0].map((_, h) => rows.reduce((a, r) => a + (r[h] ?? 0), 0))) : 0
}

/**
 * 场景排班条：各组逐小时到达率按组堆叠。每小时同宽、y 比例全场景共用，
 * 所以 72 小时的场景更长、刷屏的尖峰更高；节点故障画红色斜纹，夜间 0–8 点压暗
 */
function ScenarioStrip({ s, maxH, peak }: { s: ScenarioMeta; maxH: number; peak: number }) {
  const H = 36
  const hours = s.duration_h
  const arr = s.arrivals ?? {}
  const ids = GROUP_ORDER.filter((g) => arr[g])
  const y = (v: number) => H - (v / peak) * (H - 2)
  // 从下往上累加：base[h] 是当前组的底边
  const base = Array<number>(hours).fill(0)
  const areas = ids.map((g) => {
    const lo = base.slice()
    arr[g].forEach((v, h) => (base[h] += v))
    const pt = (v: number[], h: number) => `L${h + 0.5},${y(v[h]).toFixed(2)}`
    const hs = [...Array(hours).keys()]
    const d = `M0,${y(lo[0]).toFixed(2)}L0,${y(base[0]).toFixed(2)}${hs.map((h) => pt(base, h)).join('')}`
      + `L${hours},${y(base[hours - 1]).toFixed(2)}L${hours},${y(lo[hours - 1]).toFixed(2)}${hs.reverse().map((h) => pt(lo, h)).join('')}Z`
    return { g, d }
  })
  const downs = (s.events ?? []).filter((e) => e.kind === 'node_down')
  const bursts = (s.events ?? []).filter((e) => e.kind === 'burst')
  const label = [
    `各组每小时提交任务数，峰值约 ${Math.round(stackPeak(s))} 个`,
    ...bursts.map((e) => `第 ${e.at_h}–${e.at_h + e.dur_h} 小时 ${e.group} 组到达率 ×${e.factor}`),
    ...downs.map((e) => `第 ${e.at_h}–${e.at_h + e.dur_h} 小时 ${e.node} 故障`),
  ].join('；')
  const pct = (h: number) => `${(h / hours) * 100}%`
  // SVG 按小时非等比拉伸，斜纹会被拉变形，故障区间用 HTML 覆盖层画
  return (
    <span className="sc-strip" style={{ width: `${(hours / maxH) * 100}%` }} role="img" aria-label={label}>
      <svg viewBox={`0 0 ${hours} ${H}`} preserveAspectRatio="none" aria-hidden>
        <rect width={hours} height={H} fill="var(--well)" />
        {Array.from({ length: Math.ceil(hours / 24) }, (_, d) => <rect key={d} x={d * 24} width={8} height={H} fill="var(--lo)" />)}
        {areas.map((a) => <path key={a.g} d={a.d} fill={`var(--g-${a.g})`} />)}
        {Array.from({ length: Math.floor((hours - 1) / 24) }, (_, d) => <rect key={d} x={(d + 1) * 24 - 0.1} width={0.2} height={H} fill="var(--ink-2)" />)}
      </svg>
      {downs.map((e, i) => <i key={i} className="sc-down" style={{ left: pct(e.at_h), width: pct(e.dur_h) }} title={`${e.node} 故障 ${e.dur_h} 小时`} />)}
    </span>
  )
}

/** 首屏示意：六个课题组的线槽里排着任务，线缆汇入调度器，再分到机柜里的服务器；
 *  对决模式下同一条任务流分给上下两套调度器与机柜，各自标上策略名。
 *  首次加载：任务块落入线槽 → 线缆从线槽描到调度器、再描到机柜 → 托架灯依次点亮 */
function RackMap({ groups, duel }: { groups: string[]; duel?: [string, string] }) {
  const ids = groups.length ? groups : GROUP_ORDER
  const W = 580
  const H = 270
  const laneY = (i: number) => 30 + i * ((H - 60) / (ids.length - 1))
  const RX = 348
  const rowH = 44
  const SWX = 262
  const SWW = 40
  // 每套机柜：顶边、行数、交换机高度与端口间距、标签、占用的伪随机种子
  const racks = duel
    ? [
        { top: 24, rows: 2, swH: 80, inStep: 9, outStep: 22, label: duel[0], seed: 0 },
        { top: 158, rows: 2, swH: 80, inStep: 9, outStep: 22, label: duel[1], seed: 5 },
      ]
    : [{ top: (H - 5 * rowH) / 2, rows: 5, swH: 124, inStep: 13, outStep: 14, label: '', seed: 0 }]
  return (
    <svg className="rackmap" viewBox={`0 0 ${W} ${H}`} role="img"
      aria-label={duel ? `示意图：同一批任务分别交给 ${duel[0]} 与 ${duel[1]} 两套调度器，各管一个机柜` : '示意图：六个课题组的任务在线槽里排队，经调度器分配到机柜里的 40 张卡'}>
      {racks.map((rk, ri) => {
        const swY = rk.top + (rk.rows * rowH - 5) / 2 - rk.swH / 2
        const portIn = (i: number) => swY + (duel ? 14 : 30) + i * rk.inStep
        const portOut = (r: number) => swY + (duel ? 29 : 36) + r * rk.outStep
        return (
          <g key={ri}>
            {ids.map((g, i) => {
              const y = laneY(i)
              return <path key={g} className="cable" pathLength={1} style={{ animationDelay: `${200 + i * 45 + ri * 120}ms` }} d={`M212 ${y}C236 ${y} ${SWX - 24} ${portIn(i)} ${SWX} ${portIn(i)}`} fill="none" stroke={`var(--g-${g})`} strokeOpacity={duel ? 0.4 : 0.55} strokeWidth={duel ? 1.4 : 1.8} />
            })}
            {Array.from({ length: rk.rows }, (_, r) => {
              const ry = rk.top + r * rowH + 18
              return <path key={r} className="cable" pathLength={1} style={{ animationDelay: `${520 + r * 60 + ri * 120}ms` }} d={`M${SWX + SWW} ${portOut(r)}C${SWX + SWW + 20} ${portOut(r)} ${RX - 20} ${ry} ${RX} ${ry}`} fill="none" stroke="var(--rail)" strokeWidth={1.8} />
            })}
            <rect x={SWX} y={swY} width={SWW} height={rk.swH} rx={3} fill="var(--panel)" stroke="var(--rail)" />
            {!duel && <text x={SWX + SWW / 2} y={swY + 15} textAnchor="middle" fontSize={9} fontWeight={700} fill="var(--ink-2)">调度器</text>}
            {ids.map((_, i) => <rect key={i} x={SWX + 4} y={portIn(i) - 3} width={7} height={6} rx={1} fill="var(--well)" />)}
            {Array.from({ length: rk.rows }, (_, r) => <rect key={r} x={SWX + SWW - 11} y={portOut(r) - 3} width={7} height={6} rx={1} fill="var(--well)" />)}
            {rk.label && <text x={RX} y={rk.top - 10} fontSize={12} fontWeight={700} fill="var(--ink)">{rk.label}</text>}
            <Cabinet x={RX} top={rk.top} rows={rk.rows} rowH={rowH} W={W} ids={ids} seed={rk.seed} delay={ri * 400} />
          </g>
        )
      })}
      {ids.map((g, i) => {
        const y = laneY(i)
        const n = [5, 2, 3, 6, 1, 4][i % 6]
        return (
          <g key={g}>
            <rect x={6} y={y - 6} width={12} height={12} rx={2.5} fill={`var(--g-${g})`} />
            <circle cx={12} cy={y} r={2.2} fill="var(--well)" />
            <rect x={28} y={y - 8} width={176} height={16} rx={3} fill="var(--well)" />
            <circle cx={212} cy={y} r={5} fill="var(--panel)" stroke="var(--rail)" />
            <circle cx={212} cy={y} r={2.6} fill={n > 4 ? 'var(--critical)' : 'var(--ink)'} />
            {Array.from({ length: n }, (_, k) => (
              <rect key={k} className="sled" style={{ animationDelay: `${60 + k * 40 + i * 25}ms` }} x={190 - k * 15} y={y - 4.5} width={9} height={9} rx={2} fill={`var(--g-${g})`} />
            ))}
          </g>
        )
      })}
    </svg>
  )
}

/** 机柜：立柱 + 若干台服务器，每台 8 个托架；占用按种子固定伪随机，每次渲染一样 */
function Cabinet({ x, top, rows, rowH, W, ids, seed, delay }: { x: number; top: number; rows: number; rowH: number; W: number; ids: string[]; seed: number; delay: number }) {
  const fill = Array.from({ length: rows * 8 }, (_, k) => ((k * 37 + 11 + seed * 5) % 17 < 12 ? ids[(k * 7 + 3 + seed) % ids.length] : null))
  return (
    <g>
      <rect x={x} y={top - 6} width={10} height={rows * rowH + 6} fill="var(--rail-2)" />
      <rect x={W - 10} y={top - 6} width={10} height={rows * rowH + 6} fill="var(--rail-2)" />
      {Array.from({ length: rows }, (_, r) => {
        const y0 = top + r * rowH
        return (
          <g key={r}>
            <rect x={x + 10} y={y0} width={W - x - 20} height={rowH - 5} fill="var(--panel)" />
            <rect x={W - 12} y={y0} width={10} height={rowH - 5} rx={1.5} fill="var(--panel-2)" />
            <circle cx={W - 7} cy={y0 + 6} r={2} fill="var(--well)" />
            <circle cx={W - 7} cy={y0 + rowH - 11} r={2} fill="var(--well)" />
            <circle cx={x + 18} cy={y0 + rowH - 12} r={2} fill="var(--run)" />
          </g>
        )
      })}
      {fill.map((g, k) => {
        const r = Math.floor(k / 8)
        const c = k % 8
        const sx = x + 30 + c * 24
        const sy = top + r * rowH + 5
        const ms = `${820 + delay + k * 18}ms` // 线缆描完之后才通电
        return (
          <g key={k}>
            <rect x={sx} y={sy} width={20} height={28} rx={2} fill="var(--well)" />
            {g && <rect className="sled" style={{ animationDelay: ms }} x={sx + 1.5} y={sy + 1.5} width={17} height={25} rx={1.5} fill={`var(--g-${g})`} />}
            {g && <circle className="sled" style={{ animationDelay: ms }} cx={sx + 15} cy={sy + 5} r={1.6} fill="var(--run)" />}
          </g>
        )
      })}
    </g>
  )
}
