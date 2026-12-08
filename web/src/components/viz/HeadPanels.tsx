/**
 * 页头的设备面板：沿用机柜前面板的画法（烤漆面板、四角螺丝、丝印字），每块都由真实数据驱动。
 * - VuMeters：公平性页，六块指针表头，指针摆到各组的配额满足率
 * - LogicAnalyzer：调度轨迹页，逻辑分析仪的五条通道画出一个任务的经历
 * - LedMatrix：实验室页，一颗灯一次仿真，按真实进度点亮
 */
import { useEffect, useState } from 'react'

import { clock, dur } from '../../theme'
import type { JobRecord, Segment } from '../../types'

/** 面板外壳：四角螺丝 + 左上角丝印标题 */
function Plate({ w, h, title, children, label }: { w: number; h: number; title: string; children: React.ReactNode; label: string }) {
  return (
    <svg className="head-panel" width={w} height={h} viewBox={`0 0 ${w} ${h}`} role="img" aria-label={label}>
      <rect x={0.5} y={0.5} width={w - 1} height={h - 1} rx={4} fill="var(--panel)" stroke="var(--lo)" />
      <rect x={1.5} y={1.5} width={w - 3} height={1} fill="var(--hi)" />
      {[[10, 10], [w - 10, 10], [10, h - 10], [w - 10, h - 10]].map(([x, y], i) => (
        <g key={i}><circle cx={x} cy={y} r={3.2} fill="var(--well)" stroke="var(--rail)" /><path d={`M${x - 2} ${y}h4`} stroke="var(--rail)" strokeWidth={1} /></g>
      ))}
      <text x={22} y={22} className="silk">{title}</text>
      {children}
    </svg>
  )
}

/** 挂载后下一帧才给真实值：让指针、光标从静止位置动起来，而不是一出现就在终点 */
function useArmed(key: unknown): boolean {
  // 记住"已就位"的是哪一份数据：数据一变，比较结果自然变回 false，下一帧再就位
  const [armedKey, setArmedKey] = useState<unknown>(undefined)
  useEffect(() => {
    let id = requestAnimationFrame(() => {
      id = requestAnimationFrame(() => setArmedKey(key))
    })
    return () => cancelAnimationFrame(id)
  }, [key])
  return armedKey === key
}

/** 表头下方地方小，组名用简称 */
const SHORT: Record<string, string> = { nlp: 'NLP', cv: 'CV', sys: '系统', ug: '本科', conf: '投会', rl: '夜猫子' }

export function VuMeters({ title, groups }: { title: string; groups: { id: string; name: string; value: number | null }[] }) {
  const armed = useArmed(groups.map((g) => g.value).join())
  const W = 560
  const H = 164
  const cw = (W - 36) / groups.length
  const ang = (v: number) => -58 + 116 * Math.max(0, Math.min(1, v))
  const label = `${title}：` + groups.map((g) => `${g.name} ${g.value == null ? '无数据' : Math.round(g.value * 100) + '%'}`).join('，')
  return (
    <Plate w={W} h={H} title={title} label={label}>
      {groups.map((g, i) => {
        const cx = 18 + cw * i + cw / 2
        const cy = 100
        const R = 34
        const pt = (a: number, r: number) => [cx + r * Math.sin((a * Math.PI) / 180), cy - r * Math.cos((a * Math.PI) / 180)]
        const arc = (a0: number, a1: number, r: number) => {
          const [x0, y0] = pt(a0, r)
          const [x1, y1] = pt(a1, r)
          return `M${x0} ${y0}A${r} ${r} 0 0 1 ${x1} ${y1}`
        }
        return (
          <g key={g.id}>
            {/* 表窗 */}
            <rect x={cx - cw / 2 + 4} y={36} width={cw - 8} height={90} rx={3} fill="var(--glass)" />
            <path d={arc(-58, 0, R)} className="vu-scale" />
            <path d={arc(0, 58, R)} className="vu-scale ok" />
            <path d={arc(-58, -29, R)} className="vu-scale bad" />
            {[0, 0.25, 0.5, 0.75, 1].map((v) => {
              const [x0, y0] = pt(ang(v), R + 1)
              const [x1, y1] = pt(ang(v), R + (v === 0.5 || v === 1 || v === 0 ? 7 : 4))
              return <path key={v} d={`M${x0} ${y0}L${x1} ${y1}`} className="vu-tick" />
            })}
            {/* 指针：先停在 0，数据到位后带过冲摆到读数 */}
            <g className="vu-needle" style={{ transform: `rotate(${armed && g.value != null ? ang(g.value) : -58}deg)`, transformOrigin: `${cx}px ${cy}px` }}>
              <path d={`M${cx} ${cy + 4}L${cx} ${cy - R + 2}`} />
            </g>
            <circle cx={cx} cy={cy} r={3.5} fill="var(--rail)" />
            <text x={cx} y={cy + 17} textAnchor="middle" className="vu-read">{g.value == null ? '—' : `${Math.round(g.value * 100)}%`}</text>
            <rect x={cx - 26} y={140} width={8} height={8} rx={2} fill={`var(--g-${g.id})`} />
            <text x={cx - 14} y={148} className="silk small">{SHORT[g.id] ?? g.name.slice(0, 4)}</text>
          </g>
        )
      })}
    </Plate>
  )
}

