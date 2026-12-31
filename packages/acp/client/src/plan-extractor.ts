/**
 * ACP 执行计划载荷提取与补丁归并器：
 * 1) 兼容标准 `sessionUpdate: "plan"` 的条目列表、标题、摘要与 Markdown 正文；
 * 2) 识别 Antigravity 等外部代理通过 `write_file`/`edit_file` 生成或修订的 Plan Artifact
 *    （如 `implementation_plan.md` 或带 `ArtifactMetadata.RequestFeedback` 的方案文档）与 `update_steps` 步骤工具；
 * 3) 对增量文本替换补丁执行原子替换并控制最大载荷长度，供归一化器与时间轴存储共用。
 * 无状态纯函数模块，运行在后台 Runtime 与单元测试中。
 */
import type { AcpPlanEntry } from '../types.d.ts'

/** 单条针对 Plan Markdown 正文的增量文本替换补丁。 */
export interface AcpPlanTextEdit {
  readonly target: string
  readonly replacement: string
  readonly allowMultiple?: boolean
}

/** 归一化后的单次执行计划增量更新载荷。 */
export interface AcpPlanUpdatePatch {
  readonly title?: string | null
  readonly summary?: string | null
  readonly markdown?: string | null
  readonly filePath?: string | null
  readonly entries?: AcpPlanEntry[]
  readonly edits?: readonly AcpPlanTextEdit[]
  readonly sourceToolCallId?: string | null
}

