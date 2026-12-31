/**
 * 对话折叠摘要与工具输入单行格式化：为思考预览和工具调用卡片生成可读摘要，
 * 同时避免将截断或畸形的原始 JSON 直接暴露在折叠行上。
 * 运行在 renderer；纯函数模块，不持有任何状态或副作用。
 */
import { isRecord } from '../../../../shared/validation.ts'

const STRUCTURED_PREFIX_PATTERN = /^[{[]/u
const HTTP_SCHEME_PATTERN = /^https?:\/\//iu
const SEARCH_TOOL_PATTERN = /grep|glob|search/iu

/** 清理单行 Markdown 语法标记，供思考过程预览与普通文本摘要使用。 */
export function stripMarkdownInline(text: string): string {
  return text
    .replace(/^\s*(?:#+\s*|[-*>]\s+)/u, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
    .replace(/\*\*|__|`|~~/gu, '')
    .trim()
}

function isLineBreak(char: string | undefined): boolean {
  return char === '\n' || char === '\r'
}

function scanNonEmptyLineFromEnd(text: string): string {
  let end = text.length
  while (end > 0) {
    while (end > 0 && isLineBreak(text[end - 1])) end -= 1
    if (end === 0) return ''
    let start = end
    while (start > 0 && !isLineBreak(text[start - 1])) start -= 1
    const trimmed = text.slice(start, end).trim()
    if (trimmed.length > 0) return trimmed
    end = start
  }
  return ''
}

function scanNonEmptyLineFromStart(text: string): string {
  const total = text.length
  let start = 0
  while (start < total) {
    while (start < total && isLineBreak(text[start])) start += 1
    if (start >= total) return ''
    let end = start
    while (end < total && !isLineBreak(text[end])) end += 1
    const trimmed = text.slice(start, end).trim()
    if (trimmed.length > 0) return trimmed
    start = end
  }
  return ''
}

/**
 * 提取单行思考预览文本：活跃思考时取末行非空内容，结束后取首行非空内容。
 * 按端扫描避免长思考流式追加时反复对整段文本执行正则切分与数组分配。
 */
export function extractThinkingPreview(text: string, active: boolean): string {
  if (text.length === 0) return ''
  const selectedLine = active ? scanNonEmptyLineFromEnd(text) : scanNonEmptyLineFromStart(text)
  return stripMarkdownInline(selectedLine)
}

function readCleanText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '') return null
  return trimmed.replace(/\\"/gu, '"')
}

function compactFirstLine(value: string): string {
  const firstLine = value.split(/\r?\n/u)[0] ?? ''
  return firstLine.replace(/\s+/gu, ' ')
}

function summarizeHttpUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    let decodedPath = parsed.pathname
    try {
      decodedPath = decodeURIComponent(decodedPath)
    } catch {
      decodedPath = '/…'
    }
    const host = parsed.hostname.replace(/^www\./u, '')
    if (decodedPath === '/') return host
    return `${host} › ${decodedPath.replace(/^\//u, '')}`
  } catch {
    return null
  }
}

function summarizeStringInput(raw: string): string {
  const cleaned = raw.trim()
  if (HTTP_SCHEME_PATTERN.test(cleaned)) {
    return summarizeHttpUrl(cleaned) ?? '无法解析网址'
  }
  const urlSummary = summarizeHttpUrl(cleaned)
  if (urlSummary !== null) return urlSummary
  if (STRUCTURED_PREFIX_PATTERN.test(cleaned)) return '查看调用详情'
  return stripMarkdownInline(cleaned)
}

function summarizePathWithRange(data: Record<string, unknown>, filePath: string): string {
  const start = data.start_line ?? data.offset
  if (typeof start !== 'number') return filePath
  const end = data.end_line
  if (typeof end === 'number') return `${filePath}:L${String(start)}-L${String(end)}`
  return `${filePath}:L${String(start)}`
}

function summarizeStructuredPayload(
  toolName: string | null,
  data: Record<string, unknown>,
): string {
  const rawQuery = data.queries ?? data.query ?? data.q
  const queryList = (Array.isArray(rawQuery) ? rawQuery : [rawQuery])
    .map(readCleanText)
    .filter((entry): entry is string => entry !== null)
  if (queryList.length > 0) {
    if (queryList.length === 1) return queryList[0]!
    return `${queryList.slice(0, 2).join(' · ')}（共 ${String(queryList.length)} 项）`
  }

  const rawUrl = data.url ?? (Array.isArray(data.urls) ? data.urls[0] : data.urls)
  const urlText = readCleanText(rawUrl)
  if (urlText !== null) return summarizeHttpUrl(urlText) ?? '无法解析网址'

  const filePath = readCleanText(data.path ?? data.file_path ?? data.filePath)
  const pattern = readCleanText(data.pattern)
  if (pattern !== null && SEARCH_TOOL_PATTERN.test(toolName ?? '')) {
    return filePath === null ? `“${pattern}”` : `“${pattern}” in ${filePath}`
  }
  if (filePath !== null) return summarizePathWithRange(data, filePath)

  const normalizedName = (toolName ?? '').toLowerCase()
  const question = readCleanText(data.question)
  if (question !== null && normalizedName === 'inspect_image') {
    const count = Array.isArray(data.images) ? data.images.length : 0
    const lead = compactFirstLine(question)
    return count > 1 ? `${lead}（${String(count)} 张图）` : lead
  }

  const prompt = readCleanText(data.prompt)
  if (prompt !== null && normalizedName === 'generate_image') {
    return compactFirstLine(prompt)
  }

  const command = readCleanText(data.description) ?? readCleanText(data.command ?? data.cmd)
  if (command !== null) return compactFirstLine(command)

  return '查看调用详情'
}

function tryParseJson(input: string | null): unknown {
  if (!input) return input
  try {
    return JSON.parse(input) as unknown
  } catch {
    return input
  }
}

/** 将常见工具参数格式化为单行摘要；无法解析或结构畸形时安全回退，不暴露原始 JSON。 */
export function formatToolSummary(
  name: string | null,
  input: string | null,
  fallback: string,
): string {
  const parsed = tryParseJson(input)
  if (typeof parsed === 'string') return summarizeStringInput(parsed)
  if (isRecord(parsed)) return summarizeStructuredPayload(name, parsed)
  if (STRUCTURED_PREFIX_PATTERN.test(fallback.trim())) return '查看调用详情'
  return stripMarkdownInline(fallback)
}
