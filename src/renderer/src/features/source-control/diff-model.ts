/**
 * Unified Diff 文本解析与并排配对模型：运行在 renderer。
 * 将 Git 统一补丁文本拆解为带双侧行号与权限元信息的行序列，并为连续替换块计算字符级差异区间；
 * 本模块为纯数据转换，不持有外部资源。
 */

/** 解析后的单条差异行，包含代码行、分块定位或文件元信息。 */
export type DiffRow = {
  kind: 'hunk' | 'context' | 'addition' | 'deletion' | 'meta'
  text: string
  oldLine: number | null
  newLine: number | null
  noNewline?: boolean
  changed?: readonly [number, number]
}

/** 并排 Diff 视图中的单行配对结果，元信息或定位行通过 info 字段单独承载。 */
export type DiffPair = {
  left: DiffRow | null
  right: DiffRow | null
  info?: DiffRow
}

interface HunkCursor {
  oldLine: number
  newLine: number
  oldRemaining: number
  newRemaining: number
  previousMode: string
}

const HUNK_HEADER_PATTERN = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u

function createInfoRow(kind: 'hunk' | 'meta', text: string): DiffRow {
  return { kind, text, oldLine: null, newLine: null }
}

function formatModeChange(previousMode: string, nextMode: string): string {
  if (previousMode === '100644' && nextMode === '100755') return '新增可执行权限'
  if (previousMode === '100755' && nextMode === '100644') return '移除可执行权限'
  return `文件权限：${previousMode} → ${nextMode}`
}

function consumeHunkContentLine(line: string, cursor: HunkCursor): DiffRow | null {
  // 分块剩余行未消耗完时，首字符必定是补丁标记；紧随其后的 ++/-- 仍属于源代码正文。
  if (cursor.oldRemaining > 0 && line.startsWith('-')) {
    cursor.oldRemaining -= 1
    const oldLine = cursor.oldLine
    cursor.oldLine += 1
    return { kind: 'deletion', text: line.slice(1), oldLine, newLine: null }
  }
  if (cursor.newRemaining > 0 && line.startsWith('+')) {
    cursor.newRemaining -= 1
    const newLine = cursor.newLine
    cursor.newLine += 1
    return { kind: 'addition', text: line.slice(1), oldLine: null, newLine }
  }
  if (cursor.oldRemaining > 0 && cursor.newRemaining > 0 && line.startsWith(' ')) {
    cursor.oldRemaining -= 1
    cursor.newRemaining -= 1
    const oldLine = cursor.oldLine
    const newLine = cursor.newLine
    cursor.oldLine += 1
    cursor.newLine += 1
    return { kind: 'context', text: line.slice(1), oldLine, newLine }
  }
  return null
}

function consumeHeaderLine(line: string, cursor: HunkCursor): DiffRow | null {
  if (line.startsWith('diff --git ')) {
    cursor.oldRemaining = 0
    cursor.newRemaining = 0
    cursor.previousMode = ''
    return null
  }
  if (line.startsWith('old mode ')) {
    cursor.previousMode = line.slice('old mode '.length)
    return null
  }
  if (line.startsWith('new mode ')) {
    const nextMode = line.slice('new mode '.length)
    return createInfoRow('meta', formatModeChange(cursor.previousMode, nextMode))
  }
  if (line.startsWith('new file mode ')) return createInfoRow('meta', '新文件')
  if (line.startsWith('deleted file mode ')) return createInfoRow('meta', '文件已删除')
  if (line.startsWith('rename from ')) {
    return createInfoRow('meta', `原路径：${line.slice('rename from '.length)}`)
  }
  if (line.startsWith('rename to ')) {
    return createInfoRow('meta', `新路径：${line.slice('rename to '.length)}`)
  }
  return null
}

/** 将 Git unified diff 文本解析为结构化差异行，过滤补丁头并保留权限与重命名说明。 */
export function parseUnifiedDiff(patch: string): DiffRow[] {
  const cursor: HunkCursor = {
    oldLine: 0,
    newLine: 0,
    oldRemaining: 0,
    newRemaining: 0,
    previousMode: '',
  }
  const rows: DiffRow[] = []
  for (const line of patch.split('\n')) {
    const headerMatch = HUNK_HEADER_PATTERN.exec(line)
    if (headerMatch !== null) {
      cursor.oldLine = Number(headerMatch[1])
      cursor.oldRemaining = Number(headerMatch[2] ?? 1)
      cursor.newLine = Number(headerMatch[3])
      cursor.newRemaining = Number(headerMatch[4] ?? 1)
      rows.push(
        createInfoRow(
          'hunk',
          `旧版第 ${String(cursor.oldLine)} 行 · 新版第 ${String(cursor.newLine)} 行`,
        ),
      )
      continue
    }
    if (line.startsWith('\\ No newline')) {
      const lastRow = rows.at(-1)
      if (lastRow !== undefined) lastRow.noNewline = true
      continue
    }
    const contentRow = consumeHunkContentLine(line, cursor)
    if (contentRow !== null) {
      rows.push(contentRow)
      continue
    }
    const metadataRow = consumeHeaderLine(line, cursor)
    if (metadataRow !== null) rows.push(metadataRow)
  }
  return rows
}

function computeChangedSpans(
  oldText: string,
  newText: string,
): { oldSpan: readonly [number, number]; newSpan: readonly [number, number] } {
  let prefix = 0
  let oldSuffix = oldText.length
  let newSuffix = newText.length
  while (prefix < oldSuffix && prefix < newSuffix && oldText[prefix] === newText[prefix]) {
    prefix += 1
  }
  while (
    oldSuffix > prefix &&
    newSuffix > prefix &&
    oldText[oldSuffix - 1] === newText[newSuffix - 1]
  ) {
    oldSuffix -= 1
    newSuffix -= 1
  }
  return {
    oldSpan: [prefix, oldSuffix],
    newSpan: [prefix, newSuffix],
  }
}

function appendPairedCluster(
  removed: readonly DiffRow[],
  added: readonly DiffRow[],
  output: DiffPair[],
): void {
  const pairCount = Math.max(removed.length, added.length)
  for (let offset = 0; offset < pairCount; offset += 1) {
    const left = removed[offset] === undefined ? null : { ...removed[offset]! }
    const right = added[offset] === undefined ? null : { ...added[offset]! }
    if (left !== null && right !== null) {
      const { oldSpan, newSpan } = computeChangedSpans(left.text, right.text)
      left.changed = oldSpan
      right.changed = newSpan
    }
    output.push({ left, right })
  }
}

/** 将线性差异行配对为并排行结构，并在对应删除/新增行之间标记字符级变化范围。 */
export function pairDiffRows(rows: readonly DiffRow[]): DiffPair[] {
  const pairs: DiffPair[] = []
  let index = 0
  while (index < rows.length) {
    const current = rows[index]!
    if (current.kind === 'context') {
      pairs.push({ left: current, right: current })
      index += 1
      continue
    }
    if (current.kind !== 'deletion' && current.kind !== 'addition') {
      pairs.push({ left: null, right: null, info: current })
      index += 1
      continue
    }
    const removed: DiffRow[] = []
    const added: DiffRow[] = []
    while (index < rows.length) {
      const item = rows[index]!
      if (item.kind === 'deletion') removed.push(item)
      else if (item.kind === 'addition') added.push(item)
      else break
      index += 1
    }
    appendPairedCluster(removed, added, pairs)
  }
  return pairs
}
