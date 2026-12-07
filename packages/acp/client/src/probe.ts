/**
 * ACP 引擎短生命周期探测与远端历史会话查询工具。
 * 每次调用拉起独立临时进程完成 `initialize`（与可选 `session/list`）后立即关闭进程树。
 */
import { execFile } from 'node:child_process'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import type { AcpEngineProfile, AcpHistorySessionItem, AcpProbeResult } from '../types.d.ts'
import type { AcpEnginePool } from './engine-pool.ts'
import { buildLaunchArgs } from './profiles.ts'
import {
  buildSanitizedChildEnv,
  buildWinBatchLaunchArgs,
  resolveAcpExecutable,
  spawnAcpProcess,
  type ManagedAcpProcess,
} from './process-runner.ts'
import { JsonRpcStdioTransport } from './protocol.ts'
import {
  normalizeComparableAcpPath,
  parseInitializeResult,
  parseRemoteSessionList,
  parseSessionMetadata,
  type ParsedSessionMetadata,
} from './update-normalizer.ts'

const execFileAsync = promisify(execFile)
const SAFE_DELETE_REMOTE_ID_PATTERN = /^[0-9a-zA-Z][0-9a-zA-Z_-]{0,127}$/u
const REMOTE_LIST_CACHE_TTL_MS = 15_000
const MAX_REMOTE_LIST_CACHE_ENTRIES = 32

function toAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('ACP 远端历史查询已取消')
}

interface InflightListEntry {
  readonly controller: AbortController
  readonly promise: Promise<unknown>
  waiters: number
  settled: boolean
}

