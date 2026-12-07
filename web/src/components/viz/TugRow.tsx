/** 拔河条：两个策略比一个指标，条从中线伸向领先的一方，长度 = 相对差距 */
interface Props {
  label: string
  a: number
  b: number
  higherBetter: boolean
  fmt: (v: number) => string
}

export function winner(a: number, b: number, higherBetter: boolean): -1 | 0 | 1 {
  if (!isFinite(a) || !isFinite(b) || Math.abs(a - b) < 1e-9) return 0
  return (higherBetter ? a > b : a < b) ? -1 : 1
}

export function TugRow({ label, a, b, higherBetter, fmt }: Props) {
  const w = winner(a, b, higherBetter)
  const m = Math.max(Math.abs(a), Math.abs(b), 1e-9)
  const rel = w === 0 ? 0 : Math.min(1, Math.abs(a - b) / m)
  // 很小的差距也给最短 6% 的条，避免"领先了但看不见"
  const len = w === 0 ? 0 : Math.max(6, rel * 100)
  return (
    <div className="tug" role="group" aria-label={`${label}：${fmt(a)} 对 ${fmt(b)}${w === 0 ? '，持平' : w < 0 ? '，左方领先' : '，右方领先'}`}>
      <span className="tug-l">{label}</span>
      <span className={'tug-a num' + (w < 0 ? ' win' : w > 0 ? ' lose' : '')}>{fmt(a)}</span>
      <span className="tug-bar" aria-hidden>
        <i className="half left">{w < 0 && <b style={{ width: `${len}%` }} />}</i>
        <i className="half right">{w > 0 && <b style={{ width: `${len}%` }} />}</i>
      </span>
      <span className={'tug-b num' + (w > 0 ? ' win' : w < 0 ? ' lose' : '')}>{fmt(b)}</span>
    </div>
  )
}
