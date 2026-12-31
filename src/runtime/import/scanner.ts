/**
 * DSH 来源数据目录的只读快照扫描器。
 * 运行在 Electron 主进程导入流程中；按确定顺序校验会话日志、附件、工作区、设置与凭据索引，
 * 生成内容指纹与问题报告，绝不修改来源文件也不持有持久句柄。
 */

import { realpath as fsRealpath } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { zstdDecompress } from 'node:zlib'
import {
  SESSION_LOG_GENERATION,
  sessionDirectorySegment,
  sessionProjectDirectoryKey,
} from '../../shared/session-paths.ts'
import { isRecord } from '../../shared/validation.ts'
import {
  DEFAULT_SETTINGS_NAMESPACES,
  MAX_LOG_BYTES,
  type DshImportIssue,
  type DshImportOptions,
  type DshImportPreview,
  type DshImportSession,
  type ImportSnapshot,
} from './contracts.ts'
import {
  collectAttachmentPaths,
  isInsideRoot,
  listDirectoryNames,
  parseCredentialEntries,
  parseWorkspaceDocument,
  parseYamlRecord,
  readOptionalFile,
  runSequential,
  sha256Hex,
  stripInlineSecrets,
} from './parsers.ts'

const resolveRealPath = promisify(fsRealpath.native)
const decompressZstd = promisify(zstdDecompress)
const HEX_DIGEST_SEGMENT = /^[a-f0-9]{64}$/u

interface SessionGenerationFile {
  readonly name: string
  readonly version: number
  readonly compressed: boolean
}

interface ScanContext {
  readonly options: DshImportOptions
  readonly source: string
  readonly state: ImportSnapshot
  recordIssue(
    code: string,
    filePath: string,
    message: string,
    severity?: DshImportIssue['severity'],
  ): void
  readAndTrack(relativePath: string): Promise<Buffer | undefined>
}

function parseGenerationCandidates(files: readonly string[]): SessionGenerationFile[] {
  return files
    .flatMap(name => {
      const match = SESSION_LOG_GENERATION.exec(name)
      return match ? [{ name, version: Number(match[1] ?? 0), compressed: Boolean(match[2]) }] : []
    })
    .toSorted((a, b) => b.version - a.version)
}

async function decodeAndVerifySession(
  context: ScanContext,
  params: {
    readonly project: string
    readonly session: string
    readonly selected: SessionGenerationFile
    readonly sessionRelPath: string
  },
): Promise<void> {
  const { project, session, selected, sessionRelPath } = params
  const { options, state } = context
  const bytes = await context.readAndTrack(sessionRelPath)
  if (bytes === undefined) throw new Error('来源会话在读取期间消失。')
  if (selected.version > options.sessionFormat.currentVersion) {
    context.recordIssue(
      'session-version',
      sessionRelPath,
      `会话格式 v${String(selected.version)} 高于当前支持的 v${String(options.sessionFormat.currentVersion)}。`,
    )
    return
  }
  const plaintext = selected.compressed
    ? await decompressZstd(bytes, { maxOutputLength: MAX_LOG_BYTES })
    : bytes
  if (plaintext.length === 0 || plaintext.at(-1) !== 10) {
    throw new Error('会话日志末尾不完整。')
  }
  const lines = new TextDecoder('utf-8', { fatal: true }).decode(plaintext).trimEnd().split('\n')
  const header: unknown = JSON.parse(lines[0]!)
  if (!isRecord(header) || header.version !== selected.version) {
    throw new Error('会话头与物理版本不一致。')
  }
  const restore = options.sessionFormat.createRestore(header, {
    recovery: 'strict',
    validation: 'current',
  })
  for (const line of lines.slice(1)) {
    options.signal?.throwIfAborted()
    const event: unknown = JSON.parse(line)
    restore.decodeRow(event)
    collectAttachmentPaths(event, state.attachments)
  }
  restore.finish()

  const { id, cwd, parentSession } = restore.header
  if (sessionDirectorySegment(id) !== session || sessionProjectDirectoryKey(cwd) !== project) {
    throw new Error('会话 ID、项目路径与物理目录不一致。')
  }
  if (state.sessions.has(id)) {
    throw new Error('来源目录存在重复会话 ID。')
  }
  const info: DshImportSession = {
    id,
    ...(cwd === undefined ? {} : { cwd }),
    ...(parentSession === undefined ? {} : { parentSession }),
    generation: selected.version,
    sourcePath: sessionRelPath,
    digest: sha256Hex(plaintext),
  }
  state.sessions.set(id, { info })
  state.preview.sessions.push(info)
}

