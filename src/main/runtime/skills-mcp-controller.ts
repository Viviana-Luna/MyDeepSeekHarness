/**
 * 主进程 Skills 与 MCP 管理动作校验与分发控制器：
 * 复核前端传入的字段白名单、路径合法性、敏感凭据隔离与长度上限后转发至后台 `mydshSkills` / `mydshMcpRemote`，
 * 并负责受控原生文件夹选择器（含弹窗后发送方复核）与受管 Skill 目录打开动作；严禁记录或回传任何凭据明文。
 */
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { dialog, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import {
  isSensitiveMcpFieldKey,
  type McpServerSaveInput,
  type McpTransport,
} from '../../shared/skills-mcp.ts'
import { asRecord } from '../../shared/validation.ts'
import {
  assertSafeAttachedFolderPath,
  isUncOrDevicePath,
} from '../attachments/chat-asset-security.ts'
import type { MydshRuntimeSupervisor } from './runtime-supervisor.ts'

const MAX_PATH_LEN = 4_096
const MAX_STRING_LEN = 65_536
const SERVER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/u
const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u
const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'prototype', 'constructor'])
const HTTP_HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u
const activeSkillFolderDialogs = new WeakSet<BrowserWindow>()

interface SupervisorRpcResult {
  readonly ok: boolean
  readonly value?: unknown
  readonly error?: { readonly message?: string }
}

function assertAllowedKeys(record: Record<string, unknown>, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed)
  for (const key of Object.keys(record)) {
    if (!allowedSet.has(key)) throw new Error(`操作包含不支持的字段：${key}`)
  }
}

function parseOptionalAbsolutePath(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (
    typeof value !== 'string' ||
    value.length > MAX_PATH_LEN ||
    value.includes('\0') ||
    isUncOrDevicePath(value) ||
    !isAbsolute(value)
  ) {
    throw new Error(`${label}必须是有效的本机绝对路径`)
  }
  return value
}

function parseRequiredAbsolutePath(value: unknown, label: string): string {
  const parsed = parseOptionalAbsolutePath(value, label)
  if (!parsed) throw new Error(`缺少有效的${label}`)
  return parsed
}

function assertSafeLocalDirectory(rawPath: string, supervisor: MydshRuntimeSupervisor): string {
  const mydshHome =
    supervisor.installed?.mydshHome ?? process.env.MYDSH_HOME ?? join(homedir(), '.mydsh')
  let canonical: string
  try {
    canonical = realpathSync.native(resolve(rawPath))
  } catch {
    canonical = resolve(rawPath)
  }
  assertSafeAttachedFolderPath(canonical, mydshHome)
  return canonical
}

function hasHeaderControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (
      code === 0x0d ||
      code === 0x0a ||
      code === 0x00 ||
      (code < 0x20 && code !== 0x09) ||
      code === 0x7f
    ) {
      return true
    }
  }
  return false
}

function parseStringRecord(
  value: unknown,
  label: string,
  options?: { readonly maxEntries?: number; readonly httpHeader?: boolean },
): Record<string, string> | undefined {
  if (value === undefined) return undefined
  const record = asRecord(value)
  if (!record) throw new Error(`${label}必须是键值对象`)
  const entries = Object.entries(record)
  const maxEntries = options?.maxEntries ?? 64
  if (entries.length > maxEntries) throw new Error(`${label}条目数超过上限`)
  const out: Record<string, string> = {}
  for (const [key, item] of entries) {
    const cleanKey = key.trim()
    if (
      !cleanKey ||
      cleanKey.length > 256 ||
      FORBIDDEN_RECORD_KEYS.has(cleanKey) ||
      cleanKey.includes('\0') ||
      typeof item !== 'string' ||
      item.length > MAX_STRING_LEN ||
      item.includes('\0')
    ) {
      throw new Error(`${label}包含无效键名或取值`)
    }
    if (options?.httpHeader) {
      if (!HTTP_HEADER_NAME_PATTERN.test(cleanKey) || hasHeaderControlChars(item)) {
        throw new Error(`${label}包含非法 HTTP 请求头名称或控制字符`)
      }
    }
    out[cleanKey] = item
  }
  return out
}

function parseStringArray(
  value: unknown,
  label: string,
  maxItems = 64,
): readonly string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > maxItems) {
    throw new Error(`${label}必须是长度不超过 ${String(maxItems)} 的字符串数组`)
  }
  for (const item of value) {
    if (typeof item !== 'string' || item.length > 4_096 || item.includes('\0')) {
      throw new Error(`${label}包含无效条目`)
    }
  }
  return value as readonly string[]
}

