/** ECharts 封装：按当前主题取 CSS 变量配色；组颜色与舞台、论文图一致 */
import type * as EC from 'echarts'
import { BarChart, CustomChart, HeatmapChart, LineChart, ScatterChart } from 'echarts/charts'
import {
  DataZoomComponent, GridComponent, LegendComponent, MarkLineComponent, TitleComponent, TooltipComponent, VisualMapComponent,
} from 'echarts/components'
import * as echarts from 'echarts/core'
import { CanvasRenderer } from 'echarts/renderers'
import { useEffect, useRef } from 'react'

// 按需注册：只打包用到的图表与组件（全量 ECharts 约 1.1MB）
echarts.use([BarChart, LineChart, CustomChart, ScatterChart, HeatmapChart, GridComponent, TooltipComponent, LegendComponent,
  TitleComponent, DataZoomComponent, VisualMapComponent, MarkLineComponent, CanvasRenderer])

import { GROUP_ORDER } from './theme'

export function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim()
}

export function groupCss(gid: string): string {
  return cssVar(`--g-${GROUP_ORDER.includes(gid) ? gid : 'nlp'}`)
}

/** 本项目算法（HCFS 系列）用蓝色，基线用灰阶；灰阶按策略名固定，筛选增减时颜色不跟着变 */
const BASE_POLICIES = ['stride', 'drf', 'fairshare', 'mlfq', 'fcfs_easy', 'sjf', 'edf', 'fcfs', 'prio_aging', 'prio_aging_preempt']
export function policyColor(p: string): string {
  if (p.startsWith('hcfs')) return cssVar('--g-nlp')
  const i = Math.max(0, BASE_POLICIES.indexOf(p))
  const steps = [0.62, 0.42, 0.78, 0.3, 0.52, 0.7, 0.36, 0.58, 0.46, 0.66]
  return mix(cssVar('--bg'), cssVar('--ink'), steps[i % steps.length])
}
export const isOurs = (p: string) => p.startsWith('hcfs')

/** 两个 #rrggbb 颜色线性插值 */
export function mix(a: string, b: string, t: number): string {
  const pa = parseInt(a.slice(1), 16)
  const pb = parseInt(b.slice(1), 16)
  const ch = (s: number) => Math.round(((pa >> s) & 255) * (1 - t) + ((pb >> s) & 255) * t)
  return '#' + ((ch(16) << 16) | (ch(8) << 8) | ch(0)).toString(16).padStart(6, '0')
}

/** 单色相顺序色阶：0 贴近底色，1 为满色；暗色与亮色各自从本主题的底色出发 */
export function seqRamp(color = cssVar('--ink'), from = 0.12): (t: number) => string {
  const bg = cssVar('--bg')
  return (t: number) => mix(bg, color, from + (1 - from) * Math.max(0, Math.min(1, t)))
}

/** 所有图共享的外观：一条 y 轴、虚线淡网格、十字准线、文字用墨色而不用系列色 */
export function baseOption(): EC.EChartsOption {
  const ink = cssVar('--ink')
  const ink2 = cssVar('--ink-2')
  const rail = cssVar('--rail')
  const rail2 = cssVar('--rail-2')
  const num = cssVar('--num')
  return {
    textStyle: { fontFamily: cssVar('--font'), color: ink2, fontSize: 12 },
    grid: { left: 48, right: 20, top: 36, bottom: 28, containLabel: false },
    tooltip: {
      trigger: 'axis', backgroundColor: cssVar('--panel'), borderColor: rail, borderWidth: 1, padding: [8, 11],
      textStyle: { color: ink, fontSize: 13 }, extraCssText: 'border-radius:6px;box-shadow:' + cssVar('--shadow'),
      axisPointer: { type: 'line', lineStyle: { color: ink2, type: 'dashed', width: 1 } },
    },
    legend: { textStyle: { color: ink2, fontSize: 12 }, top: 0, left: 0, icon: 'roundRect', itemWidth: 10, itemHeight: 10, itemGap: 16 },
    xAxis: { axisLine: { lineStyle: { color: rail } }, axisTick: { show: false }, axisLabel: { color: ink2, fontFamily: num, fontSize: 13 }, splitLine: { show: false } },
    yAxis: {
      axisLine: { show: false }, axisTick: { show: false }, axisLabel: { color: ink2, fontFamily: num, fontSize: 13 },
      splitLine: { lineStyle: { color: rail2, type: 'dashed' } }, nameTextStyle: { color: ink2, fontSize: 12, align: 'left' },
    },
  } as EC.EChartsOption
}

export function Chart({ option, className = 'chart', onClick, style }: { option: EC.EChartsOption; className?: string; onClick?: (p: unknown) => void; style?: React.CSSProperties }) {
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
  return <div ref={el} className={className} style={style} />
}

/** 导出当前图为 PNG（论文用） */
export function exportChart(container: HTMLElement | null, name: string): void {
  const div = container?.querySelector('.chart') as HTMLDivElement | null
  if (!div) return
  const c = echarts.getInstanceByDom(div)
  if (!c) return
  const url = c.getDataURL({ type: 'png', pixelRatio: 2, backgroundColor: cssVar('--bg') })
  const a = document.createElement('a')
  a.href = url
  a.download = `${name}.png`
  a.click()
}
