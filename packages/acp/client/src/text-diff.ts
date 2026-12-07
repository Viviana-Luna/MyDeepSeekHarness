/**
 * 轻量行级 Unified Diff 生成器：在截断原文前基于完整前后文本计算带行号与上下文的补丁，
 * 避免大文件后半段改动被前端或截断逻辑吞没。纯函数模块，无副作用与外部依赖。
 */

/** 生成标准 Unified Diff 补丁的参数选项。 */
export interface BuildUnifiedDiffOptions {
  readonly oldText: string | null
  readonly newText: string
  readonly contextLines?: number
  readonly maxPatchLines?: number
  readonly maxPatchChars?: number
}

/** 补丁计算结果，包含带上下文的补丁文本、完整增删行数统计与截断标记。 */
export interface BuiltUnifiedDiff {
  readonly patch: string
  readonly additions: number
  readonly deletions: number
  readonly truncated: boolean
}

interface DiffOp {
  readonly kind: 'equal' | 'delete' | 'insert'
  readonly text: string
  readonly oldLine: number | null
  readonly newLine: number | null
}

const DEFAULT_CONTEXT_LINES = 3
const DEFAULT_MAX_PATCH_LINES = 240
const DEFAULT_MAX_PATCH_CHARS = 16_000
const MAX_MYERS_EDIT_DISTANCE = 400

function splitLines(text: string): string[] {
  if (text.length === 0) return []
  const normalized = text.replaceAll('\r\n', '\n')
  const lines = normalized.split('\n')
  if (lines.length > 1 && lines.at(-1) === '') lines.pop()
  return lines
}

function backtrackMyers(
  trace: readonly Int32Array[],
  offset: number,
  oldLines: readonly string[],
  newLines: readonly string[],
): DiffOp[] {
  const ops: DiffOp[] = []
  let x = oldLines.length
  let y = newLines.length
  for (let d = trace.length - 1; d >= 0; d -= 1) {
    const v = trace[d]!
    const k = x - y
    const prevK = k === -d || (k !== d && v[k - 1 + offset]! < v[k + 1 + offset]!) ? k + 1 : k - 1
    const prevX = v[prevK + offset]!
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      x -= 1
      y -= 1
      ops.push({ kind: 'equal', text: oldLines[x]!, oldLine: x + 1, newLine: y + 1 })
    }
    if (d === 0) break
    if (x === prevX) {
      y -= 1
      ops.push({ kind: 'insert', text: newLines[y]!, oldLine: null, newLine: y + 1 })
    } else {
      x -= 1
      ops.push({ kind: 'delete', text: oldLines[x]!, oldLine: x + 1, newLine: null })
    }
  }
  ops.reverse()
  return ops
}

function computeCoreDiffOps(oldLines: readonly string[], newLines: readonly string[]): DiffOp[] {
  const n = oldLines.length
  const m = newLines.length
  const maxD = Math.min(n + m, MAX_MYERS_EDIT_DISTANCE)
  const offset = maxD + 1
  const v = new Int32Array(offset * 2 + 1)
  const trace: Int32Array[] = []
  for (let d = 0; d <= maxD; d += 1) {
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      const goDown = k === -d || (k !== d && v[k - 1 + offset]! < v[k + 1 + offset]!)
      let x = goDown ? v[k + 1 + offset]! : v[k - 1 + offset]! + 1
      let y = x - k
      while (x < n && y < m && oldLines[x] === newLines[y]) {
        x += 1
        y += 1
      }
      v[k + offset] = x
      if (x >= n && y >= m) return backtrackMyers(trace, offset, oldLines, newLines)
    }
  }
  // 变更幅度超出 Myers 预算时退化为整块替换，确保大文件重构不阻塞事件循环。
  return [
    ...oldLines.map((text, index): DiffOp => ({
      kind: 'delete',
      text,
      oldLine: index + 1,
      newLine: null,
    })),
    ...newLines.map((text, index): DiffOp => ({
      kind: 'insert',
      text,
      oldLine: null,
      newLine: index + 1,
    })),
  ]
}

