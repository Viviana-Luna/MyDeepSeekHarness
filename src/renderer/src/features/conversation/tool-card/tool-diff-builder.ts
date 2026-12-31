/**
 * 前端轻量行级 Unified Diff 构造器：供未携带后端预计算补丁的旧快照、
 * 原生 `edit`/`write` 工具以及仅携带 `Target`/`Replacement` 参数的调用合成标准补丁。
 * 运行在 renderer；纯函数无副作用。
 */

/** 前端补丁构造结果，可直接交给 `parseUnifiedDiff` 与 `ToolDiffView` 渲染。 */
export interface BuiltToolDiff {
  readonly patch: string
  readonly additions: number
  readonly deletions: number
  readonly truncated: boolean
}

interface LineOp {
  readonly kind: 'equal' | 'delete' | 'insert'
  readonly text: string
  readonly oldLine: number | null
  readonly newLine: number | null
}

const DEFAULT_CONTEXT = 3
const MAX_RENDER_LINES = 200
const MAX_MYERS_D = 300

function toLines(text: string): string[] {
  if (text.length === 0) return []
  const lines = text.replaceAll('\r\n', '\n').split('\n')
  if (lines.length > 1 && lines.at(-1) === '') lines.pop()
  return lines
}

function opSign(kind: LineOp['kind']): '+' | '-' | ' ' {
  if (kind === 'insert') return '+'
  if (kind === 'delete') return '-'
  return ' '
}

function backtrack(
  trace: readonly Int32Array[],
  offset: number,
  oldLines: readonly string[],
  newLines: readonly string[],
): LineOp[] {
  const ops: LineOp[] = []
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

function diffCore(oldLines: readonly string[], newLines: readonly string[]): LineOp[] {
  const n = oldLines.length
  const m = newLines.length
  if (n === 0) {
    return newLines.map((text, index): LineOp => ({
      kind: 'insert',
      text,
      oldLine: null,
      newLine: index + 1,
    }))
  }
  if (m === 0) {
    return oldLines.map((text, index): LineOp => ({
      kind: 'delete',
      text,
      oldLine: index + 1,
      newLine: null,
    }))
  }
  const maxD = Math.min(n + m, MAX_MYERS_D)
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
      if (x >= n && y >= m) return backtrack(trace, offset, oldLines, newLines)
    }
  }
  return [
    ...oldLines.map((text, index): LineOp => ({
      kind: 'delete',
      text,
      oldLine: index + 1,
      newLine: null,
    })),
    ...newLines.map((text, index): LineOp => ({
      kind: 'insert',
      text,
      oldLine: null,
      newLine: index + 1,
    })),
  ]
}

function computeOps(oldLines: readonly string[], newLines: readonly string[]): LineOp[] {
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
  const coreOps = diffCore(coreOld, coreNew).map(op => ({
    kind: op.kind,
    text: op.text,
    oldLine: op.oldLine === null ? null : op.oldLine + prefix,
    newLine: op.newLine === null ? null : op.newLine + prefix,
  }))
  const head = oldLines
    .slice(0, prefix)
    .map((text, index): LineOp => ({ kind: 'equal', text, oldLine: index + 1, newLine: index + 1 }))
  const tailStartOld = oldLines.length - suffix
  const tailStartNew = newLines.length - suffix
  const tail = oldLines.slice(tailStartOld).map((text, index): LineOp => ({
    kind: 'equal',
    text,
    oldLine: tailStartOld + index + 1,
    newLine: tailStartNew + index + 1,
  }))
  return [...head, ...coreOps, ...tail]
}

function buildHunks(ops: readonly LineOp[], contextLines: number): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  for (let index = 0; index < ops.length; index += 1) {
    if (ops[index]!.kind === 'equal') continue
    const start = Math.max(0, index - contextLines)
    const end = Math.min(ops.length, index + contextLines + 1)
    const previous = ranges.at(-1)
    if (previous && start <= previous[1]) previous[1] = Math.max(previous[1], end)
    else ranges.push([start, end])
  }
  return ranges
}

function hunkHeader(slice: readonly LineOp[]): string {
  const firstOld = slice.find(op => op.oldLine !== null)?.oldLine ?? 1
  const firstNew = slice.find(op => op.newLine !== null)?.newLine ?? 1
  const oldCount = slice.filter(op => op.kind !== 'insert').length
  const newCount = slice.filter(op => op.kind !== 'delete').length
  const oldStart = oldCount === 0 ? Math.max(0, firstOld - 1) : firstOld
  const newStart = newCount === 0 ? Math.max(0, firstNew - 1) : firstNew
  return `@@ -${String(oldStart)},${String(oldCount)} +${String(newStart)},${String(newCount)} @@`
}

/** 从新旧文本构造标准 Unified Diff 补丁与增删行统计，并按最大行数有界截断。 */
export function buildToolUnifiedDiff(
  oldText: string | null,
  newText: string,
  maxLines = MAX_RENDER_LINES,
): BuiltToolDiff {
  const oldLines = oldText === null ? [] : toLines(oldText)
  const newLines = toLines(newText)
  if (oldLines.length === 0) {
    if (newLines.length === 0) return { patch: '', additions: 0, deletions: 0, truncated: false }
    const visibleCount = Math.min(newLines.length, Math.max(1, maxLines - 1))
    const lines = [`@@ -0,0 +1,${String(visibleCount)} @@`]
    for (let index = 0; index < visibleCount; index += 1) {
      lines.push(`+${newLines[index]!}`)
    }
    return {
      patch: lines.join('\n'),
      additions: newLines.length,
      deletions: 0,
      truncated: newLines.length > visibleCount,
    }
  }
  const ops = computeOps(oldLines, newLines)
  let additions = 0
  let deletions = 0
  for (const op of ops) {
    if (op.kind === 'insert') additions += 1
    else if (op.kind === 'delete') deletions += 1
  }
  if (ops.length === 0) return { patch: '', additions: 0, deletions: 0, truncated: false }
  const out: string[] = []
  let truncated = false
  for (const [start, end] of buildHunks(ops, DEFAULT_CONTEXT)) {
    const slice = ops.slice(start, end)
    if (out.length >= maxLines) {
      truncated = true
      break
    }
    out.push(hunkHeader(slice))
    for (const op of slice) {
      if (out.length >= maxLines) {
        truncated = true
        break
      }
      out.push(`${opSign(op.kind)}${op.text}`)
    }
    if (truncated) break
  }
  return { patch: out.join('\n'), additions, deletions, truncated }
}

/** 统计现成 Unified Diff 文本的新增与删除行数。 */
export function countUnifiedDiffLines(patch: string): { additions: number; deletions: number } {
  let additions = 0
  let deletions = 0
  let inHunk = false
  for (const line of patch.split('\n')) {
    if (line.startsWith('@@ ')) {
      inHunk = true
      continue
    }
    if (!inHunk) continue
    if (line.startsWith('+') && !line.startsWith('+++')) additions += 1
    else if (line.startsWith('-') && !line.startsWith('---')) deletions += 1
  }
  return { additions, deletions }
}
