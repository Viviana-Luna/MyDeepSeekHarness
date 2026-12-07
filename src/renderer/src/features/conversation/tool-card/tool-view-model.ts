/**
 * 统一语义工具视图模型：将原生 `ConversationToolItem` 与 ACP 工具条目归一化为
 * 分类明确、路径精简、参数结构化、空噪音过滤后的展示模型，供专用工具卡片共用。
 * 运行在 renderer；纯函数模块，无副作用。
 */
import type { ConversationToolItem } from '../../../../../shared/session-projection.ts'
import { isRecord } from '../../../../../shared/validation.ts'
import type { AcpTimelineItem, AcpToolDiff } from '../../acp/acp-types.ts'
import { projectRelativeFilePath } from '../file-links.ts'
import { describeToolPatch } from '../ToolPatchPreview.tsx'
import { formatToolSummary, stripMarkdownInline } from '../tool-summary.ts'
import { buildToolUnifiedDiff, countUnifiedDiffLines } from './tool-diff-builder.ts'

/** 语义化工具卡片的展示大类，用于决定图标与专用展开视图。 */
export type ToolCardCategory =
  'edit' | 'terminal' | 'read' | 'search' | 'web' | 'database' | 'desktop' | 'generic'

/** 单份代码差异的渲染描述。 */
export interface ToolCardDiffItem {
  readonly path: string
  readonly displayPath: string
  readonly relativePath?: string
  readonly patch: string
  readonly additions: number
  readonly deletions: number
  readonly truncated: boolean
  readonly isNewFile: boolean
}

/** 结构化参数键值项，自动把多行字符串从转义 JSON 中还原为可读文本。 */
export interface ToolCardField {
  readonly key: string
  readonly value: string
  readonly multiline: boolean
}

/** 原生与 ACP 工具共用的语义视图模型。 */
export interface ToolCardViewModel {
  readonly category: ToolCardCategory
  readonly label: string
  readonly summary: string
  readonly badges: readonly {
    readonly text: string
    readonly tone?: 'positive' | 'negative' | 'muted'
  }[]
  readonly targetDisplayPath?: string
  readonly targetRelativePath?: string
  readonly lineRange?: string
  readonly command?: string
  readonly commandCwd?: string
  readonly searchQuery?: string
  readonly searchScope?: string
  readonly diffs: readonly ToolCardDiffItem[]
  readonly fields: readonly ToolCardField[]
  readonly outputText: string | null
  readonly rawInput: string | null
  readonly rawOutput: string | null
  readonly isError: boolean
  readonly isRunning: boolean
  readonly preserveLegacyPatchPreview: boolean
}

type AcpToolItem = Extract<AcpTimelineItem, { kind: 'tool' }>

function tryParseObject(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function readStringField(
  record: Record<string, unknown> | null,
  keys: readonly string[],
): string | null {
  if (!record) return null
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim().length > 0) return value
  }
  return null
}

function readNumberField(
  record: Record<string, unknown> | null,
  keys: readonly string[],
): number | null {
  if (!record) return null
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return null
}

