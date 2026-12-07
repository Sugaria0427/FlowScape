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

/** 点图里每个策略的形状固定（不只靠颜色区分，灰阶在投影上也分得开） */
const BASE_SYMBOLS = ['rect', 'triangle', 'diamond', 'emptyCircle', 'emptyRect', 'emptyTriangle']
export function policySymbol(p: string): string {
  if (isOurs(p)) return 'circle'
  return BASE_SYMBOLS[Math.max(0, BASE_POLICIES.indexOf(p)) % BASE_SYMBOLS.length]
}

/** "HCFS-Elastic（分层 CFS + 弹性借还，本项目）" → "HCFS-Elastic" */
export const shortLabel = (label: string) => label.split('（')[0].trim()

export interface DotSeries {
  name: string
  policy: string
  values: number[]
}

/**
 * 点图 / 哑铃图：每行一个课题组，每个策略一个点，同一行最小值到最大值连一根细线。
 * 右侧可以给每行写一句注记（如"HCFS 比最好的基线高 3 个百分点"）。
 */
export function dotPlotOption(opts: {
  rows: { id: string; name: string }[]
  series: DotSeries[]
  x: { min?: number; max?: number; log?: boolean; fmt: (v: number) => string; name?: string }
  notes?: string[]
}): EC.EChartsOption {
  const base = baseOption()
  const ink = cssVar('--ink')
  const ink2 = cssVar('--ink-2')
  const rail = cssVar('--rail')
  const { rows, series, x, notes } = opts
  const rich = Object.fromEntries(rows.map((r) => [`g_${r.id}`, { width: 9, height: 9, borderRadius: 2, backgroundColor: groupCss(r.id) }]))
  const range = rows.map((_, i) => {
    const vs = series.map((s) => s.values[i]).filter((v) => isFinite(v))
    return [Math.min(...vs), Math.max(...vs), i]
  })
  return {
    ...base,
    grid: { left: 118, right: notes ? 118 : 24, top: 34, bottom: 34 },
    legend: { ...(base.legend as object), data: series.map((s) => ({ name: s.name, icon: policySymbol(s.policy) })) },
    tooltip: { ...(base.tooltip as object), trigger: 'axis', axisPointer: { type: 'shadow', shadowStyle: { color: rail, opacity: 0.25 } }, valueFormatter: (v: unknown) => (typeof v === 'number' ? x.fmt(v) : String(v)) },
    xAxis: {
      ...(base.xAxis as object), type: x.log ? 'log' : 'value', min: x.min, max: x.max, name: x.name, nameLocation: 'end', nameGap: 8,
      nameTextStyle: { color: ink2, fontSize: 11, align: 'right', verticalAlign: 'top', padding: [14, 0, 0, 0] },
      axisLine: { show: false }, splitLine: { show: true, lineStyle: { color: cssVar('--rail-2'), type: 'dashed' } },
      axisLabel: { ...((base.xAxis as { axisLabel: object }).axisLabel), formatter: (v: number) => x.fmt(v) },
    },
    yAxis: [
      {
        type: 'category', inverse: true, data: rows.map((r) => r.name), axisLine: { show: false }, axisTick: { show: false },
        axisLabel: { color: ink, fontSize: 13, formatter: (v: string, i: number) => `{g_${rows[i]?.id}|}  ${v}`, rich },
      },
      ...(notes ? [{
        type: 'category' as const, inverse: true, position: 'right' as const, data: notes, axisLine: { show: false }, axisTick: { show: false },
        axisLabel: { color: ink2, fontSize: 12 },
      }] : []),
    ],
    series: [
      {
        type: 'custom', silent: true, z: 1, data: range,
        renderItem: (_: unknown, api: { value: (i: number) => number; coord: (p: number[]) => number[] }) => {
          const a = api.coord([api.value(0), api.value(2)])
          const b = api.coord([api.value(1), api.value(2)])
          return { type: 'line', shape: { x1: a[0], y1: a[1], x2: b[0], y2: b[1] }, style: { stroke: rail, lineWidth: 3, lineCap: 'round' } }
        },
        tooltip: { show: false },
      },
      ...series.map((s) => ({
        name: s.name, type: 'scatter', z: isOurs(s.policy) ? 4 : 3,
        symbol: policySymbol(s.policy), symbolSize: isOurs(s.policy) ? 15 : 11,
        itemStyle: { color: policyColor(s.policy), borderColor: cssVar('--bg'), borderWidth: 2 },
        data: s.values.map((v, i) => [v, i]),
      })),
    ],
  } as EC.EChartsOption
}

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

/**
 * 热力格子：每格自带颜色的 custom series（ECharts 的 heatmap 必须配 visualMap，逐格配色会被覆盖）。
 * data 每项：{ value: [x, y, ...], itemStyle: { color }, label?: 文字, labelColor? }
 */
export function cellSeries(data: { value: (number | string)[]; itemStyle: { color: string }; label?: string; labelColor?: string }[], fontSize = 16): object {
  return {
    type: 'custom',
    data,
    encode: { x: 0, y: 1 },
    renderItem: (params: { dataIndex: number }, api: { value: (i: number) => number; coord: (p: number[]) => number[]; size: (p: number[]) => number[] }) => {
      const d = data[params.dataIndex]
      const c = api.coord([api.value(0), api.value(1)])
      const s = api.size([1, 1])
      const w = s[0] - 4
      const h = s[1] - 4
      return {
        type: 'group',
        children: [
          { type: 'rect', shape: { x: c[0] - w / 2, y: c[1] - h / 2, width: w, height: h, r: 4 }, style: { fill: d.itemStyle.color } },
          ...(d.label ? [{ type: 'text', style: { x: c[0], y: c[1], text: d.label, fill: d.labelColor ?? cssVar('--ink'), align: 'center', verticalAlign: 'middle', font: `600 ${fontSize}px ${cssVar('--num')}` } }] : []),
        ],
      }
    },
  }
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
