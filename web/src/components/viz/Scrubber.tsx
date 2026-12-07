/**
 * 全程缩略图即滑块：背景是各组占卡的堆叠面积，顶部是事件刻度（红 = 抢占/超时，琥珀 = 节点故障），
 * 已播放部分亮、未播放部分暗。演示时一眼找到"出事"的时段，点一下就跳过去。
 */
import { useMemo, useRef, useState } from 'react'

import { clock } from '../../theme'
import type { TimeSample } from '../../types'

export interface Mark {
  t: number
  kind: 'preempt' | 'node' | 'ddl'
}

interface Props {
  t: number
  t0: number
  t1: number
  series: TimeSample[]
  groups: { id: string }[]
  total: number
  marks: Mark[]
  /** 不传则为只读（实时模式：只能看走过的路，不能拖） */
  onSeek?: (t: number) => void
}

const VW = 1000
const VH = 40
const BAND = 9
const COLS = 260

const fmt = (t: number) => {
  const c = clock(t)
  return `第 ${c.day} 天 ${c.hhmm}`
}

export function Scrubber({ t, t0, t1, series, groups, total, marks, onSeek }: Props) {
  const box = useRef<HTMLDivElement>(null)
  const [hover, setHover] = useState<number | null>(null)
  const span = Math.max(1, t1 - t0)
  const xOf = (tt: number) => ((tt - t0) / span) * VW

  // 降采样成固定列数的堆叠面积（只依赖数据本身，不随播放头重算）
  const areas = useMemo(() => {
    if (series.length < 2) return []
    const cols: TimeSample[] = []
    let k = 0
    for (let i = 0; i <= COLS; i++) {
      const tt = t0 + (span * i) / COLS
      while (k + 1 < series.length && series[k + 1].t <= tt) k++
      if (series[k].t > tt + span / COLS) break
      cols.push(series[k])
    }
    const base = new Array(cols.length).fill(0)
    const yOf = (v: number) => VH - (v / Math.max(1, total)) * (VH - BAND - 2)
    return groups.map((g) => {
      const top = cols.map((c, i) => base[i] + (c.groups[g.id]?.held ?? 0))
      const up = top.map((v, i) => `${i ? 'L' : 'M'}${((i / COLS) * VW).toFixed(1)},${yOf(v).toFixed(1)}`).join('')
      const down = base.map((v, i) => `L${((i / COLS) * VW).toFixed(1)},${yOf(v).toFixed(1)}`).reverse().join('')
      top.forEach((v, i) => (base[i] = v))
      return { id: g.id, d: up + down + 'Z' }
    })
  }, [series, groups, total, t0, span])

  const days = useMemo(() => {
    const out: number[] = []
    for (let d = Math.ceil(t0 / 86400) * 86400; d <= t1; d += 86400) if (d > t0) out.push(d)
    return out
  }, [t0, t1])

  const tAt = (clientX: number) => {
    const r = box.current!.getBoundingClientRect()
    return t0 + Math.max(0, Math.min(1, (clientX - r.left) / r.width)) * span
  }
  const px = (tt: number) => `${((tt - t0) / span) * 100}%`
  const near = hover == null ? [] : marks.filter((m) => Math.abs(m.t - hover) <= span / 120)

  const seekable = onSeek
    ? {
        role: 'slider',
        tabIndex: 0,
        'aria-valuemin': t0,
        'aria-valuemax': t1,
        'aria-valuenow': Math.round(t),
        'aria-valuetext': fmt(t),
        onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => {
          e.currentTarget.setPointerCapture(e.pointerId)
          onSeek(tAt(e.clientX))
        },
        onKeyDown: (e: React.KeyboardEvent) => {
          const step = ({ ArrowLeft: -3600, ArrowRight: 3600, PageDown: -6 * 3600, PageUp: 6 * 3600 } as Record<string, number>)[e.key]
          if (step) onSeek(Math.max(t0, Math.min(t1, t + step)))
          else if (e.key === 'Home') onSeek(t0)
          else if (e.key === 'End') onSeek(t1)
          else return
          e.preventDefault()
          e.stopPropagation()
        },
      }
    : { role: 'img' }

  return (
    <div
      ref={box}
      className={'scrub' + (onSeek ? '' : ' readonly')}
      aria-label={onSeek ? '回放进度' : '已运行时段的占卡与事件'}
      {...seekable}
      onPointerMove={(e) => {
        setHover(tAt(e.clientX))
        if (onSeek && e.buttons & 1) onSeek(tAt(e.clientX))
      }}
      onPointerLeave={() => setHover(null)}
    >
      <svg viewBox={`0 0 ${VW} ${VH}`} preserveAspectRatio="none" aria-hidden>
        {areas.map((a) => <path key={a.id} d={a.d} fill={`var(--g-${a.id})`} opacity={0.75} />)}
        {marks.map((m, i) => (
          <line key={i} x1={xOf(m.t)} x2={xOf(m.t)} y1={m.kind === 'node' ? 0 : 2} y2={BAND - 1} vectorEffect="non-scaling-stroke"
            stroke={m.kind === 'node' ? 'var(--warning)' : 'var(--critical)'} strokeWidth={m.kind === 'node' ? 3 : 1.5} opacity={0.9} />
        ))}
        {days.map((d) => <line key={d} x1={xOf(d)} x2={xOf(d)} y1={BAND} y2={VH} stroke="var(--ink-2)" strokeDasharray="2 3" vectorEffect="non-scaling-stroke" opacity={0.6} />)}
        <rect x={xOf(t)} y={0} width={Math.max(0, VW - xOf(t))} height={VH} fill="var(--bg)" opacity={0.62} />
      </svg>
      {days.map((d) => <span key={d} className="scrub-day" style={{ left: px(d) }}>第 {Math.floor(d / 86400) + 1} 天</span>)}
      <span className="scrub-head" style={{ left: px(t) }} />
      {hover != null && (
        <span className="scrub-tip" style={{ left: px(hover) }}>
          {fmt(hover)}
          {near.length > 0 && <em>{near.filter((m) => m.kind !== 'node').length ? `，抢占/超时 ${near.filter((m) => m.kind !== 'node').length} 次` : ''}{near.some((m) => m.kind === 'node') ? '，节点故障' : ''}</em>}
        </span>
      )}
    </div>
  )
}
