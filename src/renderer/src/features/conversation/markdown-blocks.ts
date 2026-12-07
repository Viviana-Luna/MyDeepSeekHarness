/**
 * Markdown 顶层块拆分器：将长回答与流式正文拆分为稳定的顶层块数组，使已完结前缀块保持引用与文本不变，
 * 让 `React.memo` 跳过历史块的 AST 重解析，流式输出每帧只解析最后一个活跃块。
 * 运行在 renderer；纯函数，无状态与副作用。
 */

const REFERENCE_DEFINITION_RE = /^\s{0,3}\[[^\]]+\]:\s*\S/mu
const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})/u
const LIST_ITEM_RE = /^\s{0,3}(?:[-*+]|\d+[.)])\s+/u
const BLOCKQUOTE_RE = /^\s{0,3}>/u
const INDENTED_CONTINUATION_RE = /^(?:\t| {2,})\S/u

interface FenceState {
  readonly char: '`' | '~'
  readonly length: number
}

function parseFenceOpen(line: string): FenceState | null {
  const match = FENCE_OPEN_RE.exec(line)
  if (match === null) return null
  const token = match[1]!
  const char = token[0] as '`' | '~'
  // CommonMark 约定：反引号围栏的 info string 中不能再包含反引号。
  if (char === '`' && line.slice(match[0].length).includes('`')) return null
  return { char, length: token.length }
}

function isFenceClose(line: string, fence: FenceState): boolean {
  const trimmed = line.trim()
  if (trimmed.length < fence.length) return false
  for (let index = 0; index < trimmed.length; index += 1) {
    if (trimmed[index] !== fence.char) return false
  }
  return true
}

function findNextNonBlankLine(lines: readonly string[], fromIndex: number): string | null {
  for (let index = fromIndex; index < lines.length; index += 1) {
    const candidate = lines[index]!
    if (candidate.trim().length > 0) return candidate
  }
  return null
}

function shouldKeepAdjacentBlock(
  blockKind: 'list' | 'blockquote' | 'other',
  nextLine: string,
): boolean {
  // 缩进续行属于前一个列表项或代码块，拆分会改变语义。
  if (INDENTED_CONTINUATION_RE.test(nextLine)) return true
  // 松散列表拆开会重置有序列表编号，保留在同一块内解析。
  if (blockKind === 'list' && LIST_ITEM_RE.test(nextLine)) return true
  if (blockKind === 'blockquote' && BLOCKQUOTE_RE.test(nextLine)) return true
  return false
}

function detectBlockKind(line: string): 'list' | 'blockquote' | 'other' {
  if (LIST_ITEM_RE.test(line)) return 'list'
  if (BLOCKQUOTE_RE.test(line)) return 'blockquote'
  return 'other'
}

/**
 * 将 Markdown 拆分为可独立渲染的顶层块。
 * 当文档包含引用式链接或脚注定义时自动回退为整段，确保跨段落引用完整无损。
 */
export function splitMarkdownBlocks(markdown: string): string[] {
  if (markdown.length === 0 || REFERENCE_DEFINITION_RE.test(markdown)) {
    return [markdown]
  }
  const lines = markdown.split('\n')
  const blocks: string[] = []
  let current: string[] = []
  let fence: FenceState | null = null
  let blockKind: 'list' | 'blockquote' | 'other' | null = null

  const flush = (): void => {
    if (current.length === 0) return
    blocks.push(current.join('\n'))
    current = []
    blockKind = null
  }

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!
    if (fence !== null) {
      current.push(line)
      if (isFenceClose(line, fence)) fence = null
      continue
    }

    const opened = parseFenceOpen(line)
    if (opened !== null) {
      fence = opened
      blockKind ??= 'other'
      current.push(line)
      continue
    }

    if (line.trim().length === 0) {
      const nextLine = findNextNonBlankLine(lines, index + 1)
      if (
        nextLine !== null &&
        current.length > 0 &&
        blockKind !== null &&
        !shouldKeepAdjacentBlock(blockKind, nextLine)
      ) {
        flush()
        continue
      }
      if (current.length > 0) current.push(line)
      continue
    }

    blockKind ??= detectBlockKind(line)
    current.push(line)
  }

  flush()
  return blocks.length > 0 ? blocks : [markdown]
}
