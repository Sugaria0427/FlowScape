/** 多选胶囊与弹层：替代复选框墙和平铺按钮 */
import { useEffect, useRef, useState } from 'react'

interface ChipProps {
  on: boolean
  color?: string
  disabled?: boolean
  title?: string
  onClick: () => void
  children: React.ReactNode
}

export function Chip({ on, color, disabled, title, onClick, children }: ChipProps) {
  return (
    <button type="button" className="chip" aria-pressed={on} disabled={disabled} title={title} onClick={onClick}
      style={color ? ({ ['--c' as string]: color } as React.CSSProperties) : undefined}>
      <i aria-hidden />
      {children}
    </button>
  )
}

interface PopProps {
  label: React.ReactNode
  className?: string
  align?: 'left' | 'right'
  up?: boolean
  children: (close: () => void) => React.ReactNode
}

/** 按钮 + 弹层：点外面或按 Esc 关闭，关闭后焦点回到按钮 */
export function Popover({ label, className = 'btn', align = 'left', up, children }: PopProps) {
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const btn = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!open) return
    const down = (e: PointerEvent) => !box.current?.contains(e.target as Node) && setOpen(false)
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setOpen(false)
        btn.current?.focus()
      }
    }
    document.addEventListener('pointerdown', down)
    document.addEventListener('keydown', key, true)
    return () => {
      document.removeEventListener('pointerdown', down)
      document.removeEventListener('keydown', key, true)
    }
  }, [open])
  return (
    <div ref={box} style={{ position: 'relative', display: 'inline-flex' }}>
      <button ref={btn} type="button" className={className} aria-expanded={open} onClick={() => setOpen((o) => !o)}>{label}</button>
      {open && (
        <div className="pop" role="dialog" style={{ [align]: 0, ...(up ? { bottom: 'calc(100% + 8px)' } : { top: 'calc(100% + 8px)' }) }}>
          {children(() => setOpen(false))}
        </div>
      )}
    </div>
  )
}