async function inspectSessionDirectory(
  context: ScanContext,
  project: string,
  session: string,
): Promise<void> {
  const sessionPath = join(context.source, 'sessions', project, session)
  if (!(await lstat(sessionPath)).isDirectory()) {
    context.recordIssue(
      'session-layout',
      `sessions/${project}/${session}`,
      '不支持旧式平铺会话布局或符号链接。',
    )
    return
  }
  const sessionFiles = await listDirectoryNames(sessionPath)
  const candidates = parseGenerationCandidates(sessionFiles)
  if (candidates.length === 0) {
    const hasLegacyJsonl = sessionFiles.some(
      name => name.startsWith('session') && name.includes('.jsonl'),
    )
    if (hasLegacyJsonl) {
      context.recordIssue(
        'session-layout',
        `sessions/${project}/${session}`,
        '会话文件名称不属于受支持的 generation 格式。',
      )
    }
    return
  }
  const selected = candidates[0]!
  const sessionRelPath = `sessions/${project}/${session}/${selected.name}`
  if (candidates.some(item => item.compressed !== selected.compressed)) {
    context.recordIssue(
      'session-encoding',
      sessionRelPath,
      '同一会话混用了 JSONL 和 Zstandard 编码。',
    )
    return
  }
  try {
    await decodeAndVerifySession(context, { project, session, selected, sessionRelPath })
  } catch {
    context.options.signal?.throwIfAborted()
    context.recordIssue(
      'session-corrupt',
      sessionRelPath,
      '会话未通过完整性、格式或关系校验；不会修复或截断来源日志。',
    )
  }
}

async function scanSessionsTree(context: ScanContext): Promise<void> {
  const projects = (await listDirectoryNames(join(context.source, 'sessions'))).toSorted()
  await runSequential(projects, async project => {
    const projectPath = join(context.source, 'sessions', project)
    if (!(await lstat(projectPath)).isDirectory()) {
      context.recordIssue(
        'session-layout',
        `sessions/${project}`,
        '会话根目录中存在不支持的文件或链接。',
      )
      return
    }
    const sessions = (await listDirectoryNames(projectPath)).toSorted()
    await runSequential(sessions, session => inspectSessionDirectory(context, project, session))
  })

  for (const session of context.state.preview.sessions) {
    if (session.parentSession && !context.state.sessions.has(session.parentSession)) {
      context.recordIssue(
        'missing-parent',
        session.sourcePath,
        `父会话 ${session.parentSession} 不在本次来源中。`,
        'warning',
      )
    }
  }
}

async function scanAttachments(context: ScanContext): Promise<void> {
  await runSequential([...context.state.attachments], async attachmentPath => {
    try {
      const bytes = await context.readAndTrack(attachmentPath)
      const expected = attachmentPath.split('/').find(part => HEX_DIGEST_SEGMENT.test(part))
      if (bytes === undefined || sha256Hex(bytes) !== expected) {
        context.recordIssue(
          'missing-attachment',
          attachmentPath,
          '附件缺失或摘要不匹配，导入后将显示为不可用。',
          'warning',
        )
        return
      }
      context.state.preview.attachmentCount += 1
    } catch {
      context.recordIssue(
        'missing-attachment',
        attachmentPath,
        '附件无法读取，导入后将显示为不可用。',
        'warning',
      )
    }
  })
}

async function scanWorkspaceRegistry(context: ScanContext): Promise<void> {
  try {
    const bytes = await context.readAndTrack('storages/workspace.json')
    if (bytes === undefined) {
      if (context.state.sessions.size > 0) {
        context.recordIssue(
          'workspace-bootstrap',
          'storages/workspace.json',
          '来源没有项目注册表；启动后会按会话头中的工作目录补齐项目。',
          'warning',
        )
      }
      return
    }
    const workspace = parseWorkspaceDocument(bytes)
    context.state.workspace = workspace
    context.state.preview.projects = workspace.global.workspaceIds.map(id => {
      const record = workspace.tables.workspaces[id]!
      return { id, title: record.title, path: record.path, sessions: record.sessionIds.length }
    })
    for (const item of Object.values(workspace.tables.workspaces)) {
      for (const sessionId of item.sessionIds) {
        if (!context.state.sessions.has(sessionId)) {
          context.recordIssue(
            'missing-session',
            'storages/workspace.json',
            `项目引用了缺失会话 ${sessionId}。`,
            'warning',
          )
        }
      }
    }
  } catch {
    context.recordIssue(
      'workspace-invalid',
      'storages/workspace.json',
      '项目存储不是受支持的完整 v2 记录。',
    )
  }
}