function parseOptionalCommand(raw: unknown): string | undefined {
  if (raw === undefined) return undefined
  if (
    typeof raw !== 'string' ||
    raw.length > 512 ||
    raw.includes('\0') ||
    raw.includes('\r') ||
    raw.includes('\n')
  ) {
    throw new Error('MCP 启动命令无效或包含非法控制字符')
  }
  return raw.trim()
}

function parseOptionalHttpUrl(raw: unknown): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string' || raw.length > 2_048 || raw.includes('\0')) {
    throw new Error('MCP 服务 URL 无效')
  }
  const trimmed = raw.trim()
  if (!trimmed) return ''
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('MCP 服务 URL 格式无效')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('MCP 服务 URL 仅支持 http:// 或 https:// 协议')
  }
  if (parsed.username || parsed.password) {
    throw new Error('MCP 服务 URL 不允许内嵌用户名或密码，请通过敏感请求头配置')
  }
  return parsed.toString()
}

function promoteSensitiveFields(
  plain: Record<string, string> | undefined,
  secret: Record<string, string> | undefined,
): {
  readonly plain?: Record<string, string>
  readonly secret?: Record<string, string>
} {
  if (!plain && !secret) return {}
  const nextPlain: Record<string, string> = {}
  const nextSecret: Record<string, string> = { ...secret }
  if (plain) {
    for (const [key, value] of Object.entries(plain)) {
      if (isSensitiveMcpFieldKey(key)) {
        if (!Object.hasOwn(nextSecret, key)) nextSecret[key] = value
      } else {
        nextPlain[key] = value
      }
    }
  }
  return {
    ...(Object.keys(nextPlain).length > 0 ? { plain: nextPlain } : {}),
    ...(Object.keys(nextSecret).length > 0 ? { secret: nextSecret } : {}),
  }
}

