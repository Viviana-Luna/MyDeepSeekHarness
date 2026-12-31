/**
 * DSH 历史数据与凭据的一次性导入入口。
 * 运行在 Electron 主进程；仅只读访问来源目录并沿用原 Session ID、父子关系与存储格式。
 * 调用 `commitDshImport()` 或 `recoverDshImport()` 前必须先停止 MyDSH Runtime 并持有单实例锁；
 * 事务暂存目录由本模块在 `finally` 中回收，不遗留常驻句柄。
 */

import { realpath as fsRealpath } from 'node:fs'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { constants, zstdCompress, zstdDecompress } from 'node:zlib'
import { stringify } from 'yaml'
import { sessionDirectorySegment, sessionProjectDirectoryKey } from '../../shared/session-paths.ts'
import { isRecord } from '../../shared/validation.ts'
import {
  MAX_LOG_BYTES,
  type DshImportOptions,
  type DshImportPreview,
  type DshImportResult,
  type ImportLedger,
  type ImportSnapshot,
} from './contracts.ts'
import {
  listDirectoryNames,
  mergeWorkspaceDocuments,
  normalizeImportPath,
  parseCredentialEntries,
  parseWorkspaceDocument,
  parseYamlRecord,
  pathExists,
  readOptionalFile,
  readSafeFile,
  runSequential,
  sha256Hex,
} from './parsers.ts'
import { scanImportSource } from './scanner.ts'
import {
  commitStagingDirectories,
  prepareStagingCopies,
  recoverAllImportTransactions,
  recoverStagingDirectory,
} from './transaction.ts'

export type {
  DshImportIssue,
  DshImportOptions,
  DshImportPreview,
  DshImportResult,
  DshImportSession,
  SessionImportCatalog,
} from './contracts.ts'

const resolveRealPath = promisify(fsRealpath.native)
const compressZstd = promisify(zstdCompress)
const decompressZstd = promisify(zstdDecompress)

async function loadImportLedger(candidateData: string): Promise<ImportLedger> {
  const bytes = await readOptionalFile(candidateData, '.mydsh-imports.json')
  if (bytes === undefined) return { version: 1, sources: {} }
  const ledger = JSON.parse(bytes.toString('utf8')) as ImportLedger
  if (ledger.version !== 1 || !isRecord(ledger.sources)) {
    throw new Error('MyDSH 导入记录格式不受支持。')
  }
  return ledger
}

async function assertSessionIdAvailable(candidateData: string, sessionId: string): Promise<void> {
  const segment = sessionDirectorySegment(sessionId)
  const projectDirs = await listDirectoryNames(join(candidateData, 'sessions'))
  // 会话 ID 在整个 sessions 根目录必须唯一，需跨全部项目目录排查冲突。
  await runSequential(projectDirs, async project => {
    if (await pathExists(join(candidateData, 'sessions', project, segment))) {
      throw new Error(`MyDSH 已有同名会话 ${sessionId}，导入不会覆盖或重新编号。`)
    }
  })
}

async function encodeMultiFrameZstd(plaintext: Buffer, signal?: AbortSignal): Promise<Buffer> {
  const lines = plaintext.toString('utf8').trimEnd().split('\n')
  const frames: Buffer[] = []
  // 头帧必须恰好为单行，且按行独立分帧以保留源后端的多帧崩溃恢复边界。
  await runSequential(lines, async line => {
    signal?.throwIfAborted()
    const frame = await compressZstd(`${line}\n`, {
      params: { [constants.ZSTD_c_checksumFlag]: 1 },
    })
    frames.push(frame)
  })
  return Buffer.concat(frames)
}

async function stageSessionLogs(options: {
  readonly state: ImportSnapshot
  readonly candidateData: string
  readonly mappings: Record<string, { digest: string; targetId: string }>
  readonly result: DshImportResult
  readonly signal?: AbortSignal | undefined
}): Promise<void> {
  const { state, candidateData, mappings, result, signal } = options
  await runSequential([...state.sessions.entries()], async ([id, session]) => {
    signal?.throwIfAborted()
    const saved = mappings[id]
    if (saved !== undefined) {
      if (saved.digest !== session.info.digest) {
        throw new Error(`已导入的来源会话 ${id} 后来发生变化；请保留现有会话并单独处理冲突。`)
      }
      result.skippedSessions += 1
      result.sessionMapping[id] = saved.targetId
      return
    }
    await assertSessionIdAvailable(candidateData, id)
    const sourceBytes = await readSafeFile(state.preview.sourceHome, session.info.sourcePath)
    if (sha256Hex(sourceBytes) !== state.files.get(session.info.sourcePath)) {
      throw new Error('来源会话在导入期间发生变化。')
    }
    const plaintext = session.info.sourcePath.endsWith('.zstd')
      ? await decompressZstd(sourceBytes, { maxOutputLength: MAX_LOG_BYTES })
      : sourceBytes
    const encoded = await encodeMultiFrameZstd(plaintext, signal)
    const sessionDir = `sessions/${sessionProjectDirectoryKey(session.info.cwd)}/${sessionDirectorySegment(id)}`
    const versionSuffix = session.info.generation ? `.v${String(session.info.generation)}` : ''
    const fileName = `session${versionSuffix}.jsonl.zstd`
    await mkdir(join(candidateData, sessionDir), { recursive: true, mode: 0o700 })
    await writeFile(join(candidateData, sessionDir, fileName), encoded, { mode: 0o600 })
    mappings[id] = { digest: session.info.digest, targetId: id }
    result.sessionMapping[id] = id
    result.importedSessions += 1
  })
}