function computeFullOps(oldLines: readonly string[], newLines: readonly string[]): DiffOp[] {
  let prefix = 0
  const maxPrefix = Math.min(oldLines.length, newLines.length)
  while (prefix < maxPrefix && oldLines[prefix] === newLines[prefix]) prefix += 1
  let suffix = 0
  const maxSuffix = Math.min(oldLines.length - prefix, newLines.length - prefix)
  while (
    suffix < maxSuffix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1
  }
  const coreOld = oldLines.slice(prefix, oldLines.length - suffix)
  const coreNew = newLines.slice(prefix, newLines.length - suffix)
  if (coreOld.length === 0 && coreNew.length === 0) return []
  const coreOps = computeCoreDiffOps(coreOld, coreNew).map(op => ({
    kind: op.kind,
    text: op.text,
    oldLine: op.oldLine === null ? null : op.oldLine + prefix,
    newLine: op.newLine === null ? null : op.newLine + prefix,
  }))
  const headOps: DiffOp[] = oldLines
    .slice(0, prefix)
    .map((text, index) => ({ kind: 'equal', text, oldLine: index + 1, newLine: index + 1 }))
  const tailStartOld = oldLines.length - suffix
  const tailStartNew = newLines.length - suffix
  const tailOps: DiffOp[] = oldLines.slice(tailStartOld).map((text, index) => ({
    kind: 'equal',
    text,
    oldLine: tailStartOld + index + 1,
    newLine: tailStartNew + index + 1,
  }))
  return [...headOps, ...coreOps, ...tailOps]
}

function collectHunkRanges(ops: readonly DiffOp[], contextLines: number): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  for (let index = 0; index < ops.length; index += 1) {
    if (ops[index]!.kind === 'equal') continue
    const start = Math.max(0, index - contextLines)
    const end = Math.min(ops.length, index + contextLines + 1)
    const previous = ranges.at(-1)
    if (previous && start <= previous[1]) {
      previous[1] = Math.max(previous[1], end)
    } else {
      ranges.push([start, end])
    }
  }
  return ranges
}

function formatHunkHeader(slice: readonly DiffOp[]): string {
  const firstOld = slice.find(op => op.oldLine !== null)?.oldLine ?? 1
  const firstNew = slice.find(op => op.newLine !== null)?.newLine ?? 1
  const oldCount = slice.filter(op => op.kind !== 'insert').length
  const newCount = slice.filter(op => op.kind !== 'delete').length
  const oldStart = oldCount === 0 ? Math.max(0, firstOld - 1) : firstOld
  const newStart = newCount === 0 ? Math.max(0, firstNew - 1) : firstNew
  return `@@ -${String(oldStart)},${String(oldCount)} +${String(newStart)},${String(newCount)} @@`
}

function opPrefix(kind: DiffOp['kind']): '+' | '-' | ' ' {
  if (kind === 'insert') return '+'
  if (kind === 'delete') return '-'
  return ' '
}

/**
 * 基于完整新旧文本构造标准 Unified Diff 补丁与精准增删行计数。
 * 输出按行数与字符数双重封顶，超限时保留完整统计并标记 `truncated: true`。
 */
export function buildUnifiedDiff(options: BuildUnifiedDiffOptions): BuiltUnifiedDiff {
  const contextLines = options.contextLines ?? DEFAULT_CONTEXT_LINES
  const maxPatchLines = options.maxPatchLines ?? DEFAULT_MAX_PATCH_LINES
  const maxPatchChars = options.maxPatchChars ?? DEFAULT_MAX_PATCH_CHARS
  const oldLines = options.oldText === null ? [] : splitLines(options.oldText)
  const newLines = splitLines(options.newText)
  const ops = computeFullOps(oldLines, newLines)
  let additions = 0
  let deletions = 0
  for (const op of ops) {
    if (op.kind === 'insert') additions += 1
    else if (op.kind === 'delete') deletions += 1
  }
  if (ops.length === 0) return { patch: '', additions: 0, deletions: 0, truncated: false }
  const ranges = collectHunkRanges(ops, contextLines)
  const outputLines: string[] = []
  let charCount = 0
  let truncated = false
  for (const [start, end] of ranges) {
    const slice = ops.slice(start, end)
    const header = formatHunkHeader(slice)
    if (outputLines.length >= maxPatchLines || charCount + header.length > maxPatchChars) {
      truncated = true
      break
    }
    outputLines.push(header)
    charCount += header.length + 1
    for (const op of slice) {
      const line = `${opPrefix(op.kind)}${op.text}`
      if (outputLines.length >= maxPatchLines || charCount + line.length > maxPatchChars) {
        truncated = true
        break
      }
      outputLines.push(line)
      charCount += line.length + 1
    }
    if (truncated) break
  }
  return { patch: outputLines.join('\n'), additions, deletions, truncated }
}
