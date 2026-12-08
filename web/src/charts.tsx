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

import { reduceMotion } from './motion'
import { GROUP_ORDER, clock } from './theme'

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
    // 右侧注记与绘图区之间留出一个点的宽度：落在轴端（如 100%）的点不会压住注记文字
    grid: { left: 118, right: notes ? 150 : 24, top: 34, bottom: 34 },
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
        axisLabel: { color: ink2, fontSize: 12, margin: 20 },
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

/** 仿真时间轴的刻度间隔只取整点档位，避免出现 "13:53" 这种不整的刻度 */
const TIME_STEPS = [600, 1800, 3600, 2 * 3600, 3 * 3600, 6 * 3600, 12 * 3600, 86400, 2 * 86400]
export function timeStep(span: number, ticks = 6): number {
  return TIME_STEPS.find((s) => span / s <= ticks) ?? TIME_STEPS[TIME_STEPS.length - 1]
}

/** 刻度文字：午夜写 "第 N 天"，其余写 HH:MM */
export function timeLabel(v: number): string {
  const c = clock(v)
  return c.hhmm === '00:00' ? `第 ${c.day} 天` : c.hhmm
}

/** [min, max] 内落在整点档位上的刻度值 */
export function timeTicks(min: number, max: number, ticks = 6): number[] {
  const step = timeStep(max - min, ticks)
  const out: number[] = []
  for (let v = Math.ceil(min / step) * step; v <= max; v += step) out.push(v)
  return out
}

/**
 * 全站统一的仿真时间 x 轴。刻度用 customValues 自己给：value 轴指定 interval 时刻度从可视区起点数起，
 * 滚动窗口或缩放后就会落在 "01:31" 这种时刻上
 */
export function timeAxis(min: number, max: number, ticks = 6): Record<string, unknown> {
  const values = timeTicks(min, max, ticks)
  return {
    type: 'value', min, max,
    axisLabel: { color: cssVar('--ink-2'), fontFamily: cssVar('--num'), fontSize: 13, hideOverlap: true, formatter: timeLabel, customValues: values },
    axisTick: { show: false, customValues: values },
  }
}

/** 按固定时间桶取均值，给占卡堆叠图去锯齿；所有组用同一套桶，堆叠顶端仍然对齐 */
export function bucketMean<T extends { t: number }>(pts: T[], width: number, val: (p: T) => number): [number, number][] {
  const out: [number, number][] = []
  let b = NaN
  let sum = 0
  let n = 0
  for (const p of pts) {
    const k = Math.floor(p.t / width) * width
    if (k !== b) {
      if (n) out.push([b, sum / n])
      b = k
      sum = 0
      n = 0
    }
    sum += val(p)
    n++
  }
  if (n) out.push([b, sum / n])
  return out
}

/** 两个 #rrggbb 颜色线性插值 */
export function mix(a: string, b: string, t: number): string {
  const pa = parseInt(a.slice(1), 16)
  const pb = parseInt(b.slice(1), 16)
  const ch = (s: number) => Math.round(((pa >> s) & 255) * (1 - t) + ((pb >> s) & 255) * t)
  return '#' + ((ch(16) << 16) | (ch(8) << 8) | ch(0)).toString(16).padStart(6, '0')
}

/** 压在某个底色上的文字该用白字还是深墨色：按 WCAG 对比度取更高的一边 */
export function inkOn(bg: string): string {
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
  const n = parseInt(bg.slice(1), 16)
  const L = 0.2126 * lin(((n >> 16) & 255) / 255) + 0.7152 * lin(((n >> 8) & 255) / 255) + 0.0722 * lin((n & 255) / 255)
  const dark = 0.018 // #1c1e21 的相对亮度
  return (1.05) / (L + 0.05) >= (L + 0.05) / (dark + 0.05) ? '#ffffff' : '#1c1e21'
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

/**
 * timeZoom：x 轴是仿真时间且可缩放时传入全程 [min, max]，缩放后按可视区重算整点刻度
 */
export function Chart({ option, className = 'chart', onClick, style, timeZoom }: { option: EC.EChartsOption; className?: string; onClick?: (p: unknown) => void; style?: React.CSSProperties; timeZoom?: [number, number] }) {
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
  // 只有第一次画的时候带入场动画（折线左到右画出、点和柱从轴上长出），之后的更新一律不动画，
  // 否则实时数据每次刷新都会晃；图表自己写了 animation: false 的（如实时小图）保持不动画
  const drawn = useRef(false)
  useEffect(() => {
    const first = !drawn.current && !reduceMotion()
    drawn.current = true
    inst.current?.setOption(
      first ? { animationDuration: 900, animationEasing: 'cubicOut', animationDelay: (i: number) => Math.min(i * 6, 300), ...option } : { ...option, animation: false },
      { notMerge: true, lazyUpdate: true },
    )
  }, [option])
  const [z0, z1] = timeZoom ?? [0, 0]
  useEffect(() => {
    const c = inst.current
    if (!c || z1 <= z0) return
    const onZoom = () => {
      const dz = (c.getOption().dataZoom as { start?: number; end?: number }[] | undefined)?.[0]
      const lo = z0 + ((dz?.start ?? 0) / 100) * (z1 - z0)
      const hi = z0 + ((dz?.end ?? 100) / 100) * (z1 - z0)
      const values = timeTicks(lo, hi, 8)
      c.setOption({ xAxis: { axisLabel: { customValues: values }, axisTick: { customValues: values } } })
    }
    c.on('datazoom', onZoom)
    return () => {
      // 卸载时实例可能已在上面的 effect 里销毁
      if (!c.isDisposed()) c.off('datazoom', onZoom)
    }
  }, [z0, z1])
  useEffect(() => {
    const c = inst.current
    if (!c || !onClick) return
    c.on('click', onClick)
    return () => {
      if (!c.isDisposed()) c.off('click', onClick)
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
