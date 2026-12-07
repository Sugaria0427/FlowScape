/** 六组配额满足率小竖条：组间公平指数只是一个数，这里把"谁吃亏"画出来 */
interface Props {
  groups: { id: string; name: string; satNow: number }[]
  height?: number
}

export function SatBars({ groups, height = 30 }: Props) {
  const bw = 8
  const gap = 5
  const width = groups.length * (bw + gap) - gap
  return (
    <svg className="satbars" width={width} height={height + 6} viewBox={`0 0 ${width} ${height + 6}`} role="img" aria-label="各组当前配额满足率">
      {groups.map((g, i) => {
        const v = Math.max(0, Math.min(1, g.satNow))
        const h = Math.max(2, v * height)
        const x = i * (bw + gap)
        return (
          <g key={g.id}>
            <title>{`${g.name}：配额满足率 ${(v * 100).toFixed(0)}%`}</title>
            <rect x={x} y={6} width={bw} height={height} rx={2} fill="var(--rail-2)" />
            <rect x={x} y={6 + height - h} width={bw} height={h} rx={2} fill={`var(--g-${g.id})`} />
            {v < 0.5 && <circle cx={x + bw / 2} cy={2.5} r={2.5} fill="var(--critical)" />}
          </g>
        )
      })}
    </svg>
  )
}
