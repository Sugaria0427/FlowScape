/** 迷你走势线：状态牌上给主指标配的"最近几小时"趋势，末端点标出当前值 */
interface Props {
  points: [number, number][]
  width?: number
  height?: number
  label: string
  /** y 轴下限固定为 0（数量类指标），否则按数据自适应 */
  zero?: boolean
}

export function Sparkline({ points, width = 120, height = 30, label, zero = true }: Props) {
  if (points.length < 2) return <svg className="spark" width={width} height={height} aria-hidden />
  const t0 = points[0][0]
  const t1 = points[points.length - 1][0]
  const vs = points.map((p) => p[1])
  const lo = zero ? 0 : Math.min(...vs)
  const hi = Math.max(...vs, lo + 1e-9)
  const x = (t: number) => ((t - t0) / Math.max(1, t1 - t0)) * (width - 4) + 1
  const y = (v: number) => height - 3 - ((v - lo) / (hi - lo)) * (height - 7)
  const d = points.map((p, i) => `${i ? 'L' : 'M'}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join('')
  const last = points[points.length - 1]
  return (
    <svg className="spark" width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={label}>
      <path d={`${d}L${x(t1).toFixed(1)},${height}L${x(t0).toFixed(1)},${height}Z`} fill="var(--ink)" opacity={0.07} />
      <path d={d} fill="none" stroke="var(--ink-2)" strokeWidth={1.5} strokeLinejoin="round" />
      <circle cx={x(last[0])} cy={y(last[1])} r={3} fill="var(--route)" stroke="var(--bg-2)" strokeWidth={1.5} />
    </svg>
  )
}