function parseMcpSavePayload(payload: Record<string, unknown>): McpServerSaveInput {
  assertAllowedKeys(payload, [
    'id',
    'name',
    'enabled',
    'transport',
    'command',
    'args',
    'cwd',
    'env',
    'secretEnv',
    'removeSecretEnvKeys',
    'url',
    'headers',
    'secretHeaders',
    'removeSecretHeaderKeys',
  ])
  if (payload.id !== undefined) {
    if (typeof payload.id !== 'string' || !SERVER_ID_PATTERN.test(payload.id)) {
      throw new Error('MCP 服务标识格式无效')
    }
  }
  if (
    typeof payload.name !== 'string' ||
    payload.name.trim().length === 0 ||
    payload.name.length > 80
  ) {
    throw new Error('MCP 服务名称必须为 1 到 80 个字符')
  }
  if (typeof payload.enabled !== 'boolean') throw new Error('MCP 启用状态必须是布尔值')
  const transport = payload.transport
  if (transport !== 'stdio' && transport !== 'http' && transport !== 'sse') {
    throw new Error('不支持的 MCP 传输类型')
  }
  const command = parseOptionalCommand(payload.command)
  const url = parseOptionalHttpUrl(payload.url)
  if (transport === 'stdio' && !command) throw new Error('stdio 类型 MCP 服务必须填写启动命令')
  if (transport !== 'stdio' && !url) throw new Error('远程 MCP 服务必须填写有效的 HTTP(S) URL')
  const cwd = parseOptionalAbsolutePath(payload.cwd, 'MCP 工作目录')
  const args = parseStringArray(payload.args, 'MCP 启动参数', 64)
  const envPair = promoteSensitiveFields(
    parseStringRecord(payload.env, 'MCP 环境变量'),
    parseStringRecord(payload.secretEnv, 'MCP 敏感环境变量'),
  )
  const removeSecretEnvKeys = parseStringArray(payload.removeSecretEnvKeys, '移除的敏感环境变量')
  const headerPair = promoteSensitiveFields(
    parseStringRecord(payload.headers, 'MCP 请求头', { httpHeader: true }),
    parseStringRecord(payload.secretHeaders, 'MCP 敏感请求头', { httpHeader: true }),
  )
  const removeSecretHeaderKeys = parseStringArray(
    payload.removeSecretHeaderKeys,
    '移除的敏感请求头',
  )
  return {
    ...(typeof payload.id === 'string' ? { id: payload.id } : {}),
    name: payload.name.trim(),
    enabled: payload.enabled,
    transport: transport as McpTransport,
    ...(command ? { command } : {}),
    ...(args !== undefined ? { args } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(envPair.plain ? { env: envPair.plain } : {}),
    ...(envPair.secret ? { secretEnv: envPair.secret } : {}),
    ...(removeSecretEnvKeys !== undefined ? { removeSecretEnvKeys } : {}),
    ...(url ? { url } : {}),
    ...(headerPair.plain ? { headers: headerPair.plain } : {}),
    ...(headerPair.secret ? { secretHeaders: headerPair.secret } : {}),
    ...(removeSecretHeaderKeys !== undefined ? { removeSecretHeaderKeys } : {}),
  }
}

async function callRuntime(
  supervisor: MydshRuntimeSupervisor,
  endpoint: string,
  args: Record<string, unknown>,
  fallbackError: string,
): Promise<unknown> {
  // Typert @Remote 网关要求所有载荷包裹在单一 `args` 字段内。
  const result = (await supervisor.call(endpoint, { args })) as SupervisorRpcResult
  if (!result.ok) throw new Error(result.error?.message ?? fallbackError)
  return result.value
}

async function chooseSkillFolderDialog(input: {
  readonly payload: Record<string, unknown>
  readonly win: BrowserWindow
  readonly event?: IpcMainInvokeEvent
  readonly assertSender?: (event: IpcMainInvokeEvent) => void
}): Promise<string | null> {
  const { payload, win, event, assertSender } = input
  assertAllowedKeys(payload, [])
  if (win.isDestroyed()) throw new Error('MyDSH 窗口已经关闭')
  if (activeSkillFolderDialogs.has(win)) throw new Error('已有 Skill 文件夹选择对话框正在打开')
  activeSkillFolderDialogs.add(win)
  try {
    const picked = await dialog.showOpenDialog(win, {
      title: '选择本地 Skill 文件夹',
      buttonLabel: '导入 Skill',
      properties: ['openDirectory', 'dontAddToRecent'],
    })
    if (event && assertSender) assertSender(event)
    if (win.isDestroyed() || picked.canceled) return null
    return picked.filePaths[0] ?? null
  } finally {
    activeSkillFolderDialogs.delete(win)
  }
}

async function revealSkillDirectory(
  payload: Record<string, unknown>,
  supervisor: MydshRuntimeSupervisor,
): Promise<{ readonly revealed: true }> {
  assertAllowedKeys(payload, ['path', 'projectCwd'])
  const skillPath = parseRequiredAbsolutePath(payload.path, 'Skill 路径')
  const projectCwd = parseOptionalAbsolutePath(payload.projectCwd, '项目路径')
  if (projectCwd) assertSafeLocalDirectory(projectCwd, supervisor)
  const verified = await callRuntime(
    supervisor,
    'mydshSkills/resolveRevealPath',
    { skillPath, ...(projectCwd ? { projectCwd } : {}) },
    '校验 Skill 目录失败',
  )
  if (typeof verified !== 'string' || !isAbsolute(verified) || isUncOrDevicePath(verified)) {
    throw new Error('无法定位有效的 Skill 路径')
  }
  shell.showItemInFolder(verified)
  return { revealed: true }
}

async function handleSkillsOperation(input: {
  readonly operation: string
  readonly payload: Record<string, unknown>
  readonly win: BrowserWindow
  readonly supervisor: MydshRuntimeSupervisor
  readonly event?: IpcMainInvokeEvent
  readonly assertSender?: (event: IpcMainInvokeEvent) => void
}): Promise<unknown> {
  const { operation, payload, win, supervisor, event, assertSender } = input
  if (operation === 'mydshSkills.chooseFolder') {
    return chooseSkillFolderDialog({
      payload,
      win,
      ...(event ? { event } : {}),
      ...(assertSender ? { assertSender } : {}),
    })
  }
  if (operation === 'mydshSkills.list') {
    assertAllowedKeys(payload, ['projectCwd'])
    const projectCwd = parseOptionalAbsolutePath(payload.projectCwd, '项目路径')
    if (projectCwd) assertSafeLocalDirectory(projectCwd, supervisor)
    return callRuntime(
      supervisor,
      'mydshSkills/list',
      projectCwd ? { projectCwd } : {},
      '读取 Skills 列表失败',
    )
  }
  if (operation === 'mydshSkills.read') {
    assertAllowedKeys(payload, ['path', 'projectCwd'])
    const skillPath = parseRequiredAbsolutePath(payload.path, 'Skill 文件路径')
    const projectCwd = parseOptionalAbsolutePath(payload.projectCwd, '项目路径')
    if (projectCwd) assertSafeLocalDirectory(projectCwd, supervisor)
    return callRuntime(
      supervisor,
      'mydshSkills/read',
      { skillPath, ...(projectCwd ? { projectCwd } : {}) },
      '读取 Skill 文档失败',
    )
  }
  if (operation === 'mydshSkills.setEnabled') {
    assertAllowedKeys(payload, ['name', 'enabled'])
    if (typeof payload.name !== 'string' || !SKILL_NAME_PATTERN.test(payload.name)) {
      throw new Error('Skill 名称无效')
    }
    if (typeof payload.enabled !== 'boolean') throw new Error('Skill 启用状态必须是布尔值')
    return callRuntime(
      supervisor,
      'mydshSkills/setEnabled',
      { skillName: payload.name, enabled: payload.enabled },
      '切换 Skill 启用状态失败',
    )
  }
  if (operation === 'mydshSkills.importFolder') {
    assertAllowedKeys(payload, ['path'])
    const sourceDir = parseRequiredAbsolutePath(payload.path, 'Skill 文件夹路径')
    assertSafeLocalDirectory(sourceDir, supervisor)
    return callRuntime(
      supervisor,
      'mydshSkills/importFolder',
      { sourceDir },
      '导入本地 Skill 文件夹失败',
    )
  }
  if (operation === 'mydshSkills.revealDirectory') {
    return revealSkillDirectory(payload, supervisor)
  }
  throw new Error(`不支持的 Skills 管理操作：${operation}`)
}

async function handleMcpOperation(
  operation: string,
  payload: Record<string, unknown>,
  supervisor: MydshRuntimeSupervisor,
): Promise<unknown> {
  if (operation === 'mydshMcp.list') {
    assertAllowedKeys(payload, [])
    return callRuntime(supervisor, 'mydshMcpRemote/list', {}, '读取 MCP 服务列表失败')
  }
  if (operation === 'mydshMcp.save') {
    const input = parseMcpSavePayload(payload)
    return callRuntime(supervisor, 'mydshMcpRemote/save', { input }, '保存 MCP 服务配置失败')
  }
  if (operation === 'mydshMcp.remove') {
    assertAllowedKeys(payload, ['id'])
    if (typeof payload.id !== 'string' || !SERVER_ID_PATTERN.test(payload.id)) {
      throw new Error('MCP 服务标识无效')
    }
    return callRuntime(supervisor, 'mydshMcpRemote/remove', { id: payload.id }, '删除 MCP 服务失败')
  }
  if (operation === 'mydshMcp.setEnabled') {
    assertAllowedKeys(payload, ['id', 'enabled'])
    if (typeof payload.id !== 'string' || !SERVER_ID_PATTERN.test(payload.id)) {
      throw new Error('MCP 服务标识无效')
    }
    if (typeof payload.enabled !== 'boolean') throw new Error('MCP 启用状态必须是布尔值')
    return callRuntime(
      supervisor,
      'mydshMcpRemote/setEnabled',
      { id: payload.id, enabled: payload.enabled },
      '切换 MCP 服务状态失败',
    )
  }
  if (operation === 'mydshMcp.test') {
    assertAllowedKeys(payload, ['id'])
    if (typeof payload.id !== 'string' || !SERVER_ID_PATTERN.test(payload.id)) {
      throw new Error('MCP 服务标识无效')
    }
    return callRuntime(
      supervisor,
      'mydshMcpRemote/test',
      { id: payload.id },
      '测试 MCP 服务连接失败',
    )
  }
  throw new Error(`不支持的 MCP 管理操作：${operation}`)
}

/** 拦截并分发 `mydshSkills.*` 与 `mydshMcp.*` 特殊主进程动作。 */
export async function dispatchSkillsMcpHostOperation(input: {
  readonly operation: unknown
  readonly payload: unknown
  readonly window: BrowserWindow
  readonly supervisor: MydshRuntimeSupervisor
  readonly event?: IpcMainInvokeEvent
  readonly assertSender?: (event: IpcMainInvokeEvent) => void
}): Promise<{ readonly handled: true; readonly value: unknown } | { readonly handled: false }> {
  const { operation, payload, window: win, supervisor, event, assertSender } = input
  if (typeof operation !== 'string') return { handled: false }
  const isSkills =
    /^mydshSkills\.(list|read|setEnabled|importFolder|chooseFolder|revealDirectory)$/u.test(
      operation,
    )
  const isMcp = /^mydshMcp\.(list|save|remove|setEnabled|test)$/u.test(operation)
  if (!isSkills && !isMcp) return { handled: false }
  const parsed = asRecord(payload)
  if (!parsed) throw new Error('操作参数必须是对象')
  const value = isSkills
    ? await handleSkillsOperation({
        operation,
        payload: parsed,
        win,
        supervisor,
        ...(event ? { event } : {}),
        ...(assertSender ? { assertSender } : {}),
      })
    : await handleMcpOperation(operation, parsed, supervisor)
  return { handled: true, value }
}