function resolveProjectRelativePath(
  normalizedPath: string,
  projectCwd?: string,
): string | undefined {
  const posix = projectRelativeFilePath(normalizedPath, projectCwd)
  if (posix !== undefined) return posix
  if (!projectCwd) return undefined
  const normalizedRoot = projectCwd.replaceAll('\\', '/').replace(/\/+$/u, '')
  if (!/^[a-z]:\//iu.test(normalizedPath) || !/^[a-z]:/iu.test(normalizedRoot)) return undefined
  const prefix = `${normalizedRoot.toLowerCase()}/`
  if (!normalizedPath.toLowerCase().startsWith(prefix)) return undefined
  return projectRelativeFilePath(normalizedPath.slice(prefix.length))
}

/** 去除 Windows URI 前导斜杠与冗余 `File ` 前缀，并在位于项目目录内时缩短为相对路径。 */
export function normalizeToolPath(
  rawPath: string,
  projectCwd?: string,
): { readonly cleaned: string; readonly display: string; readonly relative?: string } {
  const cleaned = rawPath
    .trim()
    .replace(/^File\s+/iu, '')
    .replace(/^file:\/\//iu, '')
    .replace(/^\/+([a-z]:(?:\/|\\|$))/iu, '$1')
    .replaceAll('\\', '/')
  const relative = resolveProjectRelativePath(cleaned, projectCwd)
  const display = relative ?? cleaned
  return relative === undefined ? { cleaned, display } : { cleaned, display, relative }
}

/** 过滤 `{}`、`[]` 与纯空白等无实质信息的工具输出。 */
export function cleanMeaningfulOutput(text: string | null): string | null {
  if (text === null) return null
  const trimmed = text.trim()
  if (trimmed === '' || trimmed === '{}' || trimmed === '[]' || trimmed === 'null') return null
  return text
}

function formatFieldValue(value: unknown): { value: string; multiline: boolean } | null {
  if (value === undefined || value === null) return null
  if (typeof value === 'string') {
    if (value.trim() === '') return null
    return { value, multiline: value.includes('\n') || value.length > 100 }
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return { value: String(value), multiline: false }
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return null
    const allPrimitive = value.every(
      item => typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean',
    )
    if (allPrimitive) {
      const joined = value.map(item => String(item)).join(', ')
      if (!joined.includes('\n') && joined.length <= 120) return { value: joined, multiline: false }
    }
  }
  if (isRecord(value) && Object.keys(value).length === 0) return null
  try {
    const formatted = JSON.stringify(value, null, 2)
    return { value: formatted, multiline: formatted.includes('\n') || formatted.length > 100 }
  } catch {
    return { value: String(value), multiline: false }
  }
}

function extractStructuredFields(record: Record<string, unknown> | null): ToolCardField[] {
  if (!record) return []
  const fields: ToolCardField[] = []
  for (const [key, raw] of Object.entries(record)) {
    const formatted = formatFieldValue(raw)
    if (formatted) fields.push({ key, value: formatted.value, multiline: formatted.multiline })
  }
  return fields
}

function formatLineRange(record: Record<string, unknown> | null): string | undefined {
  const start = readNumberField(record, ['StartLine', 'start_line', 'startLine', 'offset'])
  const end = readNumberField(record, ['EndLine', 'end_line', 'endLine'])
  const limit = readNumberField(record, ['limit', 'line_count'])
  if (start === null) return undefined
  if (end !== null) return `L${String(start)}-L${String(end)}`
  if (limit !== null && limit > 0) return `L${String(start)}-L${String(start + limit - 1)}`
  return `L${String(start)}`
}

function readOptionalString(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string') return value
  }
  return null
}

function buildEditDiffItem(input: {
  readonly rawPath: string
  readonly displayPath: string
  readonly relativePath?: string
  readonly oldText: string | null
  readonly newText: string
}): ToolCardDiffItem {
  const built = buildToolUnifiedDiff(input.oldText, input.newText)
  return {
    path: input.rawPath,
    displayPath: input.displayPath,
    ...(input.relativePath === undefined ? {} : { relativePath: input.relativePath }),
    patch: built.patch,
    additions: built.additions,
    deletions: built.deletions,
    truncated: built.truncated,
    isNewFile: input.oldText === null,
  }
}

function synthesizeDiffsFromArgs(
  args: Record<string, unknown> | null,
  projectCwd?: string,
): ToolCardDiffItem[] {
  if (!args) return []
  const rawPath = readStringField(args, ['Path', 'path', 'file_path', 'filePath', 'TargetFile'])
  const pathInfo = rawPath ? normalizeToolPath(rawPath, projectCwd) : null
  const displayPath = pathInfo?.display ?? '文件变更'
  const rawPathClean = pathInfo?.cleaned ?? displayPath
  const rel = pathInfo?.relative
  if (Array.isArray(args.Edits) && args.Edits.length > 0) {
    const items: ToolCardDiffItem[] = []
    for (const entry of args.Edits) {
      if (!isRecord(entry)) continue
      const target = typeof entry.Target === 'string' ? entry.Target : null
      const replacement = typeof entry.Replacement === 'string' ? entry.Replacement : null
      if (target === null && replacement === null) continue
      items.push(
        buildEditDiffItem({
          rawPath: rawPathClean,
          displayPath,
          ...(rel === undefined ? {} : { relativePath: rel }),
          oldText: target,
          newText: replacement ?? '',
        }),
      )
    }
    return items
  }
  const oldStr = readStringField(args, ['Target', 'old_string', 'old_str', 'oldText'])
  const newStr = readOptionalString(args, ['Replacement', 'new_string', 'new_str', 'newText'])
  // 仅当存在明确替换值时才把 `search` 视为旧文本，防止只读搜索参数被误合成全删 Diff。
  const effectiveOld = oldStr ?? (newStr !== null ? readStringField(args, ['search']) : null)
  if (effectiveOld !== null || newStr !== null) {
    return [
      buildEditDiffItem({
        rawPath: rawPathClean,
        displayPath,
        ...(rel === undefined ? {} : { relativePath: rel }),
        oldText: effectiveOld,
        newText: newStr ?? '',
      }),
    ]
  }
  const content = readStringField(args, ['Content', 'content', 'file_text'])
  if (content !== null && rawPath !== null) {
    return [
      buildEditDiffItem({
        rawPath: rawPathClean,
        displayPath,
        ...(rel === undefined ? {} : { relativePath: rel }),
        oldText: null,
        newText: content,
      }),
    ]
  }
  return []
}

function normalizeAcpDiffs(diffs: readonly AcpToolDiff[], projectCwd?: string): ToolCardDiffItem[] {
  return diffs.map(diff => {
    const pathInfo = normalizeToolPath(diff.path, projectCwd)
    const hasPrebuiltPatch = typeof diff.patch === 'string' && diff.patch.length > 0
    if (hasPrebuiltPatch) {
      const counts =
        typeof diff.additions === 'number' && typeof diff.deletions === 'number'
          ? { additions: diff.additions, deletions: diff.deletions }
          : countUnifiedDiffLines(diff.patch!)
      return {
        path: pathInfo.cleaned,
        displayPath: pathInfo.display,
        ...(pathInfo.relative === undefined ? {} : { relativePath: pathInfo.relative }),
        patch: diff.patch!,
        additions: counts.additions,
        deletions: counts.deletions,
        truncated: Boolean(diff.truncated),
        isNewFile: diff.oldText === null,
      }
    }
    const built = buildToolUnifiedDiff(diff.oldText, diff.newText)
    return {
      path: pathInfo.cleaned,
      displayPath: pathInfo.display,
      ...(pathInfo.relative === undefined ? {} : { relativePath: pathInfo.relative }),
      patch: built.patch,
      additions: built.additions,
      deletions: built.deletions,
      truncated: built.truncated,
      isNewFile: diff.oldText === null,
    }
  })
}

function classifyByExplicitKind(
  kind: string,
): { readonly category: ToolCardCategory; readonly cnLabel: string } | null {
  if (kind === 'execute') return { category: 'terminal', cnLabel: '终端' }
  if (kind === 'edit') return { category: 'edit', cnLabel: '编辑' }
  if (kind === 'read') return { category: 'read', cnLabel: '读取' }
  if (kind === 'search') return { category: 'search', cnLabel: '搜索' }
  if (kind === 'fetch') return { category: 'web', cnLabel: '浏览器' }
  return null
}

function classifyByTokenText(
  text: string,
): { readonly category: ToolCardCategory; readonly cnLabel: string } | null {
  if (text.includes('database_') || text.includes('sql')) {
    return { category: 'database', cnLabel: '数据库' }
  }
  if (text.includes('computer_') || text.includes('desktop')) {
    return { category: 'desktop', cnLabel: '桌面控制' }
  }
  if (text.includes('ssh_')) return { category: 'terminal', cnLabel: 'SSH' }
  if (
    text.includes('run_command') ||
    text.includes('exec_command') ||
    text.includes('bash') ||
    text.includes('pwsh') ||
    text.includes('shell')
  ) {
    return { category: 'terminal', cnLabel: '终端' }
  }
  if (
    text === 'read' ||
    text.includes('read_file') ||
    text.includes('view_file') ||
    text.includes('list_dir')
  ) {
    return { category: 'read', cnLabel: '读取' }
  }
  if (
    text.includes('grep') ||
    text.includes('glob') ||
    text.includes('find') ||
    text.includes('search')
  ) {
    return { category: 'search', cnLabel: '搜索' }
  }
  if (
    text.includes('write') ||
    text.includes('edit') ||
    text.includes('replace') ||
    text.includes('patch')
  ) {
    return { category: 'edit', cnLabel: '编辑' }
  }
  if (text.includes('browser') || text.includes('web') || text.includes('fetch')) {
    return { category: 'web', cnLabel: '浏览器' }
  }
  return null
}

function classifyBySignal(
  toolKind: string | null,
  rawName: string,
  rawTitle: string,
): { readonly category: ToolCardCategory; readonly cnLabel: string } {
  const nameLower = rawName.trim().toLowerCase()
  const kindLower = (toolKind ?? '').trim().toLowerCase()
  // 优先依据专有工具名前缀、协议显式 toolKind 与工具名归类，避免标题里的文件名/搜索词把只读工具误判为编辑。
  if (nameLower.includes('database_') || nameLower.includes('sql')) {
    return { category: 'database', cnLabel: '数据库' }
  }
  if (nameLower.includes('computer_') || nameLower.includes('desktop')) {
    return { category: 'desktop', cnLabel: '桌面控制' }
  }
  if (nameLower.includes('ssh_')) return { category: 'terminal', cnLabel: 'SSH' }
  const fromKind = classifyByExplicitKind(kindLower)
  if (fromKind !== null) return fromKind
  if (nameLower !== '') {
    const fromName = classifyByTokenText(nameLower)
    if (fromName !== null) return fromName
  }
  const titleLower = rawTitle.trim().toLowerCase()
  if (titleLower !== '') {
    const fromTitle = classifyByTokenText(titleLower)
    if (fromTitle !== null) return fromTitle
  }
  return { category: 'generic', cnLabel: '工具' }
}

function extractExitCode(output: string | null): number | null {
  if (!output) return null
  const match = /(?:exit(?:ed with)?\s*code|退出码)[:：\s]+(-?\d+)/iu.exec(output)
  if (!match) return null
  const parsed = Number(match[1])
  return Number.isFinite(parsed) ? parsed : null
}

function buildBadges(input: {
  readonly diffs: readonly ToolCardDiffItem[]
  readonly lineRange?: string
  readonly exitCode: number | null
}): ToolCardViewModel['badges'] {
  const badges: Array<{
    readonly text: string
    readonly tone?: 'positive' | 'negative' | 'muted'
  }> = []
  let additions = 0
  let deletions = 0
  for (const diff of input.diffs) {
    additions += diff.additions
    deletions += diff.deletions
  }
  if (additions > 0) badges.push({ text: `+${String(additions)}`, tone: 'positive' })
  if (deletions > 0) badges.push({ text: `-${String(deletions)}`, tone: 'negative' })
  if (input.lineRange) badges.push({ text: input.lineRange, tone: 'muted' })
  if (input.exitCode !== null && input.exitCode !== 0) {
    badges.push({ text: `exit ${String(input.exitCode)}`, tone: 'negative' })
  }
  return badges
}

function cleanAcpTitleText(rawTitle: string, projectCwd?: string): string {
  const trimmed = rawTitle.trim()
  if (/^File\s+/iu.test(trimmed)) return normalizeToolPath(trimmed, projectCwd).display
  if (/^\/[a-z]:\//iu.test(trimmed)) return normalizeToolPath(trimmed, projectCwd).display
  return stripMarkdownInline(trimmed)
}

function buildGenericActionSummary(
  baseTitle: string,
  args: Record<string, unknown> | null,
): string {
  const action = readStringField(args, ['Action', 'action', 'operation', 'method', 'toolSummary'])
  if (!action) return baseTitle
  const cleanBase = baseTitle.replace(/^Run\s+/iu, '')
  if (cleanBase.toLowerCase().includes(action.toLowerCase())) return cleanBase
  return `${cleanBase} · ${action}`
}

function extractCommonDetails(args: Record<string, unknown> | null, projectCwd?: string) {
  const rawPath = readStringField(args, ['Path', 'path', 'file_path', 'filePath', 'TargetFile'])
  const pathInfo = rawPath ? normalizeToolPath(rawPath, projectCwd) : null
  const command = readStringField(args, ['CommandLine', 'command', 'cmd']) ?? undefined
  const commandCwd = readStringField(args, ['cwd', 'Cwd', 'workdir']) ?? undefined
  const queryRaw = args?.queries ?? args?.query ?? args?.pattern ?? args?.q
  let searchQuery: string | undefined
  if (typeof queryRaw === 'string' && queryRaw.trim()) searchQuery = queryRaw.trim()
  else if (Array.isArray(queryRaw)) {
    const parts = queryRaw.filter(
      (item): item is string => typeof item === 'string' && item.trim() !== '',
    )
    if (parts.length > 0) searchQuery = parts.join(' · ')
  }
  const lineRange = formatLineRange(args)
  return { pathInfo, command, commandCwd, searchQuery, lineRange }
}

function resolveAcpDiffs(
  item: AcpToolItem,
  category: ToolCardCategory,
  args: Record<string, unknown> | null,
  projectCwd?: string,
): ToolCardDiffItem[] {
  if (item.diffs.length > 0) return normalizeAcpDiffs(item.diffs, projectCwd)
  if (category === 'edit') return synthesizeDiffsFromArgs(args, projectCwd)
  return []
}

/** 将 ACP 工具调用归一化为语义视图模型。 */
export function buildAcpToolViewModel(
  item: AcpToolItem,
  projectCwd?: string,
  options?: { readonly includeDetails?: boolean },
): ToolCardViewModel {
  const includeDetails = options?.includeDetails ?? true
  const isRunning = item.status === 'pending' || item.status === 'in_progress'
  const isError = item.status === 'failed' || item.status === 'error'
  const { category, cnLabel } = classifyBySignal(item.toolKind, item.toolName ?? '', item.title)
  const args = tryParseObject(item.inputPreview)
  const details = extractCommonDetails(args, projectCwd)
  const diffs = resolveAcpDiffs(item, category, args, projectCwd)
  const cleanedOutput = cleanMeaningfulOutput(item.outputText)
  const exitCode = category === 'terminal' ? extractExitCode(cleanedOutput) : null
  const primaryDiffPath = diffs[0]?.displayPath
  const targetDisplayPath = details.pathInfo?.display ?? primaryDiffPath
  const targetRelativePath = details.pathInfo?.relative ?? diffs[0]?.relativePath
  const diffSuffix = item.diffs.length > 0 ? `（${String(item.diffs.length)} 处变更）` : ''
  let coreSummary = cleanAcpTitleText(item.title, projectCwd)
  if ((category === 'read' || category === 'edit') && targetDisplayPath) {
    coreSummary = targetDisplayPath
  } else if (category === 'terminal' && details.command) {
    const firstLine = details.command.split(/\r?\n/u)[0]!.trim()
    if (firstLine.length > 0) coreSummary = firstLine
  } else if (category === 'generic') {
    coreSummary = buildGenericActionSummary(coreSummary, args)
  }
  let summary = `${coreSummary}${diffSuffix}`
  if (item.status === 'pending') summary = `等待确认 · ${summary}`
  else if (isError) summary = `已失败 · ${summary}`
  return {
    category,
    label: cnLabel,
    summary,
    badges: buildBadges({
      diffs,
      ...(details.lineRange === undefined ? {} : { lineRange: details.lineRange }),
      exitCode,
    }),
    ...(targetDisplayPath === undefined ? {} : { targetDisplayPath }),
    ...(targetRelativePath === undefined ? {} : { targetRelativePath }),
    ...(details.lineRange === undefined ? {} : { lineRange: details.lineRange }),
    ...(details.command === undefined ? {} : { command: details.command }),
    ...(details.commandCwd === undefined ? {} : { commandCwd: details.commandCwd }),
    ...(details.searchQuery === undefined ? {} : { searchQuery: details.searchQuery }),
    ...(category === 'search' && targetDisplayPath ? { searchScope: targetDisplayPath } : {}),
    diffs,
    fields: includeDetails ? extractStructuredFields(args) : [],
    outputText: cleanedOutput,
    rawInput: item.inputPreview,
    rawOutput: item.outputText,
    isError,
    isRunning,
    preserveLegacyPatchPreview: false,
  }
}

function nativeToolLabel(name: string | null): string {
  if (name === null) return '工具'
  const normalized = name.toLowerCase()
  if (normalized.includes('bash') || normalized.includes('shell')) return 'Bash'
  if (normalized === 'read' || normalized.includes('read_file')) return 'Read'
  if (normalized === 'write' || normalized.includes('write_file')) return 'Write'
  if (normalized.includes('edit') || normalized.includes('replace')) return 'Edit'
  if (normalized.includes('grep') || normalized.includes('glob') || normalized.includes('search')) {
    return 'Search'
  }
  if (normalized.includes('web') || normalized.includes('fetch')) return 'Web'
  return name
}

function nativeFallbackSummary(item: ConversationToolItem): string {
  if (item.summary.length > 0) return item.summary
  if (item.status === 'running') return '正在运行…'
  if (item.status === 'interrupted') return '已中断'
  if (item.status === 'error') return '调用失败'
  return '已完成'
}

/** 将原生会话工具调用归一化为语义视图模型，同时保留既有 `apply_patch` 补丁预览契约。 */
export function buildNativeToolViewModel(
  item: ConversationToolItem,
  projectCwd?: string,
  options?: { readonly includeDetails?: boolean },
): ToolCardViewModel {
  const includeDetails = options?.includeDetails ?? true
  const isRunning = item.status === 'running'
  const isError = item.isError || item.status === 'error' || item.status === 'interrupted'
  const { category } = classifyBySignal(null, item.name ?? '', item.summary)
  const label = nativeToolLabel(item.name)
  const args = tryParseObject(item.argumentsText)
  const details = extractCommonDetails(args, projectCwd)
  const isApplyPatch = item.name === 'apply_patch'
  const diffs =
    !isApplyPatch && category === 'edit' ? synthesizeDiffsFromArgs(args, projectCwd) : []
  const cleanedOutput = cleanMeaningfulOutput(item.resultText)
  const exitCode = category === 'terminal' ? extractExitCode(cleanedOutput) : null
  const summary =
    describeToolPatch(item.name, item.argumentsText) ??
    formatToolSummary(item.name, item.argumentsText, nativeFallbackSummary(item))
  const targetDisplayPath = details.pathInfo?.display ?? diffs[0]?.displayPath
  const targetRelativePath = details.pathInfo?.relative ?? diffs[0]?.relativePath
  return {
    category,
    label,
    summary,
    badges: buildBadges({
      diffs,
      ...(details.lineRange === undefined ? {} : { lineRange: details.lineRange }),
      exitCode,
    }),
    ...(targetDisplayPath === undefined ? {} : { targetDisplayPath }),
    ...(targetRelativePath === undefined ? {} : { targetRelativePath }),
    ...(details.lineRange === undefined ? {} : { lineRange: details.lineRange }),
    ...(details.command === undefined ? {} : { command: details.command }),
    ...(details.commandCwd === undefined ? {} : { commandCwd: details.commandCwd }),
    ...(details.searchQuery === undefined ? {} : { searchQuery: details.searchQuery }),
    ...(category === 'search' && targetDisplayPath ? { searchScope: targetDisplayPath } : {}),
    diffs,
    fields: includeDetails ? extractStructuredFields(args) : [],
    outputText: cleanedOutput,
    rawInput: item.argumentsText,
    rawOutput: item.resultText,
    isError,
    isRunning,
    preserveLegacyPatchPreview: isApplyPatch,
  }
}
