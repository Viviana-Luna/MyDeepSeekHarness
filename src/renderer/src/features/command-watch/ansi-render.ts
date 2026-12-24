/**
 * 终端 ANSI 转义序列与耗时格式化纯函数：运行在 renderer。
 * 安全解析标准 SGR 颜色/样式码及 `\r` 进度条覆盖行为，生成纯结构化文本片段，
 * 不拼接 HTML，避免任何 XSS 注入风险。
 */

/** 单个带有可选前景色/背景色与文本修饰的渲染片段。 */
export interface AnsiSegment {
  readonly text: string
  readonly fg?: string
  readonly bg?: string
  readonly bold?: boolean
  readonly dim?: boolean
  readonly italic?: boolean
  readonly underline?: boolean
}

/** 解析后的一行终端输出。 */
export interface AnsiLine {
  readonly segments: readonly AnsiSegment[]
}

interface SgrState {
  fg?: string
  bg?: string
  bold?: boolean
  dim?: boolean
  italic?: boolean
  underline?: boolean
}

const ESC = String.fromCharCode(0x1b)
const BEL = String.fromCharCode(0x07)
const ANSI_SGR_PATTERN = new RegExp(`${ESC}\\[([0-9;]*)m`, 'gu')
const ANSI_CONTROL_PATTERN = new RegExp(
  `${ESC}(?:\\[[0-?]*[ -/]*[@-~]|\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|[@-Z\\\\-_])`,
  'gu',
)

const STANDARD_COLORS: readonly string[] = [
  'var(--ansi-black, #1c1d21)',
  'var(--negative, #ff5d68)',
  'var(--positive, #37c66a)',
  'var(--warning, #e5a64f)',
  'var(--editor-accent, #7ea2ff)',
  'var(--editor-keyword, #d18bb7)',
  'var(--editor-type, #78b7d5)',
  'var(--editor-text, #d7dae0)',
]

const BRIGHT_COLORS: readonly string[] = [
  'var(--faint, #858995)',
  '#ff7a83',
  '#65d889',
  '#f0bd70',
  '#9ab7ff',
  '#e4a5cc',
  '#9bd5ed',
  'var(--text, #f3f4f7)',
]

function scaleCubeChannel(value: number): number {
  return value === 0 ? 0 : 55 + value * 40
}

function colorFrom256(code: number): string | undefined {
  if (!Number.isInteger(code) || code < 0 || code > 255) return undefined
  if (code < 8) return STANDARD_COLORS[code]
  if (code < 16) return BRIGHT_COLORS[code - 8]
  if (code >= 232) {
    const shade = 8 + (code - 232) * 10
    return `rgb(${String(shade)} ${String(shade)} ${String(shade)})`
  }
  const offset = code - 16
  const r = Math.floor(offset / 36)
  const g = Math.floor((offset % 36) / 6)
  const b = offset % 6
  return `rgb(${String(scaleCubeChannel(r))} ${String(scaleCubeChannel(g))} ${String(scaleCubeChannel(b))})`
}

function applyExtendedColor(
  codes: readonly number[],
  index: number,
  state: SgrState,
  target: 'fg' | 'bg',
): number {
  const mode = codes[index + 1]
  if (mode === 5 && codes[index + 2] !== undefined) {
    const color = colorFrom256(codes[index + 2]!)
    if (color !== undefined) state[target] = color
    return index + 2
  }
  if (mode === 2 && codes[index + 4] !== undefined) {
    const r = Math.min(255, Math.max(0, codes[index + 2]!))
    const g = Math.min(255, Math.max(0, codes[index + 3]!))
    const b = Math.min(255, Math.max(0, codes[index + 4]!))
    state[target] = `rgb(${String(r)} ${String(g)} ${String(b)})`
    return index + 4
  }
  return index
}

