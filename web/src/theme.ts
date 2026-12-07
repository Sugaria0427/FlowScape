/**
 * 设计令牌：机柜前面板风格（与 index.css 的 CSS 变量逐项对应）。
 * 课题组颜色来自经 CVD 校验的分类色板（与论文出图同序：nlp, cv, sys, ug, conf, rl），深浅两套各自校验。
 * 指示灯分工：run 绿 = 运行，warning 琥珀 = 预留/警告，critical 红 = 抢占/故障，
 * uid 蓝 = 服务器 UID 定位灯，只用于选中、当前、领先；从不用于区分课题组。
 */
export type ThemeName = 'dark' | 'light'

export interface Palette {
  bg: number
  bg2: number
  panel: number
  panel2: number
  well: number
  rail: number
  rail2: number
  hi: number
  hiAlpha: number
  uid: number
  run: number
  ink: number
  ink2: number
  muted: number
  groups: number[]
  critical: number
  warning: number
  glass: number
  vfd: number
}

export const PALETTES: Record<ThemeName, Palette> = {
  dark: {
    bg: 0x232528,
    bg2: 0x1e2023,
    panel: 0x2c2f33,
    panel2: 0x33373c,
    well: 0x17191b,
    rail: 0x43474d,
    rail2: 0x34383d,
    hi: 0xffffff,
    hiAlpha: 0.07,
    uid: 0x4d9bff,
    run: 0x46d17a,
    ink: 0xe9e6df,
    ink2: 0xa19e97,
    muted: 0x6e6c68,
    groups: [0x3987e5, 0xd95926, 0x199e70, 0xc98500, 0xd55181, 0x008300],
    critical: 0xec4a3f,
    warning: 0xf2a93b,
    glass: 0x0e1211,
    vfd: 0x8ef0d0,
  },
  light: {
    bg: 0xd6d7d8,
    bg2: 0xcdcfd1,
    panel: 0xe6e7e8,
    panel2: 0xeff0f0,
    well: 0xc3c5c8,
    rail: 0xa3a7ac,
    rail2: 0xb9bcc0,
    hi: 0xffffff,
    hiAlpha: 0.7,
    uid: 0x1f6fe0,
    run: 0x1f9d4f,
    ink: 0x1c1e21,
    ink2: 0x4d5055,
    muted: 0x7d8085,
    groups: [0x2a78d6, 0xeb6834, 0x1baf7a, 0xeda100, 0xe87ba4, 0x008300],
    critical: 0xcc3226,
    warning: 0xb87400,
    glass: 0x0e1211,
    vfd: 0x8ef0d0,
  },
}

export const GROUP_ORDER = ['nlp', 'cv', 'sys', 'ug', 'conf', 'rl']

export const hex = (c: number) => '#' + c.toString(16).padStart(6, '0')

export function groupColor(p: Palette, gid: string): number {
  const i = GROUP_ORDER.indexOf(gid)
  return p.groups[i >= 0 ? i : 0]
}

export const TYPE_LABEL: Record<string, string> = {
  debug: '调试',
  inference: '推理',
  train: '训练',
  train_dist: '分布式训练',
  ddl: 'DDL 冲刺',
}

export const TYPE_SHAPE_HINT: Record<string, string> = {
  debug: '圆',
  inference: '菱形',
  train: '方块',
  train_dist: '六边形',
  ddl: '星形',
}

export const LINK_LABEL: Record<string, string> = {
  local: '单卡',
  nvlink: '同 NVLink 域',
  pcie: '同节点 PCIe',
  ib: '跨节点 IB',
  eth: '跨节点以太网',
  mixed: '混合',
}

export const MODE_LABEL: Record<string, string> = { exclusive: '独占', mig: 'MIG 切片', mps: 'MPS 合租' }

export const STATUS_LABEL: Record<string, string> = {
  pending: '排队中',
  starting: '启动中',
  running: '运行中',
  ckpt: '存 checkpoint',
  preempting: '被抢占，存盘中',
  done: '已完成',
  timeout: '超时被杀',
  failed: '失败',
}

/** 仿真秒 → "第 2 天 14:05" */
export function clock(t: number): { day: number; hhmm: string } {
  const day = Math.floor(t / 86400) + 1
  const s = Math.floor(t % 86400)
  const hh = String(Math.floor(s / 3600)).padStart(2, '0')
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0')
  return { day, hhmm: `${hh}:${mm}` }
}

export function dur(sec: number | null | undefined): string {
  if (sec == null || !isFinite(sec)) return '—'
  if (sec < 60) return `${Math.round(sec)} 秒`
  if (sec < 3600) return `${Math.round(sec / 60)} 分钟`
  const h = sec / 3600
  return h < 48 ? `${h.toFixed(1)} 小时` : `${(h / 24).toFixed(1)} 天`
}