function awaitSharedFetch(
  entry: InflightListEntry,
  signal: AbortSignal | undefined,
  onAbandoned: () => void,
): Promise<unknown> {
  if (signal?.aborted) return Promise.reject(toAbortError(signal))
  entry.waiters += 1
  if (!signal) {
    return entry.promise.finally(() => {
      entry.waiters = Math.max(0, entry.waiters - 1)
    })
  }
  return new Promise<unknown>((resolve, reject) => {
    let finished = false
    const onAbort = (): void => {
      if (finished) return
      finished = true
      entry.waiters = Math.max(0, entry.waiters - 1)
      if (!entry.settled && entry.waiters === 0) onAbandoned()
      reject(toAbortError(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    void entry.promise.then(
      value => {
        if (finished) return
        finished = true
        signal.removeEventListener('abort', onAbort)
        entry.waiters = Math.max(0, entry.waiters - 1)
        resolve(value)
      },
      error => {
        if (finished) return
        finished = true
        signal.removeEventListener('abort', onAbort)
        entry.waiters = Math.max(0, entry.waiters - 1)
        reject(error)
      },
    )
  })
}

/** 远端 `session/list` 单飞合并与短 TTL 缓存，避免“全部项目”多目录并行查询触发 N 倍重复 RPC。 */
export class AcpRemoteSessionListCache {
  private readonly entries = new Map<
    string,
    { readonly raw: unknown; readonly fetchedAt: number }
  >()
  private readonly inflight = new Map<string, InflightListEntry>()

  /** 读取未过期的缓存或复用同键在途查询；当所有等待方均取消时同步中止底层请求。 */
  getOrFetch(
    key: string,
    fetcher: (signal: AbortSignal) => Promise<unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (signal?.aborted) return Promise.reject(toAbortError(signal))
    const cached = this.entries.get(key)
    if (cached && Date.now() - cached.fetchedAt < REMOTE_LIST_CACHE_TTL_MS) {
      return Promise.resolve(cached.raw)
    }
    let entry = this.inflight.get(key)
    if (!entry) {
      const controller = new AbortController()
      const pending = fetcher(controller.signal)
        .then(raw => {
          if (this.entries.size >= MAX_REMOTE_LIST_CACHE_ENTRIES) {
            const oldest = this.entries.keys().next().value
            if (oldest !== undefined) this.entries.delete(oldest)
          }
          this.entries.set(key, { raw, fetchedAt: Date.now() })
          return raw
        })
        .finally(() => {
          if (entry) entry.settled = true
          if (this.inflight.get(key) === entry) this.inflight.delete(key)
        })
      void pending.catch(() => undefined)
      entry = { controller, promise: pending, waiters: 0, settled: false }
      this.inflight.set(key, entry)
    }
    const activeEntry = entry
    return awaitSharedFetch(activeEntry, signal, () => {
      if (this.inflight.get(key) === activeEntry) this.inflight.delete(key)
      if (!activeEntry.settled) activeEntry.controller.abort(new Error('ACP 远端历史查询已取消'))
    })
  }

  /** 失效指定引擎下的全部远端列表缓存（如删除会话、修改配置或完成新轮次后）。 */
  invalidateProfile(profileId: string): void {
    const prefix = `${profileId}:`
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) this.entries.delete(key)
    }
    for (const [key, entry] of this.inflight) {
      if (!key.startsWith(prefix)) continue
      this.inflight.delete(key)
      if (!entry.settled) entry.controller.abort(new Error('ACP 远端历史查询已取消'))
    }
  }

  /** 清空全部远端列表缓存并中止仍在途的远端查询。 */
  clear(): void {
    this.entries.clear()
    for (const entry of this.inflight.values()) {
      if (!entry.settled) entry.controller.abort(new Error('ACP 远端历史查询已取消'))
    }
    this.inflight.clear()
  }
}

/** ACP `initialize` 握手默认超时（毫秒）。 */
export const INITIALIZE_TIMEOUT_MS = 15_000

const CLIENT_INFO = { name: 'MyDSH', version: '0.1.0' }

/** 构造发送给外部 ACP 进程的 `initialize` 标准请求参数。 */
export function buildInitializeParams(): Record<string, unknown> {
  return {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: CLIENT_INFO,
  }
}

async function discoverSessionCatalog(
  transport: JsonRpcStdioTransport,
  supportsClose: boolean,
  signal?: AbortSignal,
): Promise<ParsedSessionMetadata | null> {
  try {
    // 仅在系统临时目录发起无 MCP 注入的空探测会话，避免向用户任何项目目录写入历史。
    const raw = await transport.request(
      'session/new',
      { cwd: tmpdir(), mcpServers: [] },
      { timeoutMs: INITIALIZE_TIMEOUT_MS, ...(signal ? { signal } : {}) },
    )
    const meta = parseSessionMetadata(raw)
    if (supportsClose && meta.remoteSessionId) {
      await transport
        .request('session/close', { sessionId: meta.remoteSessionId }, { timeoutMs: 2_000 })
        .catch(() => undefined)
    }
    return meta
  } catch {
    return null
  }
}

function buildUnavailableProbe(
  profile: AcpEngineProfile,
  executablePath: string | null,
  error: string,
  checkedAt: number,
): AcpProbeResult {
  return {
    profileId: profile.id,
    available: false,
    executablePath,
    agentName: null,
    agentVersion: null,
    protocolVersion: null,
    supportsLoad: false,
    supportsList: false,
    authMethods: [],
    error,
    checkedAt,
  }
}

function buildAvailableProbe(input: {
  readonly profileId: string
  readonly executablePath: string
  readonly initInfo: ReturnType<typeof parseInitializeResult>
  readonly catalog: ParsedSessionMetadata | null
  readonly checkedAt: number
}): AcpProbeResult {
  const { profileId, executablePath, initInfo, catalog, checkedAt } = input
  return {
    profileId,
    available: true,
    executablePath,
    agentName: initInfo.agentName,
    agentVersion: initInfo.agentVersion,
    protocolVersion: initInfo.protocolVersion,
    supportsLoad: initInfo.supportsLoad,
    supportsList: initInfo.supportsList,
    authMethods: initInfo.authMethods,
    ...(catalog
      ? {
          availableModels: catalog.availableModels,
          defaultModelId: catalog.currentModelId,
          availableThoughtLevels: catalog.availableThoughtLevels,
          defaultThoughtLevelId: catalog.currentThoughtLevelId,
          availableModes: catalog.availableModes,
          defaultModeId: catalog.currentModeId,
        }
      : {}),
    error: null,
    checkedAt,
  }
}

async function probeViaPool(input: {
  readonly profile: AcpEngineProfile
  readonly cwd: string
  readonly checkedAt: number
  readonly pool: AcpEnginePool
  readonly signal?: AbortSignal
}): Promise<AcpProbeResult> {
  try {
    const conn = await input.pool.acquire(input.profile, input.cwd, input.signal)
    const catalog = await discoverSessionCatalog(
      conn.transport,
      conn.initInfo.supportsClose,
      input.signal,
    )
    return buildAvailableProbe({
      profileId: input.profile.id,
      executablePath: conn.executablePath,
      initInfo: conn.initInfo,
      catalog,
      checkedAt: input.checkedAt,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return buildUnavailableProbe(input.profile, null, message, input.checkedAt)
  }
}

/** 对单个 ACP 引擎执行可执行文件定位与 `initialize` 握手探测；提供连接池时复用常驻连接完成预热。 */
export async function probeAcpProfile(
  profile: AcpEngineProfile,
  cwd: string,
  signal?: AbortSignal,
  pool?: AcpEnginePool,
): Promise<AcpProbeResult> {
  const checkedAt = Date.now()
  if (pool) {
    return probeViaPool({ profile, cwd, checkedAt, pool, ...(signal ? { signal } : {}) })
  }
  const executablePath = await resolveAcpExecutable(profile.command, profile.builtin)
  if (!executablePath) {
    const missingMessage =
      profile.builtin === 'antigravity'
        ? '未检测到本机 agy CLI（请先安装 Antigravity CLI 或在引擎设置中手动指定路径）'
        : `未找到可执行文件：${profile.command}`
    return buildUnavailableProbe(profile, null, missingMessage, checkedAt)
  }
  let proc: ManagedAcpProcess | undefined
  let transport: JsonRpcStdioTransport | undefined
  try {
    proc = await spawnAcpProcess({
      command: executablePath,
      args: buildLaunchArgs(profile),
      cwd,
      builtin: profile.builtin,
    })
    transport = new JsonRpcStdioTransport(proc.stdin, proc.stdout)
    const raw = await transport.request('initialize', buildInitializeParams(), {
      timeoutMs: INITIALIZE_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    })
    const parsed = parseInitializeResult(raw)
    const catalog = await discoverSessionCatalog(transport, parsed.supportsClose, signal)
    return buildAvailableProbe({
      profileId: profile.id,
      executablePath: proc.executablePath,
      initInfo: parsed,
      catalog,
      checkedAt,
    })
  } catch (error) {
    const tail = proc?.stderrTail() ?? ''
    const base = error instanceof Error ? error.message : String(error)
    return buildUnavailableProbe(
      profile,
      executablePath,
      tail ? `${base}（${tail.slice(0, 300)}）` : base,
      checkedAt,
    )
  } finally {
    transport?.close('ACP 探测已结束')
    await proc?.close(500)
  }
}

/** 复用常驻连接（或临时握手）调用远端 `session/list` 读取该工作区的历史会话，并支持单飞去重与短缓存。 */
export async function fetchRemoteAcpSessions(input: {
  readonly profile: AcpEngineProfile
  readonly projectId: string
  readonly workspaceId: string | null
  readonly cwd: string
  readonly signal?: AbortSignal
  readonly pool?: AcpEnginePool
  readonly listCache?: AcpRemoteSessionListCache
}): Promise<AcpHistorySessionItem[]> {
  if (input.pool) {
    try {
      const fetchRaw = async (fetchSignal?: AbortSignal): Promise<unknown> => {
        const conn = await input.pool!.acquire(input.profile, input.cwd, fetchSignal)
        if (!conn.initInfo.supportsList) return { sessions: [] }
        return conn.transport.request(
          'session/list',
          input.profile.builtin === 'antigravity' ? {} : { cwd: input.cwd },
          { timeoutMs: INITIALIZE_TIMEOUT_MS, ...(fetchSignal ? { signal: fetchSignal } : {}) },
        )
      }
      // Antigravity 的 `session/list` 固定返回跨项目全量会话，按引擎维度共享一次查询结果再本地按目录过滤。
      const cacheKey =
        input.profile.builtin === 'antigravity'
          ? `${input.profile.id}:*`
          : `${input.profile.id}:${normalizeComparableAcpPath(input.cwd)}`
      const listRaw = input.listCache
        ? await input.listCache.getOrFetch(cacheKey, fetchRaw, input.signal)
        : await fetchRaw(input.signal)
      return parseRemoteSessionList({
        raw: listRaw,
        profileId: input.profile.id,
        projectId: input.projectId,
        workspaceId: input.workspaceId,
        fallbackCwd: input.cwd,
      })
    } catch {
      return []
    }
  }
  let proc: ManagedAcpProcess | undefined
  let transport: JsonRpcStdioTransport | undefined
  try {
    proc = await spawnAcpProcess({
      command: input.profile.command,
      args: buildLaunchArgs(input.profile),
      cwd: input.cwd,
      builtin: input.profile.builtin,
    })
    transport = new JsonRpcStdioTransport(proc.stdin, proc.stdout)
    const initRaw = await transport.request('initialize', buildInitializeParams(), {
      timeoutMs: INITIALIZE_TIMEOUT_MS,
      ...(input.signal ? { signal: input.signal } : {}),
    })
    const init = parseInitializeResult(initRaw)
    if (!init.supportsList) return []
    const listRaw = await transport.request(
      'session/list',
      { cwd: input.cwd },
      { timeoutMs: INITIALIZE_TIMEOUT_MS, ...(input.signal ? { signal: input.signal } : {}) },
    )
    return parseRemoteSessionList({
      raw: listRaw,
      profileId: input.profile.id,
      projectId: input.projectId,
      workspaceId: input.workspaceId,
      fallbackCwd: input.cwd,
    })
  } catch {
    return []
  } finally {
    transport?.close('ACP 历史查询已结束')
    await proc?.close(500)
  }
}

/** 尝试调用外部引擎的原生历史清理命令删除单条远端会话（当前内置 Antigravity 支持按 ID 删除）。 */
export async function deleteRemoteAcpSession(
  profile: AcpEngineProfile,
  remoteSessionId: string,
): Promise<boolean> {
  if (profile.builtin !== 'antigravity') return false
  if (!SAFE_DELETE_REMOTE_ID_PATTERN.test(remoteSessionId)) return false
  const executablePath = await resolveAcpExecutable(profile.command, profile.builtin)
  if (!executablePath) return false
  const args = ['conversations', 'clean', '--yes', remoteSessionId]
  const env = buildSanitizedChildEnv()
  try {
    if (process.platform === 'win32' && /\.(?:cmd|bat)$/iu.test(executablePath)) {
      const comspec = process.env.ComSpec ?? 'cmd.exe'
      await execFileAsync(comspec, buildWinBatchLaunchArgs(executablePath, args), {
        windowsHide: true,
        windowsVerbatimArguments: true,
        timeout: 10_000,
        env,
      })
    } else {
      await execFileAsync(executablePath, args, {
        windowsHide: true,
        timeout: 10_000,
        env,
      })
    }
    return true
  } catch {
    return false
  }
}
