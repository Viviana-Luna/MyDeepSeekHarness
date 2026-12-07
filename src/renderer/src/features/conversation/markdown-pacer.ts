/**
 * 流式 Markdown 尾部语法防抖器：在流式输出进行中暂扣尾部尚未闭合的孤立标记字符，
 * 避免原始星号、反引号或半截链接定界符在界面闪烁跳动；流结束后原样放行全部文本。
 * 运行在 renderer；纯字符串函数，无状态与副作用。
 */

const TRAILING_UNCLOSED_TOKEN_RE = /(?:\*{1,3}|_{1,2}|~~|`{1,2}|\${1,2}|\\)$/u
const TRAILING_INCOMPLETE_LINK_RE = /\]\([^)\n]*$/u

function isInsideOpenFence(text: string): boolean {
  let fenceChar: '`' | '~' | null = null
  let fenceLen = 0
  for (const line of text.split('\n')) {
    const trimmed = line.trimStart()
    if (fenceChar === null) {
      const match = /^(`{3,}|~{3,})/u.exec(trimmed)
      if (match !== null) {
        const marker = match[1]!
        fenceChar = marker[0] as '`' | '~'
        fenceLen = marker.length
      }
      continue
    }
    const closeTrimmed = line.trim()
    if (
      closeTrimmed.length >= fenceLen &&
      [...closeTrimmed].every(character => character === fenceChar)
    ) {
      fenceChar = null
      fenceLen = 0
    }
  }
  return fenceChar !== null
}

function hasOddMarkerCount(line: string, marker: string): boolean {
  let count = 0
  let position = 0
  while (position < line.length) {
    const index = line.indexOf(marker, position)
    if (index === -1) break
    count += 1
    position = index + marker.length
  }
  return count % 2 === 1
}

/**
 * 稳定流式 Markdown 的末尾片段：仅在流式状态且未处于围栏代码块内时，
 * 暂扣末尾尚未成对的孤立标记符，绝不丢弃已经到达的可读正文。
 */
export function stabilizeStreamingMarkdown(text: string, streaming: boolean): string {
  if (!streaming || text.length === 0) return text
  if (isInsideOpenFence(text)) return text

  const lastNewline = text.lastIndexOf('\n')
  const tailLine = lastNewline === -1 ? text : text.slice(lastNewline + 1)

  if (TRAILING_INCOMPLETE_LINK_RE.test(tailLine)) {
    const openBracket = tailLine.lastIndexOf('[')
    if (openBracket !== -1) {
      const prefix = lastNewline === -1 ? '' : text.slice(0, lastNewline + 1)
      const label = tailLine.slice(openBracket + 1, tailLine.lastIndexOf(']('))
      return `${prefix}${tailLine.slice(0, openBracket)}${label}`
    }
  }

  const trailingMatch = TRAILING_UNCLOSED_TOKEN_RE.exec(tailLine)
  if (trailingMatch === null) return text
  const marker = trailingMatch[0]
  if (marker === '\\') return text.slice(0, -1)
  if (hasOddMarkerCount(tailLine, marker)) {
    return text.slice(0, -marker.length)
  }
  return text
}