async function stageAttachments(state: ImportSnapshot, candidateData: string): Promise<void> {
  const erroredPaths = new Set(state.preview.issues.map(issue => issue.path))
  await runSequential([...state.attachments], async attachmentPath => {
    const expected = state.files.get(attachmentPath)
    if (expected === undefined || erroredPaths.has(attachmentPath)) return
    const bytes = await readSafeFile(state.preview.sourceHome, attachmentPath)
    if (sha256Hex(bytes) !== expected) {
      throw new Error('来源附件在导入期间发生变化。')
    }
    const existing = await readOptionalFile(candidateData, attachmentPath)
    if (existing !== undefined) {
      if (sha256Hex(existing) !== expected) {
        throw new Error('MyDSH 中存在内容冲突的同名附件。')
      }
      return
    }
    await mkdir(dirname(join(candidateData, attachmentPath)), { recursive: true, mode: 0o700 })
    await writeFile(join(candidateData, attachmentPath), bytes, { mode: 0o600 })
  })
}

async function stageWorkspaceAndSettings(options: {
  readonly state: ImportSnapshot
  readonly candidateData: string
  readonly candidateConfig: string
  readonly result: DshImportResult
}): Promise<Record<string, string>> {
  const { state, candidateData, candidateConfig, result } = options
  const existingWorkspaceBytes = await readOptionalFile(candidateData, 'storages/workspace.json')
  const merged = mergeWorkspaceDocuments(
    existingWorkspaceBytes ? parseWorkspaceDocument(existingWorkspaceBytes) : undefined,
    state.workspace,
    new Set(Object.values(result.sessionMapping)),
  )
  result.projectMapping = merged.mapping
  if (merged.document !== undefined) {
    await mkdir(join(candidateData, 'storages'), { recursive: true, mode: 0o700 })
    await writeFile(
      join(candidateData, 'storages/workspace.json'),
      `${JSON.stringify(merged.document, null, 2)}\n`,
      { mode: 0o600 },
    )
  }

  const existingSettingsBytes = await readOptionalFile(candidateConfig, 'settings.yaml')
  const mergedSettings = existingSettingsBytes ? parseYamlRecord(existingSettingsBytes) : {}
  for (const [namespace, value] of Object.entries(state.settings)) {
    if (Object.hasOwn(mergedSettings, namespace)) {
      result.issues.push({
        severity: 'warning',
        code: 'settings-existing',
        path: 'settings.yaml',
        message: `MyDSH 已有 ${namespace} 配置，已保留现有值。`,
      })
    } else {
      mergedSettings[namespace] = value
    }
  }
  if (Object.keys(state.settings).length > 0) {
    await writeFile(join(candidateConfig, 'settings.yaml'), stringify(mergedSettings), {
      mode: 0o600,
    })
  }
  return merged.mapping
}

/**
 * 扫描 DSH 来源目录并返回只读导入预览报告与内容指纹。
 * 预览仅包含元信息、名称与问题清单，事件正文、配置值及凭据明文不会跨越此接口。
 * @throws 路径非绝对路径、与 MyDSH 目录重叠或扫描被取消时抛出中文错误。
 */
export async function previewDshImport(options: DshImportOptions): Promise<DshImportPreview> {
  return (await scanImportSource(options)).preview
}

/**
 * 恢复 MyDSH 数据根目录下尚未收尾的 `.import-*` 联合导入事务。
 * 应在安装器初始化目录、Runtime 启动及任何配置写入之前调用。
 * @throws 目录路径非法或暂存恢复记录损坏时抛出中文错误并保留旧副本。
 */
export async function recoverDshImport(mydshHome: string): Promise<void> {
  return recoverAllImportTransactions(mydshHome)
}

