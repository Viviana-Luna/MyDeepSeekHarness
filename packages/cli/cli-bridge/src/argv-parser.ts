/**
 * 二级 CLI 命令行参数词法扫描与 Schema 类型物化器：将原始 argv 数组解析为帮助路由或工具调用载荷，
 * 支持 `--kebab-case`/`--snake_case` 选项名映射、布尔取反、`--json` 及标准输入流式字段绑定。
 * 无状态纯函数模块，不访问文件系统或网络。
 */
import { findCliDomain, resolveCliToolName, type CliToolSchema } from './catalog.ts'

/** CLI 解析输出：查看帮助文档或发起工具执行请求。 */
export type ParsedCliCommand =
  | {
      readonly kind: 'help'
      readonly domain?: string
      readonly action?: string
      readonly toolName?: string
    }
  | {
      readonly kind: 'invoke'
      readonly invocationLabel: string
      readonly toolName: string
      readonly rawFlags: ReadonlyMap<string, readonly string[]>
      readonly booleanNegations: ReadonlySet<string>
      readonly stdinField?: string
      readonly jsonText?: string
      readonly jsonFromStdin: boolean
    }

interface OptionScanState {
  helpRequested: boolean
  readonly rawFlags: Map<string, string[]>
  readonly booleanNegations: Set<string>
  stdinField?: string
  jsonText?: string
  jsonFromStdin: boolean
}

const HELP_KEYWORDS = new Set(['--help', '-h', 'help'])
const STDIN_CONFLICT_ERROR =
  '同一次调用只能指定一个标准输入来源（--json-stdin 或单个 --<字段名>-stdin）'
const NUMERIC_LITERAL_RE = /^-?\d+(?:\.\d+)?$/u

function normalizeFlagKey(flag: string): string {
  return flag.replaceAll('-', '_')
}

function pushFlagValue(flags: Map<string, string[]>, key: string, value: string): void {
  const existing = flags.get(key)
  if (existing) existing.push(value)
  else flags.set(key, [value])
}

function splitLongOption(token: string): { readonly name: string; readonly inlineValue?: string } {
  const body = token.slice(2)
  const separator = body.indexOf('=')
  const name = separator >= 0 ? body.slice(0, separator) : body
  const inlineValue = separator >= 0 ? body.slice(separator + 1) : undefined
  if (!name) throw new Error('命令行包含空的 "--" 参数名')
  return inlineValue === undefined ? { name } : { name, inlineValue }
}

function consumeSingleOption(
  tokens: readonly string[],
  index: number,
  state: OptionScanState,
): number {
  const token = tokens[index]!
  if (HELP_KEYWORDS.has(token)) {
    state.helpRequested = true
    return index + 1
  }
  if (!token.startsWith('--')) {
    throw new Error(`无法识别的位置参数 "${token}"；请使用 --参数名 传值，或加 --help 查看说明`)
  }
  const { name, inlineValue } = splitLongOption(token)
  if (name === 'json-stdin') {
    if (state.stdinField !== undefined || state.jsonFromStdin) {
      throw new Error(STDIN_CONFLICT_ERROR)
    }
    state.jsonFromStdin = true
    return index + 1
  }
  if (name.endsWith('-stdin') && name.length > '-stdin'.length) {
    if (state.jsonFromStdin || state.stdinField !== undefined) {
      throw new Error(STDIN_CONFLICT_ERROR)
    }
    state.stdinField = normalizeFlagKey(name.slice(0, -'-stdin'.length))
    return index + 1
  }
  if (name === 'json') {
    const candidate = inlineValue ?? tokens[index + 1]
    if (candidate === undefined) throw new Error('--json 需要紧跟 JSON 对象字符串')
    state.jsonText = candidate
    return inlineValue === undefined ? index + 2 : index + 1
  }
  if (name.startsWith('no-') && inlineValue === undefined && name.length > 3) {
    state.booleanNegations.add(normalizeFlagKey(name.slice(3)))
    return index + 1
  }
  const nextValue = inlineValue ?? tokens[index + 1]
  if (nextValue === undefined || (inlineValue === undefined && nextValue.startsWith('--'))) {
    pushFlagValue(state.rawFlags, normalizeFlagKey(name), 'true')
    return index + 1
  }
  pushFlagValue(state.rawFlags, normalizeFlagKey(name), nextValue)
  return inlineValue === undefined ? index + 2 : index + 1
}

