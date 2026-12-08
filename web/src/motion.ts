/** 动效的小工具：只在挂载或状态变化时发生一次；减少动态效果时直接给终值 */
import { useEffect, useRef, useState } from 'react'

export const reduceMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches

/**
 * 首次挂载时数字像仪表指针一样从 0 滚到目标值（三次缓出），之后直接跟随目标值。
 * 只滚一次：实时数据每秒都在变，每次都滚会晃眼
 */
export function useRollIn(target: number, ms = 900): number {
  const [p, setP] = useState(() => (reduceMotion() ? 1 : 0))
  const done = useRef(p >= 1)
  useEffect(() => {
    if (done.current) return
    let raf = 0
    const t0 = performance.now()
    const tick = (now: number) => {
      const x = Math.min(1, (now - t0) / ms)
      setP(x)
      if (x < 1) raf = requestAnimationFrame(tick)
      else done.current = true
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [ms])
  return p >= 1 ? target : target * (1 - (1 - p) ** 3)
}
