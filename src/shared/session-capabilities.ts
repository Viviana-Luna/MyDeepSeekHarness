/**
 * 会话能力（重命名、分叉、搜索、斜杠命令目录与命令执行事件）跨进程边界解析器。
 *
 * 在主进程、后台运行时与 renderer 间共享，负责对来自宿主/插件的会话能力结果执行有界校验与字段收窄。
 * 本模块仅含只读常量、契约类型与无状态纯函数，不持有运行时资源。
 */
import { isRecord } from './validation.ts'

/** 单条斜杠命令整行允许的最大 UTF-8 字节数（128 KiB）。 */
export const DESKTOP_COMMAND_LINE_MAX_BYTES = 128 * 1024

/** 命令目录与 Skill 目录各自允许返回的最大条目数。 */
export const DESKTOP_COMMAND_DIRECTORY_MAX_ITEMS = 1_024

/** 斜杠命令名与 Skill 名的最大字符长度。 */
export const DESKTOP_COMMAND_NAME_MAX_LENGTH = 160

/** 命令或 Skill 描述文本的最大字符长度。 */
export const DESKTOP_COMMAND_DESCRIPTION_MAX_LENGTH = 8 * 1024

/** 命令输入提示占位文本的最大字符长度。 */
export const DESKTOP_COMMAND_HINT_MAX_LENGTH = 2 * 1024

/** 命令执行输出文本的最大字符长度。 */
export const DESKTOP_COMMAND_RESULT_TEXT_MAX_LENGTH = 128 * 1024

/** Skill 使用时机说明（whenToUse）的最大字符长度。 */
export const DESKTOP_SKILL_WHEN_TO_USE_MAX_LENGTH = 16 * 1024

/** 会话标识的最大字符长度。 */
export const DESKTOP_SESSION_ID_MAX_LENGTH = 512

/** 会话标题的最大字符长度。 */
export const DESKTOP_SESSION_TITLE_MAX_LENGTH = 16 * 1024

/** 会话内容检索关键词的 UTF-16 长度上限。 */
export const DESKTOP_SESSION_SEARCH_QUERY_MAX_LENGTH = 500

/** 单次会话内容检索允许返回的命中条目上限。 */
export const DESKTOP_SESSION_SEARCH_RESULT_LIMIT = 20

/** 单条会话检索命中摘要允许的最大 Unicode 码点数。 */
export const DESKTOP_SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS = 240

/** 面向前端命令面板展示的单条斜杠命令元数据。 */
export interface DesktopCommandDescriptor {
  readonly name: string
  readonly description: string
  readonly input?: {
    readonly hint: string
    readonly images?: true
  }
}

/** 面向前端展示的单条 Skill 元数据。 */
export interface DesktopSkillDescriptor {
  readonly name: string
  readonly description: string
  readonly whenToUse?: string
  readonly modelInvocable: boolean
}

/** 某一会话可用的斜杠命令与 Skill 完整目录。 */
export interface DesktopSessionCommandDirectory {
  readonly commands: readonly DesktopCommandDescriptor[]
  readonly skills: readonly DesktopSkillDescriptor[]
}

/** 调用 `commands/execute` 后返回的已收窄执行结果。 */
export type DesktopCommandExecutionResult = {
  readonly commandId: string
  readonly result:
    | {
        readonly kind: 'success'
        readonly text?: string
        readonly sourceEventSeq?: number
      }
    | {
        readonly kind: 'error'
        readonly text: string
      }
}

/** `command/run` 会话事件中面向前端展示的受控载荷。 */
export interface DesktopCommandRunEventData {
  readonly commandId: string
  readonly name: string
  readonly args?: string
  readonly source: { readonly kind: 'user' }
}

/** 已提交斜杠命令或 Skill 调用的解析结果，保留原始参数区空白。 */
export interface DesktopSlashInvocation {
  readonly name: string
  readonly line: string
}

/** `command/done` 会话事件中面向前端展示的受控完成载荷。 */
export type DesktopCommandDoneEventData =
  | {
      readonly commandId: string
      readonly kind: 'success'
      readonly text?: string
      readonly sourceEventSeq?: number
    }
  | {
      readonly commandId: string
      readonly kind: 'error'
      readonly text?: string
    }

/** 调用 `session/rename` 返回的规范化标题及写入序号。 */
export interface DesktopSessionRenameResult {
  readonly title: string
  readonly seq: number
}

/** 调用 `session/fork` 返回的子会话标识及工作区附加状态。 */
export interface DesktopSessionForkResult {
  readonly sessionId: string
  readonly workspaceAttachFailed: boolean
}

/** 单条会话内容搜索命中结果。 */
export interface DesktopSessionSearchItem {
  readonly sessionId: string
  readonly snippet: string
}