function applySgrCodes(state: SgrState, rawParams: string): void {
  const codes =
    rawParams === '' ? [0] : rawParams.split(';').map(part => (part === '' ? 0 : Number(part)))
  for (let i = 0; i < codes.length; i += 1) {
    const code = codes[i]!
    if (code === 0) {
      delete state.fg
      delete state.bg
      delete state.bold
      delete state.dim
      delete state.italic
      delete state.underline
    } else if (code === 1) state.bold = true
    else if (code === 2) state.dim = true
    else if (code === 3) state.italic = true
    else if (code === 4) state.underline = true
    else if (code === 22) {
      delete state.bold
      delete state.dim
    } else if (code === 23) delete state.italic
    else if (code === 24) delete state.underline
    else if (code >= 30 && code <= 37) {
      const color = STANDARD_COLORS[code - 30]
      if (color !== undefined) state.fg = color
    } else if (code === 38) i = applyExtendedColor(codes, i, state, 'fg')
    else if (code === 39) delete state.fg
    else if (code >= 40 && code <= 47) {
      const color = STANDARD_COLORS[code - 40]
      if (color !== undefined) state.bg = color
    } else if (code === 48) i = applyExtendedColor(codes, i, state, 'bg')
    else if (code === 49) delete state.bg
    else if (code >= 90 && code <= 97) {
      const color = BRIGHT_COLORS[code - 90]
      if (color !== undefined) state.fg = color
    } else if (code >= 100 && code <= 107) {
      const color = BRIGHT_COLORS[code - 100]
      if (color !== undefined) state.bg = color
    }
  }
}

/** 模拟终端的 `\r` 回车覆盖行为，保留每行最终可见文本（兼容进度条与 spinner 输出）。 */
function normalizeCarriageReturns(raw: string): string {
  const normalized = raw.replaceAll('\r\n', '\n')
  return normalized
    .split('\n')
    .map(line => {
      if (!line.includes('\r')) return line
      const parts = line.split('\r')
      for (let i = parts.length - 1; i >= 0; i -= 1) {
        if (parts[i] !== '') return parts[i]!
      }
      return ''
    })
    .join('\n')
}

function parseAnsiSingleLine(line: string, state: SgrState): AnsiLine {
  const segments: AnsiSegment[] = []
  let lastIndex = 0
  ANSI_SGR_PATTERN.lastIndex = 0
  for (const match of line.matchAll(ANSI_SGR_PATTERN)) {
    const start = match.index ?? 0
    if (start > lastIndex) {
      const plain = line.slice(lastIndex, start).replace(ANSI_CONTROL_PATTERN, '')
      if (plain.length > 0) segments.push({ text: plain, ...state })
    }
    applySgrCodes(state, match[1] ?? '')
    lastIndex = start + match[0].length
  }
  if (lastIndex < line.length) {
    const tail = line.slice(lastIndex).replace(ANSI_CONTROL_PATTERN, '')
    if (tail.length > 0) segments.push({ text: tail, ...state })
  }
  return { segments }
}

/** 将含 ANSI 颜色码的终端输出解析为结构化彩色行数组。 */
export function parseAnsiOutput(raw: string): readonly AnsiLine[] {
  if (raw === '') return []
  const prepared = normalizeCarriageReturns(raw)
  const state: SgrState = {}
  return prepared.split('\n').map(line => parseAnsiSingleLine(line, state))
}

/** 去除 ANSI 转义控制码并规范化回车，供一键复制纯文本输出使用。 */
export function stripAnsiOutput(raw: string): string {
  return normalizeCarriageReturns(raw).replace(ANSI_CONTROL_PATTERN, '')
}

/** 格式化命令任务的耗时文本（如 `0.4s`、`12s`、`2m 15s`）。 */
export function formatJobElapsed(startedAt: number, finishedAt?: number, now = Date.now()): string {
  const elapsedMs = Math.max(0, (finishedAt ?? now) - startedAt)
  if (elapsedMs < 1_000) return `${String(elapsedMs)}ms`
  const totalSeconds = Math.floor(elapsedMs / 1_000)
  if (totalSeconds < 60) {
    return elapsedMs < 10_000 ? `${(elapsedMs / 1_000).toFixed(1)}s` : `${String(totalSeconds)}s`
  }
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes < 60) return `${String(minutes)}m ${String(seconds)}s`
  const hours = Math.floor(minutes / 60)
  return `${String(hours)}h ${String(minutes % 60)}m`
}
