/** VFD 七段管：只画数字与冒号；未点亮的段也画出来（淡），像真的显示屏 */
const SEGS: Record<string, string> = {
  '0': 'abcdef', '1': 'bc', '2': 'abged', '3': 'abgcd', '4': 'fgbc',
  '5': 'afgcd', '6': 'afgedc', '7': 'abc', '8': 'abcdefg', '9': 'abcdfg', '-': 'g',
}
const DW = 14
const GAP = 4
const CW = 6
const T = 2.6
const X1 = 1.6
const X2 = 12.4
const Y = [1.6, 12, 22.4]

const h = (y: number) => `${X1 + T / 2},${y} ${X1 + T},${y - T / 2} ${X2 - T},${y - T / 2} ${X2 - T / 2},${y} ${X2 - T},${y + T / 2} ${X1 + T},${y + T / 2}`
const v = (x: number, y1: number, y2: number) => `${x},${y1 + T / 2} ${x + T / 2},${y1 + T} ${x + T / 2},${y2 - T} ${x},${y2 - T / 2} ${x - T / 2},${y2 - T} ${x - T / 2},${y1 + T}`
const POLY: Record<string, string> = {
  a: h(Y[0]), g: h(Y[1]), d: h(Y[2]),
  f: v(X1, Y[0], Y[1]), b: v(X2, Y[0], Y[1]),
  e: v(X1, Y[1], Y[2]), c: v(X2, Y[1], Y[2]),
}

export function SevenSeg({ text, height = 48 }: { text: string; height?: number }) {
  let x = 0
  const parts: React.ReactNode[] = []
  for (const [i, ch] of [...text].entries()) {
    if (ch === ':') {
      parts.push(<g key={i} transform={`translate(${x} 0)`} className="on"><circle cx={CW / 2} cy={8} r={1.5} /><circle cx={CW / 2} cy={16} r={1.5} /></g>)
      x += CW + GAP
      continue
    }
    const lit = SEGS[ch] ?? ''
    parts.push(
      <g key={i} transform={`translate(${x} 0)`}>
        {Object.entries(POLY).map(([k, pts]) => <polygon key={k} points={pts} className={lit.includes(k) ? 'on' : 'off'} />)}
      </g>,
    )
    x += DW + GAP
  }
  const w = x - GAP
  return (
    <svg className="sevenseg" viewBox={`-1 0 ${w + 3} 24`} height={height} width={(height * (w + 3)) / 24} aria-hidden>
      <g transform="skewX(-6) translate(1.5 0)">{parts}</g>
    </svg>
  )
}
