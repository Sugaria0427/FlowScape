/** 表格单元格内条形：数字不变，底下一条比例条，最优值用白光带 */
interface Props {
  text: React.ReactNode
  frac: number
  best?: boolean
  color?: string
}

export function InlineBar({ text, frac, best, color }: Props) {
  return (
    <span className={'ibar' + (best ? ' best' : '')}>
      <span className="ibar-t">{text}</span>
      <span className="ibar-track" aria-hidden>
        <span style={{ width: `${Math.max(2, Math.min(1, frac) * 100)}%`, background: best ? 'var(--route)' : color ?? 'var(--ink-2)' }} />
      </span>
    </span>
  )
}