function scanOptions(tokens: readonly string[]): OptionScanState {
  const state: OptionScanState = {
    helpRequested: false,
    rawFlags: new Map(),
    booleanNegations: new Set(),
    jsonFromStdin: false,
  }
  let cursor = 0
  while (cursor < tokens.length) {
    cursor = consumeSingleOption(tokens, cursor, state)
  }
  return state
}

function buildInvokeCommand(
  invocationLabel: string,
  toolName: string,
  state: OptionScanState,
): ParsedCliCommand {
  return {
    kind: 'invoke',
    invocationLabel,
    toolName,
    rawFlags: state.rawFlags,
    booleanNegations: state.booleanNegations,
    ...(state.stdinField === undefined ? {} : { stdinField: state.stdinField }),
    ...(state.jsonText === undefined ? {} : { jsonText: state.jsonText }),
    jsonFromStdin: state.jsonFromStdin,
  }
}

function parseHelpRoute(argv: readonly string[]): ParsedCliCommand {
  if (argv[0] !== 'help' || argv.length === 1) return { kind: 'help' }
  const subject = argv[1]!
  if (subject === 'call') {
    const toolName = argv[2]
    return toolName ? { kind: 'help', toolName } : { kind: 'help' }
  }
  if (!findCliDomain(subject)) {
    throw new Error(`未知领域 "${subject}"；请运行 mydsh --help 查看可用领域`)
  }
  const action = argv[2]
  if (!action) return { kind: 'help', domain: subject }
  const toolName = resolveCliToolName(subject, action)
  if (!toolName) {
    throw new Error(`领域 "${subject}" 下不存在子命令 "${action}"；请运行 mydsh ${subject} --help`)
  }
  return { kind: 'help', domain: subject, action, toolName }
}

/**
 * 解析不含可执行文件与脚本路径的 CLI 参数数组，识别帮助请求或受控工具调用。
 * @throws 未知领域、未知子命令或非法选项语法时抛出中文错误。
 */
export function parseCliArgv(argv: readonly string[]): ParsedCliCommand {
  if (argv.length === 0 || HELP_KEYWORDS.has(argv[0]!)) {
    return parseHelpRoute(argv)
  }

  if (argv[0] === 'call') {
    const toolName = argv[1]
    if (!toolName || HELP_KEYWORDS.has(toolName)) return { kind: 'help' }
    const scanned = scanOptions(argv.slice(2))
    if (scanned.helpRequested) return { kind: 'help', toolName }
    return buildInvokeCommand(`mydsh call ${toolName}`, toolName, scanned)
  }

  const domain = argv[0]!
  if (!findCliDomain(domain)) {
    throw new Error(`未知领域 "${domain}"；请运行 mydsh --help 查看可用领域`)
  }
  const action = argv[1]
  if (!action || HELP_KEYWORDS.has(action)) {
    return { kind: 'help', domain }
  }
  const toolName = resolveCliToolName(domain, action)
  if (!toolName) {
    throw new Error(`领域 "${domain}" 下不存在子命令 "${action}"；请运行 mydsh ${domain} --help`)
  }
  const scanned = scanOptions(argv.slice(2))
  if (scanned.helpRequested) {
    return { kind: 'help', domain, action, toolName }
  }
  return buildInvokeCommand(`mydsh ${domain} ${action}`, toolName, scanned)
}

function coerceBooleanValue(raw: string): boolean {
  if (raw === 'true' || raw === '1') return true
  if (raw === 'false' || raw === '0') return false
  throw new Error(`布尔参数值无效："${raw}"（应为 true 或 false）`)
}

function coerceIntegerValue(raw: string): number {
  if (raw.trim() === '') throw new Error('整数参数值不能为空')
  const parsed = Number(raw)
  if (!Number.isInteger(parsed)) throw new Error(`整数参数值无效："${raw}"`)
  return parsed
}