async function scanSettingsDocument(context: ScanContext): Promise<void> {
  try {
    const bytes = await context.readAndTrack('settings.yaml')
    if (bytes === undefined) return
    const allowed = new Set(
      context.options.supportedSettingsNamespaces ?? DEFAULT_SETTINGS_NAMESPACES,
    )
    for (const [namespace, section] of Object.entries(parseYamlRecord(bytes))) {
      if (!allowed.has(namespace)) {
        context.recordIssue(
          'settings-skipped',
          'settings.yaml',
          `设置 ${namespace} 不在当前可导入范围内。`,
          'warning',
        )
        continue
      }
      if (!isRecord(section)) throw new Error('设置项不是对象。')
      const sanitized = stripInlineSecrets(section)
      if (JSON.stringify(sanitized) !== JSON.stringify(section)) {
        context.recordIssue(
          'settings-secret',
          'settings.yaml',
          `设置 ${namespace} 中的内联密钥未导入；请通过凭据界面重新配置。`,
          'warning',
        )
      }
      context.state.settings[namespace] = sanitized
      context.state.preview.settingsNamespaces.push(namespace)
    }
  } catch {
    context.recordIssue('settings-invalid', 'settings.yaml', '设置文档格式不受支持。')
  }
}

async function scanCredentialsIndex(context: ScanContext): Promise<void> {
  try {
    const bytes = await context.readAndTrack('.credentials.yaml')
    if (bytes !== undefined) {
      context.state.preview.credentialNames = [...parseCredentialEntries(bytes).keys()]
    }
  } catch {
    context.recordIssue(
      'credentials-invalid',
      '.credentials.yaml',
      '凭据格式不受支持；数据导入不会复制凭据文件。',
      'warning',
    )
  }
}

/**
 * 扫描并校验 DSH 来源目录中的全部可导入资源，返回包含文件摘要指纹与完整快照的内部结果。
 * @throws 来源或目标目录不是绝对路径、两者路径重叠或扫描被外部取消时抛出中文错误。
 */
export async function scanImportSource(options: DshImportOptions): Promise<ImportSnapshot> {
  options.signal?.throwIfAborted()
  if (!isAbsolute(options.sourceHome) || !isAbsolute(options.mydshHome)) {
    throw new Error('导入来源和 MyDSH 目录必须是绝对路径。')
  }
  const source = await resolveRealPath(options.sourceHome)
  const target = resolve(options.mydshHome)
  if (isInsideRoot(source, target) || isInsideRoot(target, source)) {
    throw new Error('导入来源不能与 MyDSH 目录重叠。')
  }

  const preview: DshImportPreview = {
    sourceHome: source,
    fingerprint: '',
    sessions: [],
    projects: [],
    settingsNamespaces: [],
    credentialNames: [],
    attachmentCount: 0,
    issues: [],
  }
  const state: ImportSnapshot = {
    preview,
    files: new Map(),
    sessions: new Map(),
    attachments: new Set(),
    settings: {},
  }
  const context: ScanContext = {
    options,
    source,
    state,
    recordIssue(code, filePath, message, severity = 'error') {
      preview.issues.push({ code, path: filePath, message, severity })
    },
    async readAndTrack(relativePath) {
      options.signal?.throwIfAborted()
      const bytes = await readOptionalFile(source, relativePath)
      if (bytes !== undefined) state.files.set(relativePath, sha256Hex(bytes))
      return bytes
    },
  }

  await scanSessionsTree(context)
  await scanAttachments(context)
  await scanWorkspaceRegistry(context)
  await scanSettingsDocument(context)
  await scanCredentialsIndex(context)

  const sortedDigests = [...state.files.entries()].toSorted(([a], [b]) => a.localeCompare(b))
  preview.fingerprint = sha256Hex(JSON.stringify(sortedDigests))
  return state
}