const MAX_PLAN_MARKDOWN_CHARS = 64_000
const MAX_PLAN_ENTRIES = 200
const MAX_PLAN_TITLE_CHARS = 180
const MAX_PLAN_SUMMARY_CHARS = 600
const PLAN_WRITE_TOOLS = new Set([
  'write_file',
  'write_to_file',
  'create_file',
  'create_plan',
  'write_plan',
  'save_plan',
])
const PLAN_EDIT_TOOLS = new Set([
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'patch_file',
])
const PLAN_STEP_TOOLS = new Set(['update_steps', 'update_plan', 'todo_write', 'todowrite'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readNonEmptyString(record: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return null
}

function readRawString(record: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string') return value
  }
  return null
}

function truncateBounded(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

function normalizePlanPath(rawPath: string): string {
  return rawPath
    .trim()
    .replace(/^file:\/\//iu, '')
    .replace(/^\/+([a-z]:(?:\/|\\|$))/iu, '$1')
}

/** 将计划文件路径规范为统一斜杠与小写形式，供跨平台与 `file://` URI 对比使用。 */
export function normalizePlanPathKey(rawPath: string | null | undefined): string {
  if (!rawPath) return ''
  return normalizePlanPath(rawPath).replaceAll('\\', '/').toLowerCase()
}

function extractFileBaseName(rawPath: string): string {
  const normalized = rawPath.replaceAll('\\', '/')
  const lastSlash = normalized.lastIndexOf('/')
  return lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized
}

function isPlanMarkdownPath(
  rawPath: string,
  artifactMeta: Record<string, unknown> | null,
): boolean {
  const normalized = rawPath.replaceAll('\\', '/')
  const baseName = extractFileBaseName(normalized).toLowerCase()
  if (!baseName.endsWith('.md') && !baseName.endsWith('.markdown')) return false
  if (baseName === 'implementation_plan.md') return true
  const isPlanFileName = /(?:^|[-_.])plan(?:[-_.]|$)/u.test(baseName)
  const inAntigravityBrain = /(?:^|\/)\.(?:gemini|antigravity)[^/]*\/(?:[^/]+\/)*brain\//iu.test(
    normalized,
  )
  if (inAntigravityBrain && isPlanFileName) return true
  if (artifactMeta !== null) {
    if (artifactMeta.RequestFeedback === true || artifactMeta.requestFeedback === true) return true
    if (isPlanFileName) return true
  }
  return false
}

/** 从 Plan Markdown 首个一级标题或文件名中提炼简洁的展示标题。 */
export function derivePlanTitleFromMarkdown(
  markdown: string | null | undefined,
  filePath?: string | null,
): string | null {
  if (markdown) {
    const lines = markdown.split(/\r?\n/u)
    for (const rawLine of lines) {
      const trimmed = rawLine.trim()
      if (!trimmed) continue
      const heading = /^#{1,2}\s+(.+?)\s*#*$/u.exec(trimmed)
      if (heading && heading[1]) {
        const cleaned = heading[1].replace(/`/gu, '').trim()
        if (cleaned.length > 0) return truncateBounded(cleaned, MAX_PLAN_TITLE_CHARS)
      }
      break
    }
  }
  if (filePath) {
    const baseName = extractFileBaseName(filePath).toLowerCase()
    if (baseName === 'implementation_plan.md') return '实施计划'
    if (baseName.length > 0)
      return truncateBounded(extractFileBaseName(filePath), MAX_PLAN_TITLE_CHARS)
  }
  return null
}

/** 将标准 ACP `plan` 或 `update_steps` 中的步骤数组归一化为 `AcpPlanEntry[]`。 */
export function normalizePlanEntries(rawList: unknown): AcpPlanEntry[] {
  if (!Array.isArray(rawList)) return []
  const entries: AcpPlanEntry[] = []
  for (const item of rawList) {
    if (!isRecord(item)) continue
    const content = readNonEmptyString(item, 'content', 'title', 'text', 'step', 'label')
    if (!content) continue
    entries.push({
      content: truncateBounded(content, 500),
      status: readNonEmptyString(item, 'status', 'state') ?? 'pending',
      priority: readNonEmptyString(item, 'priority'),
    })
    if (entries.length >= MAX_PLAN_ENTRIES) break
  }
  return entries
}

/** 从 ACP 文本块、内容数组或内嵌 `resource` 文本块中递归提取可读正文。 */
export function extractTextFromAcpContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map(item => extractTextFromAcpContent(item))
      .filter(Boolean)
      .join('\n')
  }
  if (!isRecord(content)) return ''
  if (typeof content.text === 'string') return content.text
  if (isRecord(content.resource) && typeof content.resource.text === 'string') {
    return content.resource.text
  }
  if (isRecord(content.content)) return extractTextFromAcpContent(content.content)
  return ''
}

/** 解析 `sessionUpdate === "plan"` 通知中的条目、标题、摘要与可选 Markdown 正文。 */
export function extractPlanFromUpdate(update: Record<string, unknown>): AcpPlanUpdatePatch | null {
  const rawEntries = update.entries ?? update.steps ?? update.items
  const hasEntriesArray = Array.isArray(rawEntries)
  const entries = hasEntriesArray ? normalizePlanEntries(rawEntries) : undefined
  const rawMarkdown =
    readRawString(update, 'markdown', 'body', 'text') ??
    (update.content !== undefined ? extractTextFromAcpContent(update.content) : null)
  const markdown =
    rawMarkdown && rawMarkdown.trim().length > 0
      ? truncateBounded(rawMarkdown, MAX_PLAN_MARKDOWN_CHARS)
      : null
  const filePath = readNonEmptyString(update, 'filePath', 'file_path', 'path')
  const title =
    readNonEmptyString(update, 'title', 'name') ?? derivePlanTitleFromMarkdown(markdown, filePath)
  const summary = readNonEmptyString(update, 'summary', 'description')
  const hasNonEmptyEntries = entries !== undefined && entries.length > 0
  if (!hasNonEmptyEntries && markdown === null) return null
  return {
    ...(title ? { title: truncateBounded(title, MAX_PLAN_TITLE_CHARS) } : {}),
    ...(summary ? { summary: truncateBounded(summary, MAX_PLAN_SUMMARY_CHARS) } : {}),
    ...(markdown !== null ? { markdown } : {}),
    ...(filePath ? { filePath: normalizePlanPath(filePath) } : {}),
    ...(entries !== undefined ? { entries } : {}),
  }
}

function findPathFromLocations(locations: unknown): string | null {
  if (!Array.isArray(locations)) return null
  for (const entry of locations) {
    if (!isRecord(entry)) continue
    const path = readNonEmptyString(entry, 'path', 'uri')
    if (path) return path
  }
  return null
}

function findDiffForPlan(
  rawContent: unknown,
  targetPath: string | null,
  artifactMeta: Record<string, unknown> | null,
): { readonly path: string; readonly newText: string } | null {
  if (!Array.isArray(rawContent)) return null
  const normalizedTarget = targetPath ? normalizePlanPathKey(targetPath) : null
  for (const item of rawContent) {
    if (!isRecord(item) || item.type !== 'diff') continue
    if (typeof item.path !== 'string' || typeof item.newText !== 'string') continue
    const itemPath = normalizePlanPath(item.path)
    const itemPathKey = normalizePlanPathKey(itemPath)
    if (normalizedTarget === null) {
      if (isPlanMarkdownPath(itemPath, artifactMeta)) {
        return { path: itemPath, newText: item.newText }
      }
      continue
    }
    if (itemPathKey === normalizedTarget) {
      return { path: itemPath, newText: item.newText }
    }
    if (extractFileBaseName(itemPathKey) === extractFileBaseName(normalizedTarget)) {
      return { path: itemPath, newText: item.newText }
    }
  }
  return null
}

function pickEditArray(args: Record<string, unknown>): readonly unknown[] | null {
  if (Array.isArray(args.Edits)) return args.Edits
  if (Array.isArray(args.edits)) return args.edits
  if (Array.isArray(args.ReplacementChunks)) return args.ReplacementChunks
  return null
}

function pickArtifactMetadata(
  args: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!args) return null
  if (isRecord(args.ArtifactMetadata)) return args.ArtifactMetadata
  if (isRecord(args.artifactMetadata)) return args.artifactMetadata
  return null
}

function readAllowMultiple(record: Record<string, unknown>): boolean {
  return (
    record.AllowMultiple === true ||
    record.allowMultiple === true ||
    record.replace_all === true ||
    record.replaceAll === true
  )
}

function extractToolEdits(args: Record<string, unknown>): AcpPlanTextEdit[] {
  const edits: AcpPlanTextEdit[] = []
  const parentMultiple = readAllowMultiple(args)
  const rawEdits = pickEditArray(args)
  if (rawEdits) {
    for (const item of rawEdits) {
      if (!isRecord(item)) continue
      const target = readRawString(
        item,
        'Target',
        'target',
        'TargetContent',
        'old_string',
        'oldText',
      )
      const replacement = readRawString(
        item,
        'Replacement',
        'replacement',
        'ReplacementContent',
        'new_string',
        'newText',
      )
      if (target !== null && target.length > 0 && replacement !== null) {
        const allowMultiple = readAllowMultiple(item) || parentMultiple
        edits.push({ target, replacement, ...(allowMultiple ? { allowMultiple: true } : {}) })
      }
    }
    return edits
  }
  const target = readRawString(
    args,
    'Target',
    'target',
    'TargetContent',
    'old_string',
    'old_str',
    'oldText',
  )
  const replacement = readRawString(
    args,
    'Replacement',
    'replacement',
    'ReplacementContent',
    'new_string',
    'new_str',
    'newText',
  )
  if (target !== null && target.length > 0 && replacement !== null) {
    edits.push({ target, replacement, ...(parentMultiple ? { allowMultiple: true } : {}) })
  }
  return edits
}

function extractStepToolPlan(
  toolName: string,
  title: string | null,
  args: Record<string, unknown>,
  toolCallId: string,
): AcpPlanUpdatePatch | null {
  const candidateName = toolName || (title ?? '').trim().toLowerCase()
  if (!PLAN_STEP_TOOLS.has(candidateName)) return null
  const rawSteps = args.steps ?? args.entries ?? args.todos ?? args.plan
  if (!Array.isArray(rawSteps)) return null
  const entries = normalizePlanEntries(rawSteps)
  if (entries.length === 0) return null
  return { entries, sourceToolCallId: toolCallId }
}

/**
 * 从 `tool_call` / `tool_call_update` 原始入参与差异内容中提取 Antigravity 等引擎生成的 Plan 载荷。
 * 普通代码文件写入与非计划工具一律返回 `null`，避免干扰常规文件编辑展示。
 */
export function extractPlanFromToolUpdate(input: {
  readonly toolCallId: string
  readonly toolName: string | null
  readonly title: string | null
  readonly rawInput: unknown
  readonly rawContent: unknown
  readonly locations: unknown
}): AcpPlanUpdatePatch | null {
  const normalizedName = (input.toolName ?? '').trim().toLowerCase()
  const args = isRecord(input.rawInput) ? input.rawInput : null
  if (args) {
    const stepPlan = extractStepToolPlan(normalizedName, input.title, args, input.toolCallId)
    if (stepPlan) return stepPlan
  }
  const artifactMeta = pickArtifactMetadata(args)
  const rawPath =
    (args
      ? readNonEmptyString(args, 'Path', 'path', 'TargetFile', 'file_path', 'filePath')
      : null) ?? findPathFromLocations(input.locations)
  const matchedDiff = findDiffForPlan(input.rawContent, rawPath, artifactMeta)
  const resolvedPath = rawPath ?? matchedDiff?.path ?? null
  if (!resolvedPath || !isPlanMarkdownPath(resolvedPath, artifactMeta)) return null

  const normalizedPath = normalizePlanPath(resolvedPath)
  const summary = artifactMeta ? readNonEmptyString(artifactMeta, 'Summary', 'summary') : null
  const fullMarkdown =
    matchedDiff?.newText ??
    (args && (PLAN_WRITE_TOOLS.has(normalizedName) || normalizedName === '')
      ? readRawString(args, 'Content', 'content', 'CodeContent', 'file_text')
      : null)

  if (fullMarkdown !== null && fullMarkdown.trim().length > 0) {
    const bounded = truncateBounded(fullMarkdown, MAX_PLAN_MARKDOWN_CHARS)
    return {
      title: derivePlanTitleFromMarkdown(bounded, normalizedPath),
      ...(summary ? { summary: truncateBounded(summary, MAX_PLAN_SUMMARY_CHARS) } : {}),
      markdown: bounded,
      filePath: normalizedPath,
      sourceToolCallId: input.toolCallId,
    }
  }

  if (args && (PLAN_EDIT_TOOLS.has(normalizedName) || normalizedName === '')) {
    const edits = extractToolEdits(args)
    if (edits.length > 0) {
      return {
        ...(summary ? { summary: truncateBounded(summary, MAX_PLAN_SUMMARY_CHARS) } : {}),
        filePath: normalizedPath,
        edits,
        sourceToolCallId: input.toolCallId,
      }
    }
  }
  return null
}

/** 按顺序对已有 Plan Markdown 应用增量文本替换；兼容 CRLF、顺序依赖补丁与默认单次精确替换。 */
export function applyPlanTextEdits(
  markdown: string,
  edits: readonly AcpPlanTextEdit[],
): string | null {
  if (edits.length === 0) return null
  let next = markdown.replaceAll('\r\n', '\n')
  for (const edit of edits) {
    const target = edit.target.replaceAll('\r\n', '\n')
    const replacement = edit.replacement.replaceAll('\r\n', '\n')
    if (!target) return null
    const index = next.indexOf(target)
    if (index < 0) return null
    if (edit.allowMultiple) {
      next = next.split(target).join(replacement)
    } else {
      next = `${next.slice(0, index)}${replacement}${next.slice(index + target.length)}`
    }
  }
  return truncateBounded(next, MAX_PLAN_MARKDOWN_CHARS)
}
