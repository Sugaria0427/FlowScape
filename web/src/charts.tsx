/** ECharts 封装：按当前主题取 CSS 变量配色；组颜色与舞台、论文图一致 */
import type * as EC from 'echarts'
import { BarChart, CustomChart, LineChart, ScatterChart } from 'echarts/charts'
import { DataZoomComponent, GridComponent, LegendComponent, TitleComponent, TooltipComponent } from 'echarts/components'
import * as echarts from 'echarts/core'
import { CanvasRenderer } from 'echarts/renderers'
import { useEffect, useRef } from 'react'

// 按需注册：只打包用到的图表与组件（全量 ECharts 约 1.1MB）
echarts.use([BarChart, LineChart, CustomChart, ScatterChart, GridComponent, TooltipComponent, LegendComponent,
  TitleComponent, DataZoomComponent, CanvasRenderer])

import { GROUP_ORDER } from './theme'

export function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim()
}

export function groupCss(gid: string): string {
  return cssVar(`--g-${GROUP_ORDER.includes(gid) ? gid : 'nlp'}`)
}

/** 所有图共享的外观：一条 y 轴、淡网格、文字用正文墨色而不用系列色 */
export function baseOption(): EC.EChartsOption {
  const ink2 = cssVar('--ink-2')
  const rail = cssVar('--rail')
  return {
    textStyle: { fontFamily: cssVar('--font'), color: ink2 },
    grid: { left: 48, right: 16, top: 28, bottom: 28, containLabel: false },
    tooltip: { trigger: 'axis', backgroundColor: cssVar('--panel'), borderColor: rail, textStyle: { color: cssVar('--ink') } },
    legend: { textStyle: { color: ink2 }, top: 0, itemWidth: 12, itemHeight: 8 },
    xAxis: { axisLine: { lineStyle: { color: rail } }, axisLabel: { color: ink2 }, splitLine: { show: false } },
    yAxis: { axisLine: { show: false }, axisLabel: { color: ink2 }, splitLine: { lineStyle: { color: rail, opacity: 0.5 } } },
  } as EC.EChartsOption
}

export function Chart({ option, className = 'chart', onClick }: { option: EC.EChartsOption; className?: string; onClick?: (p: unknown) => void }) {
  const el = useRef<HTMLDivElement>(null)
  const inst = useRef<echarts.EChartsType | null>(null)
  useEffect(() => {
    const c = echarts.init(el.current!, undefined, { renderer: 'canvas' })
    inst.current = c
    const ro = new ResizeObserver(() => c.resize())
    ro.observe(el.current!)
    return () => {
      ro.disconnect()
      c.dispose()
      inst.current = null
    }
  }, [])
  useEffect(() => {
    inst.current?.setOption(option, { notMerge: true, lazyUpdate: true })
  }, [option])
  useEffect(() => {
    const c = inst.current
    if (!c || !onClick) return
    c.on('click', onClick)
    return () => {
      c.off('click', onClick)
    }
  }, [onClick])
  return <div ref={el} className={className} />
}

/** 导出当前图为 PNG（论文用） */
export function exportChart(container: HTMLElement | null, name: string): void {
  const div = container?.querySelector('.chart') as HTMLDivElement | null
  if (!div) return
  const c = echarts.getInstanceByDom(div)
  if (!c) return
  const url = c.getDataURL({ type: 'png', pixelRatio: 2, backgroundColor: cssVar('--panel') })
  const a = document.createElement('a')
  a.href = url
  a.download = `${name}.png`
  a.click()
}