async function populateStagingCandidate(options: {
  readonly state: ImportSnapshot
  readonly candidateData: string
  readonly candidateConfig: string
  readonly signal?: AbortSignal | undefined
}): Promise<DshImportResult> {
  const { state, candidateData, candidateConfig, signal } = options
  const ledger = await loadImportLedger(candidateData)
  const sourceId = sha256Hex(normalizeImportPath(state.preview.sourceHome))
  const mappings = Object.assign(
    Object.create(null) as Record<string, { digest: string; targetId: string }>,
    ledger.sources[sourceId]?.sessions,
  )
  const result: DshImportResult = {
    importedSessions: 0,
    skippedSessions: 0,
    sessionMapping: Object.create(null) as Record<string, string>,
    projectMapping: {},
    issues: [...state.preview.issues],
  }

  await stageSessionLogs({ state, candidateData, mappings, result, signal })
  await stageAttachments(state, candidateData)
  const projectMapping = await stageWorkspaceAndSettings({
    state,
    candidateData,
    candidateConfig,
    result,
  })

  ledger.sources[sourceId] = {
    sourceHome: state.preview.sourceHome,
    importedAt: new Date().toISOString(),
    sessions: mappings,
    projects: projectMapping,
  }
  await writeFile(
    join(candidateData, '.mydsh-imports.json'),
    `${JSON.stringify(ledger, null, 2)}\n`,
    { mode: 0o600 },
  )
  return result
}

/**
 * 将已通过预览的 DSH 数据以联合原子事务写入 MyDSH 的 `data` 与 `config` 目录。
 * 调用方必须先停止 Runtime 并持有单实例锁；来源在提交前或提交末尾发生任何变化都会拒绝提交并回滚。
 * 不复制运行任务、插件、profile、锁文件或凭据；导入后的会话保持停止状态。
 * @throws 预览指纹失效、存在阻断错误、发生会话/附件冲突或取消时抛出中文错误。
 */
export async function commitDshImport(
  options: DshImportOptions & { expectedFingerprint: string },
): Promise<DshImportResult> {
  const state = await scanImportSource(options)
  if (state.preview.fingerprint !== options.expectedFingerprint) {
    throw new Error('来源数据在预览后发生变化，请重新预览。')
  }
  if (state.preview.issues.some(issue => issue.severity === 'error')) {
    throw new Error('来源数据存在阻止导入的问题，请查看预览报告。')
  }
  await recoverDshImport(options.mydshHome)

  const home = resolve(options.mydshHome)
  await mkdir(home, { recursive: true, mode: 0o700 })
  const dataDir = join(home, 'data')
  const configDir = join(home, 'config')
  const staging = await mkdtemp(join(home, '.import-'))
  const candidateData = join(staging, 'candidate-data')
  const candidateConfig = join(staging, 'candidate-config')

  try {
    await prepareStagingCopies({
      dataDir,
      configDir,
      candidateData,
      candidateConfig,
      signal: options.signal,
    })
    const result = await populateStagingCandidate({
      state,
      candidateData,
      candidateConfig,
      signal: options.signal,
    })

    // 提交前再次完整扫描来源目录，捕获并发写入或新增的会话记录。
    const latest = (await scanImportSource(options)).preview
    if (
      latest.fingerprint !== options.expectedFingerprint ||
      latest.issues.some(issue => issue.severity === 'error')
    ) {
      throw new Error('来源在导入期间发生变化，请停止来源 DSH 后重试。')
    }
    options.signal?.throwIfAborted()

    await commitStagingDirectories({
      dataDir,
      configDir,
      staging,
      candidateData,
      candidateConfig,
    })
    return result
  } finally {
    await recoverStagingDirectory(home, staging)
  }
}

/**
 * 仅允许 Electron 主进程调用：读取来源 `.credentials.yaml` 中用户显式勾选的条目，
 * 直接交给本机凭据写入回调；返回值与错误信息绝不携带凭据原文。
 * @throws 所选凭据已不存在或写入回调失败时抛出固定中文错误。
 */
export async function importDshCredentials(options: {
  sourceHome: string
  names: readonly string[]
  writeCredential: (entry: {
    name: string
    value: string | Record<string, unknown>
  }) => Promise<void>
}): Promise<string[]> {
  const source = await resolveRealPath(options.sourceHome)
  const bytes = await readOptionalFile(source, '.credentials.yaml')
  const available = bytes ? parseCredentialEntries(bytes) : new Map()
  const selected = [...new Set(options.names)]
  if (selected.some(name => !available.has(name))) {
    throw new Error('所选凭据已不存在，请重新预览。')
  }
  const imported: string[] = []
  await runSequential(selected, async name => {
    try {
      await options.writeCredential({ name, value: available.get(name)! })
    } catch {
      throw new Error('凭据文件写入失败；已停止后续导入。')
    }
    imported.push(name)
  })
  return imported
}
