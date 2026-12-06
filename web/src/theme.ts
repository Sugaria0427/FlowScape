/**
 * 设计令牌：信号楼联锁控制台风格（与 index.css 的 CSS 变量逐项对应）。
 * 课题组颜色来自经 CVD 校验的分类色板（与论文出图同序：nlp, cv, sys, ug, conf, rl），深浅两套各自校验。
 * 红色只表示抢占/故障，琥珀色只表示预留/警告，从不用于区分课题组；
 * route（进路白光带）是唯一的强调色：选中、当前、领先。
 */
export type ThemeName = 'dark' | 'light'

export interface Palette {
  bg: number
  bg2: number
  panel: number
  panel2: number
  rail: number
  rail2: number
  route: number
  routeInk: number
  ink: number
  ink2: number
  muted: number
  groups: number[]
  critical: number
  warning: number
}

export const PALETTES: Record<ThemeName, Palette> = {
  dark: {
    bg: 0x18211f,
    bg2: 0x1c2624,
    panel: 0x202b28,
    panel2: 0x283532,
    rail: 0x3a4945,
    rail2: 0x2b3834,
    route: 0xe9f0ea,
    routeInk: 0x18211f,
    ink: 0xeef2ee,
    ink2: 0xa2b0aa,
    muted: 0x6d7c76,
    groups: [0x3987e5, 0xd95926, 0x199e70, 0xc98500, 0xd55181, 0x008300],
    critical: 0xe5484d,
    warning: 0xf5b53a,
  },
  light: {
    bg: 0xe6ebe6,
    bg2: 0xdde3dd,
    panel: 0xf6f8f5,
    panel2: 0xecf0eb,
    rail: 0xc2cbc6,
    rail2: 0xd3dad5,
    route: 0x1c2624,
    routeInk: 0xf6f8f5,
    ink: 0x141c1a,
    ink2: 0x4a5854,
    muted: 0x7c8984,
    groups: [0x2a78d6, 0xeb6834, 0x1baf7a, 0xeda100, 0xe87ba4, 0x008300],
    critical: 0xc8322f,
    warning: 0xb57a00,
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