function coerceNumberValue(raw: string): number {
  if (raw.trim() === '') throw new Error('数值参数值不能为空')
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) throw new Error(`数值参数值无效："${raw}"`)
  return parsed
}

function coerceStructuredValue(raw: string, expected: 'array' | 'object'): unknown {
  try {
    return JSON.parse(raw) as unknown
  } catch {
    if (expected === 'array') return [raw]
    throw new Error(`对象参数需要合法 JSON 字符串，收到："${raw.slice(0, 80)}"`)
  }
}

function coerceUntypedValue(raw: string, propSchema: Record<string, unknown> | undefined): unknown {
  if (raw === 'null') return null
  if (raw === 'true') return true
  if (raw === 'false') return false
  if (NUMERIC_LITERAL_RE.test(raw) && Array.isArray(propSchema?.oneOf)) {
    const branches = propSchema.oneOf as Array<{ type?: string }>
    if (branches.some(item => item.type === 'integer' || item.type === 'number')) {
      return Number(raw)
    }
  }
  if (raw.startsWith('{') || raw.startsWith('[')) {
    try {
      return JSON.parse(raw) as unknown
    } catch {
      // 保留原始文本交由下游 JSON Schema 校验给出精确字段报错。
    }
  }
  return raw
}

function coerceValueBySchema(
  raw: string,
  propSchema: Record<string, unknown> | undefined,
): unknown {
  const declared = propSchema?.type
  if (declared === 'string') return raw
  if (declared === 'boolean') return coerceBooleanValue(raw)
  if (declared === 'integer') return coerceIntegerValue(raw)
  if (declared === 'number') return coerceNumberValue(raw)
  if (declared === 'array' || declared === 'object') return coerceStructuredValue(raw, declared)
  return coerceUntypedValue(raw, propSchema)
}

function resolvePropertyKey(
  normalizedKey: string,
  properties: Record<string, Record<string, unknown>>,
): string {
  if (normalizedKey in properties) return normalizedKey
  const camelCase = normalizedKey.replace(/_([a-z])/gu, (_match, char: string) =>
    char.toUpperCase(),
  )
  return camelCase in properties ? camelCase : normalizedKey
}

function parseBaseJsonObject(source: string | undefined): Record<string, unknown> {
  if (source === undefined) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(source)
  } catch (error) {
    throw new Error(
      `JSON 参数解析失败：${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('--json / --json-stdin 必须提供 JSON 对象（例如 {"key":"value"}）')
  }
  return { ...(parsed as Record<string, unknown>) }
}

/**
 * 结合目标工具的参数 Schema，将已解析的命令行选项与标准输入组装为工具入参对象。
 * 优先级由低到高依次为：`--json`/`--json-stdin` -> 具名标志与布尔取反 -> `--<field>-stdin`。
 * @throws JSON 解析失败或标量类型强转不合法时抛出中文错误。
 */
export function materializeToolArguments(
  command: Extract<ParsedCliCommand, { kind: 'invoke' }>,
  schema: CliToolSchema | undefined,
  stdinText: string,
): Record<string, unknown> {
  const rawParams = (schema?.parameters ?? {}) as {
    properties?: Record<string, Record<string, unknown>>
  }
  const properties = rawParams.properties ?? {}
  const jsonSource = command.jsonFromStdin ? stdinText.trim() : command.jsonText
  const materialized = parseBaseJsonObject(jsonSource)

  for (const [flagKey, values] of command.rawFlags.entries()) {
    const propKey = resolvePropertyKey(flagKey, properties)
    const propSchema = properties[propKey]
    if (propSchema?.type === 'array' && values.length > 1) {
      const itemSchema = propSchema.items as Record<string, unknown> | undefined
      materialized[propKey] = values.map(item => coerceValueBySchema(item, itemSchema))
    } else {
      materialized[propKey] = coerceValueBySchema(values[values.length - 1]!, propSchema)
    }
  }

  for (const negatedFlag of command.booleanNegations) {
    const propKey = resolvePropertyKey(negatedFlag, properties)
    materialized[propKey] = false
  }

  if (command.stdinField !== undefined) {
    const propKey = resolvePropertyKey(command.stdinField, properties)
    materialized[propKey] = stdinText
  }

  return materialized
}
