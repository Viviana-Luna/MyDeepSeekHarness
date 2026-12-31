/**
 * 对话输入框 `@file` 文件引用解析、候选校验与提及格式化工具。
 *
 * 供主进程拖放解析、preload 桥接与 renderer 输入补全共用，保持平台与框架无关。
 * 本模块为无状态纯函数与契约定义，不持有运行时资源。
 */
import { boundedString, isRecord } from './validation.ts'

/** 单次文件引用补全或拖放解析允许返回的候选最大条目数。 */
export const DESKTOP_FILE_REFERENCE_MAX_CANDIDATES = 20

/** 单条文件引用候选相对路径的最大字符长度。 */
export const DESKTOP_FILE_REFERENCE_MAX_PATH_LENGTH = 4_096

/** 文件引用补全列表中的单项描述（文件或目录）。 */
export interface DesktopFileReferenceCandidate {
  readonly path: string
  readonly kind: 'file' | 'directory'
}

/** 输入框当前行光标前的活动 `@` 文件引用片段位置与查询文本。 */
export interface DesktopActiveFileReferenceToken {
  readonly start: number
  readonly end: number
  readonly prefix: string
  readonly query: string
  readonly quoted: boolean
}

/** 解析用户拖入项目文件为工作区相对引用的 IPC 通道表。 */
export const DESKTOP_FILE_REFERENCE_CHANNELS = Object.freeze({
  resolveDroppedFiles: 'dsh-desktop:file-references:resolve-dropped-files',
})

const QUOTED_MENTION_PATTERN = /(?:^|\s)(@"([^"]*))$/u
const PLAIN_MENTION_PATTERN = /(?:^|\s)(@([^\s]*))$/u

function parseSingleCandidate(value: unknown): DesktopFileReferenceCandidate {
  if (!isRecord(value)) {
    throw new Error('DSH Host 返回了无效的文件引用候选')
  }
  const path = boundedString(value.path, DESKTOP_FILE_REFERENCE_MAX_PATH_LENGTH)
  if (path === null || (value.kind !== 'file' && value.kind !== 'directory')) {
    throw new Error('DSH Host 返回了无效的文件引用候选')
  }
  return { path, kind: value.kind }
}

/**
 * 校验并解析跨进程返回的文件引用候选列表。
 * @throws 候选列表非数组、数量超出上限或任意项字段不合法时抛出错误。
 */
export function parseDesktopFileReferenceCandidates(
  value: unknown,
): readonly DesktopFileReferenceCandidate[] {
  if (!Array.isArray(value) || value.length > DESKTOP_FILE_REFERENCE_MAX_CANDIDATES) {
    throw new Error('DSH Host 返回的文件引用候选数量无效')
  }
  return value.map(parseSingleCandidate)
}

function buildTokenFromMatch(
  match: RegExpExecArray | null,
  cursor: number,
  quoted: boolean,
): DesktopActiveFileReferenceToken | null {
  const prefix = match?.[1]
  const query = match?.[2]
  if (prefix === undefined || query === undefined) return null
  return {
    start: cursor - prefix.length,
    end: cursor,
    prefix,
    query,
    quoted,
  }
}

/**
 * 识别当前行光标紧前的活动 `@file` 或 `@"file` 引用片段；位于普通单词或邮箱中间时返回 null。
 */
export function activeFileReferenceToken(
  text: string,
  cursor: number,
): DesktopActiveFileReferenceToken | null {
  const clampedCursor = Math.max(0, Math.min(text.length, cursor))
  const lineStart = clampedCursor === 0 ? 0 : text.lastIndexOf('\n', clampedCursor - 1) + 1
  const linePrefix = text.slice(lineStart, clampedCursor)

  const quotedToken = buildTokenFromMatch(
    QUOTED_MENTION_PATTERN.exec(linePrefix),
    clampedCursor,
    true,
  )
  if (quotedToken !== null) return quotedToken

  return buildTokenFromMatch(PLAIN_MENTION_PATTERN.exec(linePrefix), clampedCursor, false)
}

function hasDisallowedMentionChar(path: string): boolean {
  for (const ch of path) {
    const codePoint = ch.codePointAt(0) ?? 0
    if (ch === '"' || codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f)) {
      return true
    }
  }
  return false
}

/**
 * 将候选文件或目录格式化为输入框 `@` 引用文本：含空白路径加引号，目录保留尾斜杠以便继续补全。
 * 路径包含双引号或控制字符时返回 null。
 */
export function formatDesktopFileMention(
  value: DesktopFileReferenceCandidate,
  preserveQuote = false,
): string | null {
  const normalizedPath = value.kind === 'directory' ? `${value.path}/` : value.path
  if (hasDisallowedMentionChar(normalizedPath)) return null
  const needsQuotes = preserveQuote || /\s/u.test(normalizedPath)
  if (!needsQuotes) return `@${normalizedPath}`
  // 目录补全保持未闭合引号，方便用户紧接着输入子路径继续过滤。
  return value.kind === 'directory' ? `@"${normalizedPath}` : `@"${normalizedPath}"`
}