/** 会话内容搜索响应：命中列表及是否存在更多结果标记。 */
export interface DesktopSessionSearchResult {
  readonly items: readonly DesktopSessionSearchItem[]
  readonly hasMore: boolean
}

const COMMAND_NAME_PATTERN = /^[a-z][a-z0-9_-]*$/u
const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u
const SLASH_INVOCATION_PATTERN = /^\/([a-z0-9][a-z0-9_-]*)(?=$|\s)[\s\S]*$/u
const utf8Encoder = new TextEncoder()

function throwInvalidCapability(subject: string): never {
  throw new Error(`DSH Host 返回了无效的${subject}`)
}

function readCheckedText(
  value: unknown,
  maxLength: number,
  subject: string,
  allowEmpty = false,
): string {
  if (
    typeof value !== 'string' ||
    (!allowEmpty && value.trim().length === 0) ||
    value.length > maxLength
  ) {
    throwInvalidCapability(subject)
  }
  return value
}

function readCheckedUtf8Text(
  value: unknown,
  maxBytes: number,
  subject: string,
  allowEmpty = false,
): string {
  const text = readCheckedText(value, maxBytes, subject, allowEmpty)
  if (utf8Encoder.encode(text).byteLength > maxBytes) {
    throwInvalidCapability(subject)
  }
  return text
}

function readCommandName(value: unknown, subject: string): string {
  const name = readCheckedText(value, DESKTOP_COMMAND_NAME_MAX_LENGTH, subject)
  if (!COMMAND_NAME_PATTERN.test(name)) {
    throwInvalidCapability(subject)
  }
  return name
}

function readSkillName(value: unknown): string {
  const name = readCheckedText(value, DESKTOP_COMMAND_NAME_MAX_LENGTH, ' Skill 名称')
  if (!SKILL_NAME_PATTERN.test(name)) {
    throwInvalidCapability(' Skill 名称')
  }
  return name
}

function readSessionId(value: unknown, subject: string): string {
  const id = readCheckedText(value, DESKTOP_SESSION_ID_MAX_LENGTH, subject)
  if (id.includes('\0')) {
    throwInvalidCapability(subject)
  }
  return id
}

function assertUniqueNames<T extends { readonly name: string }>(
  items: readonly T[],
  subject: string,
): void {
  const seen = new Set<string>()
  for (const item of items) {
    if (seen.has(item.name)) {
      throwInvalidCapability(subject)
    }
    seen.add(item.name)
  }
}

function parseCommandItem(raw: unknown): DesktopCommandDescriptor {
  if (!isRecord(raw)) throwInvalidCapability('命令描述')
  const name = readCommandName(raw.name, '命令名称')
  const description = readCheckedText(
    raw.description,
    DESKTOP_COMMAND_DESCRIPTION_MAX_LENGTH,
    '命令描述',
  )
  if (raw.input === undefined) return { name, description }
  if (!isRecord(raw.input)) throwInvalidCapability('命令输入描述')
  const hint = readCheckedText(raw.input.hint, DESKTOP_COMMAND_HINT_MAX_LENGTH, '命令输入提示')
  if (raw.input.images !== undefined && typeof raw.input.images !== 'boolean') {
    throwInvalidCapability('命令图片输入标记')
  }
  return {
    name,
    description,
    input: {
      hint,
      ...(raw.input.images === true ? { images: true as const } : {}),
    },
  }
}

function parseSkillItem(raw: unknown): DesktopSkillDescriptor {
  if (!isRecord(raw)) throwInvalidCapability(' Skill 描述')
  const name = readSkillName(raw.name)
  const description = readCheckedText(
    raw.description,
    DESKTOP_COMMAND_DESCRIPTION_MAX_LENGTH,
    ' Skill 描述',
  )
  const whenToUse =
    raw.whenToUse === undefined
      ? undefined
      : readCheckedText(raw.whenToUse, DESKTOP_SKILL_WHEN_TO_USE_MAX_LENGTH, ' Skill 使用说明')
  if (typeof raw.modelInvocable !== 'boolean') {
    throwInvalidCapability(' Skill 调用标记')
  }
  return {
    name,
    description,
    ...(whenToUse === undefined ? {} : { whenToUse }),
    modelInvocable: raw.modelInvocable,
  }
}

function parseSearchItem(raw: unknown): DesktopSessionSearchItem {
  if (!isRecord(raw)) throwInvalidCapability(' Session 搜索项')
  const snippet = readCheckedText(
    raw.snippet,
    DESKTOP_SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS * 2,
    ' Session 搜索摘要',
    true,
  )
  if (
    snippet.includes('\0') ||
    Array.from(snippet).length > DESKTOP_SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS
  ) {
    throwInvalidCapability(' Session 搜索摘要')
  }
  return {
    sessionId: readSessionId(raw.sessionId, ' Session 搜索项'),
    snippet,
  }
}

