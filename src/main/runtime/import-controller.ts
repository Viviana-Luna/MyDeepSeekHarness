/**
 * 主进程 DSH 历史数据与凭据导入协调器。
 * 运行在 Electron 主进程；对单个运行核心监督器串行化执行预览、凭据导入与数据原子提交，
 * 持有在途导入的 `AbortController`，应用退出前必须经由 `shutdownImportController()` 取消并等待收尾。
 */

import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  commitDshImport,
  importDshCredentials,
  previewDshImport,
  type SessionImportCatalog,
} from '../../runtime/import/dsh-import.ts'
import type { InstalledRuntime } from './runtime-install.ts'
import type { MydshRuntimeSupervisor } from './runtime-supervisor.ts'

const MAX_CREDENTIAL_NAMES = 256
const MAX_CREDENTIAL_NAME_LENGTH = 247
const CREDENTIAL_NAME_PREFIX = /^(ref|record):/
const FINGERPRINT_HEX_PATTERN = /^[a-f0-9]{64}$/

interface SupervisorImportState {
  isClosing: boolean
  activeController: AbortController | undefined
  activeTask: Promise<unknown> | undefined
}

interface ImportDispatchContext {
  readonly runtime: MydshRuntimeSupervisor
  readonly installation: InstalledRuntime
  readonly operation: string
  readonly payload: Record<string, unknown>
  readonly isDocumentEdited: boolean
  readonly signal: AbortSignal
  readonly state: SupervisorImportState
}

const supervisorStates = new WeakMap<MydshRuntimeSupervisor, SupervisorImportState>()

function getImportState(runtime: MydshRuntimeSupervisor): SupervisorImportState {
  let state = supervisorStates.get(runtime)
  if (state === undefined) {
    state = { isClosing: false, activeController: undefined, activeTask: undefined }
    supervisorStates.set(runtime, state)
  }
  return state
}

function resolveRuntimePackageUrl(runtimeDirectory: string, packageName: string): string {
  return pathToFileURL(join(runtimeDirectory, 'node_modules', packageName, 'lib/index.js')).href
}

function resolveSourceHome(payload: Record<string, unknown>): string {
  const raw = payload.sourceHome
  if (typeof raw !== 'string') throw new Error('请选择 DSH 数据目录')
  const expanded = raw === '~/.dsh' ? join(homedir(), '.dsh') : raw
  if (!isAbsolute(expanded)) throw new Error('数据来源必须是绝对路径')
  return expanded
}

function parseCredentialNames(rawNames: unknown): string[] {
  const isValidName = (entry: unknown): entry is string =>
    typeof entry === 'string' &&
    entry.length <= MAX_CREDENTIAL_NAME_LENGTH &&
    CREDENTIAL_NAME_PREFIX.test(entry)
  if (
    !Array.isArray(rawNames) ||
    rawNames.length > MAX_CREDENTIAL_NAMES ||
    !rawNames.every(isValidName)
  ) {
    throw new Error('凭据选择无效')
  }
  return rawNames
}

async function importSelectedCredentials(
  installation: InstalledRuntime,
  sourceHome: string,
  names: string[],
  signal: AbortSignal,
): Promise<unknown> {
  // 复用随核心交付的 DSH 本地凭据提供方，使导入写入与运行核心共享同一文件锁和重载契约。
  const [{ Context }, { LocalCredentialProvider }, { credentialRef, parseCredentialKey }] =
    await Promise.all([
      import(resolveRuntimePackageUrl(installation.runtimeDirectory, '@deepseek-ai/cordis')),
      import(
        resolveRuntimePackageUrl(
          installation.runtimeDirectory,
          '@deepseek-ai/dsh-credentials-local',
        )
      ),
      import(
        resolveRuntimePackageUrl(installation.runtimeDirectory, '@deepseek-ai/dsh-credentials')
      ),
    ])
  const ctx = new Context()
  try {
    await ctx
      .plugin(LocalCredentialProvider, {
        path: join(installation.mydshHome, 'config/credentials.yaml'),
        watch: false,
      })
      .await()
    return await importDshCredentials({
      sourceHome,
      names,
      writeCredential: async entry => {
        signal.throwIfAborted()
        const key = entry.name.replace(CREDENTIAL_NAME_PREFIX, '')
        if (entry.name.startsWith('ref:')) {
          await ctx.credentials.set(credentialRef(key), entry.value)
        } else {
          await ctx.credentials.modifyRecord(parseCredentialKey(key), () => entry.value)
        }
      },
    })
  } finally {
    await ctx.fiber.dispose()
  }
}