const CHANNELS: [string, string][] = [
  ['queue', '排队'],
  ['starting', '启动'],
  ['running', '运行'],
  ['ckpt', '存盘'],
  ['preempting', '被抢占'],
]

export function LogicAnalyzer({ job, segs }: { job: JobRecord | undefined; segs: Segment[] }) {
  const W = 470
  const H = 156
  const x0 = 70
  const x1 = W - 18
  // 轨迹里没有排队段：提交到第一次启动、每次被抢占后到重新启动之间的空隙就是在排队
  const sorted = [...segs].sort((p, q) => p.start - q.start)
  const all: { phase: string; start: number; end: number | null }[] = []
  let cur = job?.submit ?? sorted[0]?.start ?? 0
  for (const sg of sorted) {
    if (sg.start > cur + 1) all.push({ phase: 'queue', start: cur, end: sg.start })
    all.push(sg)
    cur = Math.max(cur, sg.end ?? sg.start)
  }
  const t0 = job?.submit ?? sorted[0]?.start ?? 0
  const t1 = Math.max(t0 + 1, ...all.map((s) => s.end ?? s.start))
  const x = (t: number) => x0 + ((t - t0) / (t1 - t0)) * (x1 - x0)
  const rowY = (i: number) => 52 + i * 21
  const hops = new Set(segs.filter((s) => s.phase === 'running').map((s) => s.gpus.join())).size
  const title = job ? `逻辑分析仪：#${job.id} 的一生` : '逻辑分析仪'
  const label = job
    ? `任务 #${job.id} 从 ${clock(t0).hhmm} 提交到 ${clock(t1).hhmm}，历时 ${dur(t1 - t0)}，在 ${hops} 组卡上运行过`
    : '选一个任务查看它的经历'
  return (
    <Plate w={W} h={H} title={title} label={label}>
      <rect x={x0 - 6} y={32} width={x1 - x0 + 12} height={112} rx={3} fill="var(--glass)" />
      {/* 示波器网格 */}
      {Array.from({ length: 9 }, (_, i) => <path key={i} d={`M${x0 + ((x1 - x0) * i) / 8} 34V142`} className="la-grid" />)}
      {CHANNELS.map(([, name], i) => <text key={name} x={x0 - 12} y={rowY(i) - 2} textAnchor="end" className="silk small">{name}</text>)}
      {job && (
        // key 随任务变化：换一个任务就重新扫一遍
        <g key={job.id} className="la-sweep">
          {CHANNELS.map(([ph], i) => {
            const y = rowY(i)
            const hi = y - 12
            let d = `M${x0} ${y}`
            let fill = ''
            for (const sg of all.filter((q) => q.phase === ph)) {
              const a = x(sg.start)
              const b = Math.max(a + 1.5, x(sg.end ?? t1))
              d += `L${a} ${y}L${a} ${hi}L${b} ${hi}L${b} ${y}`
              fill += `M${a} ${y}V${hi}H${b}V${y}Z`
            }
            d += `L${x1} ${y}`
            const bad = ph === 'preempting'
            return (
              <g key={ph}>
                <path d={fill} className={'la-fill' + (bad ? ' bad' : '')} />
                <path d={d} className={'la-trace' + (bad ? ' bad' : '')} />
              </g>
            )
          })}
          <path d={`M${x0} 34V142`} className="la-cursor" />
        </g>
      )}
      {job && <text x={W - 18} y={22} textAnchor="end" className="silk small">{`${clock(t0).hhmm} → ${clock(t1).hhmm}，${dur(t1 - t0)}，${hops} 组卡`}</text>}
    </Plate>
  )
}

export function LedMatrix({ rows, cols, done, running, caption }: { rows: number; cols: number; done: number; running: boolean; caption: string }) {
  const W = 470
  const H = 156
  const n = rows * cols
  // 灯太多时缩小灯珠，保证整块矩阵放得下
  const gap = 3
  const size = Math.max(4, Math.min(18, Math.floor(Math.min((W - 44) / cols, (H - 58) / rows) - gap)))
  const mw = cols * (size + gap) - gap
  const ox = (W - mw) / 2
  const oy = 38 + (H - 58 - (rows * (size + gap) - gap)) / 2
  return (
    <Plate w={W} h={H} title="试验台" label={`${caption}，已完成 ${done} / ${n}`}>
      <text x={W - 18} y={22} textAnchor="end" className="silk small">{caption}</text>
      {Array.from({ length: n }, (_, k) => {
        const r = Math.floor(k / cols)
        const c = k % cols
        const state = k < done ? 'on' : running && k === done ? 'busy' : ''
        return <rect key={k} className={'led-cell ' + state} style={{ animationDelay: `${(r + c) * 18}ms` }}
          x={ox + c * (size + gap)} y={oy + r * (size + gap)} width={size} height={size} rx={Math.min(3, size / 3)} />
      })}
      <text x={W / 2} y={H - 12} textAnchor="middle" className="silk small">
        {running ? `正在运行：${done} / ${n}` : done >= n && n > 0 ? `全部完成：${n} 次仿真` : `待运行：${n} 次仿真，一颗灯一次`}
      </text>
    </Plate>
  )
}