/**
 * 严格解析 `session/rename` 的标题与对应事件序号。
 * @throws 输入结构、标题文本或非负事件序号不合法时抛出中文错误。
 */
export function parseDesktopSessionRenameResult(input: unknown): DesktopSessionRenameResult {
  if (
    !isRecord(input) ||
    typeof input.seq !== 'number' ||
    !Number.isSafeInteger(input.seq) ||
    input.seq < 0
  ) {
    throwInvalidCapability(' Session 重命名结果')
  }
  return {
    title: readCheckedText(input.title, DESKTOP_SESSION_TITLE_MAX_LENGTH, ' Session 标题'),
    seq: input.seq,
  }
}

/**
 * 严格解析 `session/fork` 返回的子会话身份与工作区附加失败标志。
 * @throws 输入结构、子会话标识或布尔标志类型不合法时抛出中文错误。
 */
export function parseDesktopSessionForkResult(input: unknown): DesktopSessionForkResult {
  if (
    !isRecord(input) ||
    (input.workspaceAttachFailed !== undefined && typeof input.workspaceAttachFailed !== 'boolean')
  ) {
    throwInvalidCapability(' Session 分叉结果')
  }
  return {
    sessionId: readSessionId(input.sessionId, ' Session 分叉结果'),
    workspaceAttachFailed: input.workspaceAttachFailed === true,
  }
}

/**
 * 清洗用户输入的会话检索关键词：剔除 NUL 字符，并在不截断 UTF-16 代理对的前提下截断至协议上限。
 */
export function sanitizeDesktopSessionSearchQuery(value: string): string {
  const cleaned = value.replaceAll('\0', '')
  if (cleaned.length <= DESKTOP_SESSION_SEARCH_QUERY_MAX_LENGTH) return cleaned
  let cut = DESKTOP_SESSION_SEARCH_QUERY_MAX_LENGTH
  const leading = cleaned.charCodeAt(cut - 1)
  const trailing = cleaned.charCodeAt(cut)
  // 避免从高代理与低代理之间切开导致孤立代理码元。
  if (leading >= 0xd800 && leading <= 0xdbff && trailing >= 0xdc00 && trailing <= 0xdfff) {
    cut -= 1
  }
  return cleaned.slice(0, cut)
}

/**
 * 严格解析 `session/search` 返回的有界内容命中列表，要求会话标识去重且摘要长度受控。
 * @throws 结果结构、条目上限、摘要码点数或重复会话标识校验失败时抛出中文错误。
 */
export function parseDesktopSessionSearchResult(input: unknown): DesktopSessionSearchResult {
  if (
    !isRecord(input) ||
    !Array.isArray(input.items) ||
    input.items.length > DESKTOP_SESSION_SEARCH_RESULT_LIMIT ||
    typeof input.hasMore !== 'boolean'
  ) {
    throwInvalidCapability(' Session 搜索结果')
  }
  const items = input.items.map(parseSearchItem)
  const seenSessions = new Set<string>()
  for (const item of items) {
    if (seenSessions.has(item.sessionId)) {
      throwInvalidCapability(' Session 搜索结果')
    }
    seenSessions.add(item.sessionId)
  }
  return { items, hasMore: input.hasMore }
}

/**
 * 严格解析 `commands/list` 响应，剥离内部字段并强制命令名合法且唯一。
 * @throws 目录超限、命令描述不合法或名称重复时抛出中文错误。
 */
export function parseDesktopCommandList(input: unknown): readonly DesktopCommandDescriptor[] {
  if (!Array.isArray(input) || input.length > DESKTOP_COMMAND_DIRECTORY_MAX_ITEMS) {
    throwInvalidCapability('命令目录')
  }
  const commands = input.map(parseCommandItem)
  assertUniqueNames(commands, '命令目录')
  return commands
}

/**
 * 严格解析 `skills/list` 响应，仅投影前端展示字段并强制 Skill 名称合法且唯一。
 * @throws 目录结构、条目上限或名称唯一性校验失败时抛出中文错误。
 */
export function parseDesktopSkillList(input: unknown): readonly DesktopSkillDescriptor[] {
  if (
    !isRecord(input) ||
    !Array.isArray(input.skills) ||
    input.skills.length > DESKTOP_COMMAND_DIRECTORY_MAX_ITEMS
  ) {
    throwInvalidCapability(' Skill 目录')
  }
  const skills = input.skills.map(parseSkillItem)
  assertUniqueNames(skills, ' Skill 目录')
  return skills
}