async function loadSessionFormatCatalog(runtimeDirectory: string): Promise<SessionImportCatalog> {
  const catalogModule = (await import(
    resolveRuntimePackageUrl(runtimeDirectory, '@deepseek-ai/dsh-session-format-catalog')
  )) as {
    createSessionFormatCatalogWithChildren: (children: readonly unknown[]) => SessionImportCatalog
  }
  return catalogModule.createSessionFormatCatalogWithChildren([])
}

async function executeCommitImport(
  context: ImportDispatchContext,
  importOptions: {
    readonly sourceHome: string
    readonly mydshHome: string
    readonly sessionFormat: SessionImportCatalog
    readonly signal: AbortSignal
  },
): Promise<unknown> {
  const { runtime, payload, isDocumentEdited, signal, state } = context
  if (isDocumentEdited) throw new Error('请先保存或放弃未保存的文件，再导入数据')
  const fingerprint = payload.expectedFingerprint
  if (typeof fingerprint !== 'string' || !FINGERPRINT_HEX_PATTERN.test(fingerprint)) {
    throw new Error('请先预览待导入数据')
  }
  const status = (await runtime.call('mydshRuntime/status', {}, signal)) as {
    ok: boolean
    value?: { busy: boolean }
  }
  if (!status.ok || status.value?.busy) {
    throw new Error('请等待运行中的 Agent 任务结束，再导入数据')
  }
  signal.throwIfAborted()
  // 提交导入会原子替换数据目录，必须先停止运行核心，结束后仅在非退出态恢复启动。
  await runtime.stop()
  try {
    return await commitDshImport({ ...importOptions, expectedFingerprint: fingerprint })
  } finally {
    if (!state.isClosing) await runtime.retry()
  }
}

async function dispatchImportOperation(context: ImportDispatchContext): Promise<unknown> {
  const { installation, operation, payload, signal } = context
  const sourceHome = resolveSourceHome(payload)
  if (operation === 'mydshImport.credentials') {
    const names = parseCredentialNames(payload.names)
    return importSelectedCredentials(installation, sourceHome, names, signal)
  }
  const sessionFormat = await loadSessionFormatCatalog(installation.runtimeDirectory)
  const importOptions = {
    sourceHome,
    mydshHome: installation.mydshHome,
    sessionFormat,
    signal,
  }
  if (operation === 'mydshImport.preview') {
    return previewDshImport(importOptions)
  }
  if (operation !== 'mydshImport.commit') {
    throw new Error('未知的数据导入操作')
  }
  return executeCommitImport(context, importOptions)
}

/**
 * 主进程退出时取消并等待正在进行的导入操作，避免数据目录替换或运行核心重启发生在退出之后。
 */
export async function shutdownImportController(runtime: MydshRuntimeSupervisor): Promise<void> {
  const state = getImportState(runtime)
  state.isClosing = true
  state.activeController?.abort(new Error('应用正在退出，已取消导入'))
  await state.activeTask?.catch(() => {})
}

/**
 * 执行经过发送方校验的设置页导入动作（预览、凭据导入或提交），严禁注册为 Agent Remote 或工具。
 * @throws 应用正在退出、已有并发导入、核心未安装或参数校验失败时抛出中文错误。
 */
export async function callImportController(
  runtime: MydshRuntimeSupervisor,
  operation: string,
  payload: Record<string, unknown>,
  documentEdited: boolean,
): Promise<unknown> {
  const state = getImportState(runtime)
  if (state.isClosing) throw new Error('应用正在退出，不能开始导入')
  if (state.activeTask !== undefined) throw new Error('已有数据导入操作正在进行，请等待完成')

  const installation = runtime.installed
  if (installation === undefined) throw new Error('运行核心尚未安装')

  const controller = new AbortController()
  state.activeController = controller
  const task = dispatchImportOperation({
    runtime,
    installation,
    operation,
    payload,
    isDocumentEdited: documentEdited,
    signal: controller.signal,
    state,
  })
  state.activeTask = task
  try {
    return await task
  } finally {
    state.activeTask = undefined
    state.activeController = undefined
  }
}
