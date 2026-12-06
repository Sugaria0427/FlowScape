/** 卡位条：集群里每张卡一格，按占用它的课题组着色——"占了多少、被谁占"一眼可见 */
import type { ClusterStore } from '../../store'

interface Props {
  store: ClusterStore
  width?: number
  height?: number
}

export function GpuStrip({ store, width = 280, height = 26 }: Props) {
  const nodes = store.cluster.nodes
  const n = store.gpuOrder.length
  const nodeGap = 5
  const gap = 1.5
  const cw = (width - nodeGap * (nodes.length - 1) - gap * (n - nodes.length)) / Math.max(1, n)
  const cells: React.ReactNode[] = []
  let x = 0
  for (const node of nodes) {
    for (const g of node.gpus) {
      const gv = store.gpus.get(g.id)
      if (!gv) continue
      const tip = `${g.id}：${!gv.healthy ? '故障' : gv.allocs.length ? gv.allocs.map((a) => `${store.groupName(a.group)} #${a.job}`).join('、') : '空闲'}`
      if (!gv.healthy) {
        cells.push(
          <g key={g.id}>
            <title>{tip}</title>
            <rect x={x} y={0} width={cw} height={height} rx={1.5} fill="var(--critical)" opacity={0.25} />
            <path d={`M${x},${height}L${x + cw},0`} stroke="var(--critical)" strokeWidth={1.5} />
          </g>,
        )
      } else if (!gv.allocs.length) {
        cells.push(<rect key={g.id} x={x} y={0} width={cw} height={height} rx={1.5} fill="var(--rail-2)"><title>{tip}</title></rect>)
      } else {
        // 共享（MIG/MPS）的卡按任务数纵向切分
        const k = gv.allocs.length
        const h = (height - (k - 1)) / k
        cells.push(
          <g key={g.id}>
            <title>{tip}</title>
            {gv.allocs.map((a, i) => {
              const borrowed = store.jobs.get(a.job)?.guaranteed === false
              return (
                <rect key={i} x={x + (borrowed ? 0.75 : 0)} y={i * (h + 1) + (borrowed ? 0.75 : 0)} width={cw - (borrowed ? 1.5 : 0)} height={h - (borrowed ? 1.5 : 0)} rx={1.5}
                  fill={`var(--g-${a.group})`} fillOpacity={borrowed ? 0.4 : 1} stroke={borrowed ? `var(--g-${a.group})` : 'none'} strokeWidth={1.5} />
              )
            })}
          </g>,
        )
      }
      x += cw + gap
    }
    x += nodeGap - gap
  }
  return (
    <svg className="gpustrip" width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label="每张卡的占用情况">
      {cells}
    </svg>
  )
}