/**
 * 严格解析 `commands/execute` 的执行响应；`undefined` 表示未匹配到可执行命令。
 * @throws 响应结构、执行标识、状态分支或源事件序号不合法时抛出中文错误。
 */
export function parseDesktopCommandExecutionResult(
  input: unknown,
): DesktopCommandExecutionResult | undefined {
  if (input === undefined) return undefined
  if (!isRecord(input) || !isRecord(input.result)) {
    throwInvalidCapability('命令执行结果')
  }
  const commandId = readCheckedText(input.commandId, DESKTOP_SESSION_ID_MAX_LENGTH, '命令执行 ID')
  const { result } = input

  if (result.kind === 'success') {
    const text =
      result.text === undefined
        ? undefined
        : readCheckedText(result.text, DESKTOP_COMMAND_RESULT_TEXT_MAX_LENGTH, '命令成功文本', true)
    const seq = result.sourceEventSeq
    if (seq !== undefined && (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0)) {
      throwInvalidCapability('命令源事件序号')
    }
    return {
      commandId,
      result: {
        kind: 'success',
        ...(text === undefined ? {} : { text }),
        ...(seq === undefined ? {} : { sourceEventSeq: seq }),
      },
    }
  }

  if (result.kind === 'error') {
    return {
      commandId,
      result: {
        kind: 'error',
        text: readCheckedText(result.text, DESKTOP_COMMAND_RESULT_TEXT_MAX_LENGTH, '命令错误文本'),
      },
    }
  }

  throwInvalidCapability('命令执行结果')
}

/**
 * 校验并收窄 `command/run` 会话事件的数据字段；不合法或非用户来源时返回 null。
 */
export function parseDesktopCommandRunEventData(input: unknown): DesktopCommandRunEventData | null {
  if (!isRecord(input) || !isRecord(input.source) || input.source.kind !== 'user') return null
  try {
    const args =
      input.args === undefined
        ? undefined
        : readCheckedUtf8Text(input.args, DESKTOP_COMMAND_LINE_MAX_BYTES, '命令事件参数', true)
    return {
      commandId: readCheckedText(input.commandId, DESKTOP_SESSION_ID_MAX_LENGTH, '命令事件 ID'),
      name: readCommandName(input.name, '命令事件名称'),
      ...(args === undefined ? {} : { args }),
      source: { kind: 'user' },
    }
  } catch {
    return null
  }
}

/**
 * 校验并收窄 `command/done` 会话事件的数据字段；要求成功分支的 `sourceEventSeq` 严格早于当前事件序号。
 */
export function parseDesktopCommandDoneEventData(
  input: unknown,
  eventSeq: number,
): DesktopCommandDoneEventData | null {
  if (!isRecord(input)) return null
  try {
    const commandId = readCheckedText(input.commandId, DESKTOP_SESSION_ID_MAX_LENGTH, '命令事件 ID')
    const text =
      input.text === undefined
        ? undefined
        : readCheckedText(input.text, DESKTOP_COMMAND_RESULT_TEXT_MAX_LENGTH, '命令事件文本', true)

    if (input.kind === 'error') {
      if (input.sourceEventSeq !== undefined) return null
      return {
        commandId,
        kind: 'error',
        ...(text === undefined ? {} : { text }),
      }
    }

    if (input.kind !== 'success') return null
    const seq = input.sourceEventSeq
    if (
      seq !== undefined &&
      (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0 || seq >= eventSeq)
    ) {
      return null
    }
    return {
      commandId,
      kind: 'success',
      ...(text === undefined ? {} : { text }),
      ...(seq === undefined ? {} : { sourceEventSeq: seq }),
    }
  } catch {
    return null
  }
}

/**
 * 解析完整提交的斜杠命令或 Skill 调用，提取小写命令名并原样保留整行参数空白。
 */
export function parseDesktopSlashInvocation(input: unknown): DesktopSlashInvocation | null {
  if (typeof input !== 'string') return null
  const match = SLASH_INVOCATION_PATTERN.exec(input)
  const name = match?.[1]
  if (name === undefined || name.length > DESKTOP_COMMAND_NAME_MAX_LENGTH) return null
  return { name, line: input }
}

/**
 * 校验完整 Host 斜杠命令行：要求符合命令名规则且 UTF-8 字节长度不超过上限，保留原始输入文本。
 */
export function parseDesktopSlashCommandLine(input: unknown): string | null {
  const invocation = parseDesktopSlashInvocation(input)
  if (invocation === null || !COMMAND_NAME_PATTERN.test(invocation.name)) return null
  if (utf8Encoder.encode(invocation.line).byteLength > DESKTOP_COMMAND_LINE_MAX_BYTES) return null
  return invocation.line
}
