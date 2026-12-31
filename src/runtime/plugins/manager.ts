/**
 * MyDSH 用户扩展生命周期管理器：运行在后台 Runtime 进程，负责插件索引持久化、
 * 候选版本暂存安装、依赖拓扑启动、故障回滚、延迟重启操作及退出时资源清理。
 * 拥有每个已激活后台插件的 Cordis fiber 句柄和状态监听订阅，须在运行核心退出时调用 `dispose()` 释放。
 */

import type { Context, Fiber } from '@deepseek-ai/cordis'
import { randomUUID } from 'node:crypto'
import { realpath as fsRealpath } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { renameWithRetry } from '../filesystem/file-operations.ts'
import {
  MYDSH_PLUGIN_VERSION,
  requirePluginId,
  type MydshPluginInfo,
  type MydshPluginManifest,
  type MydshPluginServicesConfig,
} from './contracts.ts'
import { atomicJson, copyPlugin, readManifest, runSequential } from './files.ts'
import {
  disposeFiberWithTimeout,
  FIBER_STATE_ACTIVE,
  formatPluginError,
  mapFiberStateToStatus,
  mountBackendPluginFiber,
  readPluginIndex,
  resolveEnabledAfterPending,
  type PluginRecord,
} from './plugin-runtime.ts'

interface StagedInstallCandidate {
  readonly manifest: MydshPluginManifest
  readonly previous: PluginRecord | undefined
  readonly destination: string
  readonly busyReason: string | undefined
}

const resolveRealPath = promisify(fsRealpath.native)
const TEMP_CLEANUP_RETRY_OPTIONS = {
  recursive: true,
  force: true,
  maxRetries: 10,
  retryDelay: 100,
} as const

function normalizePathKey(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value
}

/**
 * 管理 MyDSH 用户扩展的安装、升级、启停、回滚与卸载；所有变更操作串行化执行，
 * 候选版本在暂存区校验完成后才切换持久索引，失败时保留并恢复原版本。
 */
export class MydshPluginManager {
  private readonly records = new Map<string, PluginRecord>()
  private readonly fibers = new Map<string, Fiber>()
  // 纯前端插件没有后台 fiber，此集合单独记录当前激活版本是否允许通过本地协议读取资源。
  private readonly activeFrontend = new Set<string>()
  private operationQueue: Promise<unknown> = Promise.resolve()
  private isClosing = false
  private releaseStatusListener: (() => void) | undefined

  constructor(
    private readonly ctx: Context,
    private readonly config: MydshPluginServicesConfig,
  ) {}

  private get indexFile(): string {
    return path.join(this.config.home, 'config', 'plugins.json')
  }

  private get pluginDirectory(): string {
    return path.join(this.config.home, 'plugins')
  }

  /**
   * 载入插件索引、兑现上次遗留的待重启操作并按依赖拓扑激活已启用的用户扩展。
   * 单个扩展损坏或启动失败不会中止核心启动，而是记录错误状态供管理页修复。
   */
  async initialize(): Promise<void> {
    await mkdir(this.pluginDirectory, { recursive: true })
    this.releaseStatusListener = this.ctx.on('internal/status', fiber => {
      this.syncFiberStatus(fiber)
    })
    const state = await readPluginIndex(this.indexFile)
    const savedById = new Map(state.plugins.map(item => [item.id, item]))
    await runSequential(state.plugins, saved => this.reconcileSavedRecord(saved))
    await this.activateEnabledGraph(savedById)
    await this.persist()
  }

  /** 返回内置核心插件与全部用户扩展的深拷贝快照列表（附带当前实时 `running` 状态）。 */
  list(): MydshPluginInfo[] {
    const builtins = (this.config.builtin ?? []).map(item =>
      structuredClone({
        ...item,
        running: item.running ?? (item.enabled && item.status === 'active'),
      }),
    )
    const userPlugins = [...this.records.values()].map(item => this.createSnapshot(item))
    return [...builtins, ...userPlugins]
  }

  /**
   * 从指定目录暂存校验并安装或升级用户扩展；若旧版本处于占用状态或卸载超时则转为待重启生效。
   * @throws 清单无效、版本号冲突、依赖不满足或新版本启动失败（已恢复旧版本）时抛出中文错误。
   */
  install(sourceDirectory: string): Promise<MydshPluginInfo> {
    return this.enqueue(async () => {
      const staged = await this.stageCandidatePackage(sourceDirectory)
      return this.applyStagedCandidate(staged)
    })
  }

  /** 从新版本目录升级已安装的用户扩展，语义与 `install()` 保持一致。 */
  update(sourceDirectory: string): Promise<MydshPluginInfo> {
    return this.install(sourceDirectory)
  }

  /**
   * 启用指定用户扩展并激活其后台 fiber 或前端资源可读状态。
   * @throws 插件存在待重启操作、依赖未就绪或启动失败时抛出中文错误。
   */
  enable(id: string): Promise<MydshPluginInfo> {
    return this.enqueue(async () => {
      const item = this.requireUserRecord(id)
      if (item.status === 'pending') {
        throw new Error('此插件存在待重启操作，请先重新启动应用。')
      }
      this.assertDependenciesSatisfied(item)
      try {
        await this.activateRecord(item)
        item.enabled = true
        await this.persist()
        return this.createSnapshot(item)
      } catch (error) {
        item.status = 'error'
        item.error = formatPluginError(error)
        await this.persist()
        throw error
      }
    })
  }

  /**
   * 停用指定用户扩展；若宿主正占用该扩展或资源清理超时，则标记为待重启停用并保持旧状态可查。
   */
  disable(id: string): Promise<MydshPluginInfo> {
    return this.enqueue(async () => {
      const item = this.requireUserRecord(id)
      const reason = await this.checkBusyOrDependents(id)
      if (reason !== undefined) {
        item.pending = { action: 'disable' }
        item.status = 'pending'
        item.error = reason
      } else {
        await this.tryDeactivateForDisable(item)
      }
      await this.persist()
      return this.createSnapshot(item)
    })
  }

  /**
   * 卸载指定用户扩展并删除其版本目录；若当前正被占用或清理超时，则延后至下次启动时删除。
   */
  uninstall(id: string): Promise<void> {
    return this.enqueue(async () => {
      const item = this.requireUserRecord(id)
      const reason = await this.checkBusyOrDependents(id)
      if (reason !== undefined) {
        item.pending = { action: 'uninstall' }
        item.status = 'pending'
        item.error = reason
        await this.persist()
        return
      }
      try {
        await this.deactivateRecord(item)
      } catch {
        item.pending = { action: 'uninstall' }
        await this.persist()
        return
      }
      this.records.delete(id)
      await this.persist()
      await rm(path.join(this.pluginDirectory, id), { recursive: true, force: true })
    })
  }

  /**
   * 将用户扩展恢复到已保留的上一版本；若当前正被占用则登记为待重启更新。
   * @throws 插件无上一版本、依赖不满足或恢复版本启动失败时抛出中文错误。
   */
  rollback(id: string): Promise<MydshPluginInfo> {
    return this.enqueue(async () => {
      const current = this.requireUserRecord(id)
      if (!current.previousVersion) {
        throw new Error('此插件没有可以恢复的上一版本。')
      }
      const directory = path.join(this.pluginDirectory, id, current.previousVersion)
      const manifest = await readManifest(directory)
      this.assertDependenciesSatisfied(manifest)
      const reason = await this.checkBusyOrDependents(id)
      if (reason !== undefined) {
        current.pending = { action: 'update', version: manifest.version }
        current.status = 'pending'
        current.error = reason
        await this.persist()
        return this.createSnapshot(current)
      }
      return this.swapToPreviousVersion(current, manifest, directory)
    })
  }

  /**
   * 停止接收新操作、等待在途变更收尾，并按逆序停用全部已加载的用户扩展。
   * @throws 任意扩展资源清理超时或失败时聚合抛出 `AggregateError`。
   */
  async dispose(): Promise<void> {
    this.isClosing = true
    this.releaseStatusListener?.()
    await this.operationQueue.catch(() => {})
    const failures: unknown[] = []
    const reverseRecords = [...this.records.values()].toReversed()
    await runSequential(reverseRecords, async item => {
      try {
        await this.deactivateRecord(item)
      } catch (error) {
        failures.push(error)
      }
    })
    if (failures.length > 0) {
      throw new AggregateError(failures, '部分插件未能完成资源清理。')
    }
  }

  private syncFiberStatus(fiber: Fiber): void {
    for (const [id, owned] of this.fibers) {
      const item = this.records.get(id)
      if (owned.uid !== fiber.uid || item === undefined) continue
      if (item.status !== 'pending') {
        item.status = mapFiberStateToStatus(fiber.state)
      }
      this.config.onChange?.()
    }
  }

  private async reconcileSavedRecord(saved: PluginRecord): Promise<void> {
    try {
      requirePluginId(saved.id)
      // 不信任索引里的绝对路径，始终根据插件标识与目标版本重新拼接安装目录。
      const version = saved.pending?.action === 'update' ? saved.pending.version : saved.version
      if (!version || !MYDSH_PLUGIN_VERSION.test(version)) {
        throw new Error('插件索引包含无效版本。')
      }
      const directory = path.join(this.pluginDirectory, saved.id, version)
      const manifest = await readManifest(directory)
      if (manifest.id !== saved.id || manifest.version !== version) {
        throw new Error('插件清单与安装索引不一致。')
      }
      if (saved.pending?.action === 'uninstall') {
        await rm(path.join(this.pluginDirectory, saved.id), { recursive: true, force: true })
        return
      }
      const previousVersion =
        saved.pending?.action === 'update' ? saved.version : saved.previousVersion
      this.records.set(saved.id, {
        ...manifest,
        source: 'user',
        enabled: resolveEnabledAfterPending(saved),
        status: 'disabled',
        directory,
        ...(previousVersion ? { previousVersion } : {}),
      })
    } catch (error) {
      // 损坏的扩展保留在列表中以便界面修复，不阻塞核心启动。
      requirePluginId(saved.id)
      this.records.set(saved.id, {
        ...saved,
        source: 'user',
        status: 'error',
        error: formatPluginError(error),
        directory: path.join(this.pluginDirectory, saved.id, saved.version),
      })
    }
  }

  private async activateEnabledGraph(savedById: ReadonlyMap<string, PluginRecord>): Promise<void> {
    const enabledRecords = [...this.records.values()].filter(item => item.enabled)
    const visited = new Set<string>()

    const startNode = async (item: PluginRecord): Promise<void> => {
      if (visited.has(item.id)) return
      visited.add(item.id)
      const dependencyIds = Object.keys(item.dependencies ?? {})
      await runSequential(dependencyIds, async depId => {
        const dependency = this.records.get(depId)
        if (dependency?.enabled) await startNode(dependency)
      })
      await this.activateOnStartup(item, savedById.get(item.id))
    }

    await runSequential(enabledRecords, startNode)
  }

  private async activateOnStartup(
    item: PluginRecord,
    saved: PluginRecord | undefined,
  ): Promise<void> {
    try {
      await this.activateRecord(item)
    } catch (error) {
      item.status = 'error'
      item.error = formatPluginError(error)
      if (!item.previousVersion || saved?.pending?.action !== 'update') return
      try {
        const fallbackDir = path.join(this.pluginDirectory, item.id, item.previousVersion)
        const restored: PluginRecord = {
          ...(await readManifest(fallbackDir)),
          source: 'user',
          enabled: true,
          status: 'disabled',
          directory: fallbackDir,
        }
        await this.activateRecord(restored)
        restored.error = `升级未生效，已恢复上一版本：${formatPluginError(error)}`
        this.records.set(restored.id, restored)
      } catch (restoreError) {
        item.error += `；恢复失败：${formatPluginError(restoreError)}`
      }
    }
  }

  private async stageCandidatePackage(sourceDirectory: string): Promise<StagedInstallCandidate> {
    const source = await resolveRealPath(sourceDirectory)
    const manifest = await readManifest(source)
    if ((this.config.builtin ?? []).some(item => item.id === manifest.id)) {
      throw new Error('不能用用户插件覆盖内置核心插件。')
    }
    const previous = this.records.get(manifest.id)
    if (previous?.version === manifest.version) {
      throw new Error('此版本已安装，请使用新版本号发布修改。')
    }
    if (previous?.status === 'pending') {
      throw new Error('此插件存在待重启操作，请先重新启动应用。')
    }
    this.assertDependenciesSatisfied(manifest)
    const busyReason = previous?.enabled ? await this.checkBusyOrDependents(previous.id) : undefined
    const parent = path.join(this.pluginDirectory, manifest.id)
    if (normalizePathKey(parent).startsWith(`${normalizePathKey(source)}${path.sep}`)) {
      throw new Error('安装来源不能包含插件安装目录。')
    }
    const temporaryDir = path.join(parent, `.candidate-${randomUUID()}`)
    const destination = path.join(parent, manifest.version)
    await mkdir(parent, { recursive: true })
    try {
      await copyPlugin(source, temporaryDir)
      await readManifest(temporaryDir)
      await renameWithRetry(temporaryDir, destination)
    } finally {
      await rm(temporaryDir, TEMP_CLEANUP_RETRY_OPTIONS)
    }
    return { manifest, previous, destination, busyReason }
  }

  private async applyStagedCandidate(staged: StagedInstallCandidate): Promise<MydshPluginInfo> {
    const { manifest, previous, destination, busyReason } = staged
    if (previous !== undefined && busyReason !== undefined) {
      previous.pending = { action: 'update', version: manifest.version }
      previous.status = 'pending'
      previous.error = busyReason
      await this.persist()
      return this.createSnapshot(previous)
    }
    if (previous !== undefined) {
      try {
        await this.deactivateRecord(previous)
      } catch (error) {
        previous.pending = { action: 'update', version: manifest.version }
        previous.status = 'pending'
        previous.error = formatPluginError(error)
        await this.persist()
        return this.createSnapshot(previous)
      }
    }
    const candidate: PluginRecord = {
      ...manifest,
      source: 'user',
      enabled: previous?.enabled ?? true,
      status: 'disabled',
      directory: destination,
      ...(previous ? { previousVersion: previous.version } : {}),
    }
    return this.activateOrRestoreInstall(candidate, previous, destination)
  }

  private async activateOrRestoreInstall(
    candidate: PluginRecord,
    previous: PluginRecord | undefined,
    destination: string,
  ): Promise<MydshPluginInfo> {
    try {
      if (candidate.enabled) await this.activateRecord(candidate)
      this.records.set(candidate.id, candidate)
      await this.persist()
      return this.createSnapshot(candidate)
    } catch (error) {
      await this.deactivateRecord(candidate).catch(() => {})
      await rm(destination, { recursive: true, force: true })
      if (previous !== undefined) {
        this.records.set(previous.id, previous)
        if (previous.enabled) {
          await this.activateRecord(previous).catch(failure => {
            previous.status = 'error'
            previous.error = formatPluginError(failure)
          })
        }
      } else {
        this.records.delete(candidate.id)
      }
      await this.persist()
      throw new Error(`插件安装失败，已保留原版本：${formatPluginError(error)}`, { cause: error })
    }
  }

  private async tryDeactivateForDisable(item: PluginRecord): Promise<void> {
    try {
      await this.deactivateRecord(item)
      item.enabled = false
      delete item.pending
      delete item.error
    } catch {
      item.pending = { action: 'disable' }
    }
  }

  private async swapToPreviousVersion(
    current: PluginRecord,
    manifest: MydshPluginManifest,
    directory: string,
  ): Promise<MydshPluginInfo> {
    const replacement: PluginRecord = {
      ...manifest,
      source: 'user',
      enabled: current.enabled,
      status: 'disabled',
      directory,
      previousVersion: current.version,
    }
    await this.deactivateRecord(current)
    try {
      if (replacement.enabled) await this.activateRecord(replacement)
    } catch (error) {
      if (current.enabled) await this.activateRecord(current)
      throw error
    }
    this.records.set(current.id, replacement)
    await this.persist()
    return this.createSnapshot(replacement)
  }

  private async activateRecord(item: PluginRecord): Promise<void> {
    if (this.fibers.has(item.id)) return
    this.assertDependenciesSatisfied(item)
    if (!item.backend) {
      this.activeFrontend.add(item.id)
      item.status = 'active'
      delete item.error
      return
    }
    const fiber = await mountBackendPluginFiber({
      ctx: this.ctx,
      home: this.config.home,
      item,
    })
    this.fibers.set(item.id, fiber)
    item.status = fiber.state === FIBER_STATE_ACTIVE ? 'active' : 'waiting'
    delete item.error
  }

  private async deactivateRecord(item: PluginRecord): Promise<void> {
    const fiber = this.fibers.get(item.id)
    if (fiber !== undefined) {
      try {
        await disposeFiberWithTimeout(fiber)
        this.fibers.delete(item.id)
      } catch (error) {
        item.status = 'pending'
        item.error = `资源释放失败，需要重启：${formatPluginError(error)}`
        throw error
      }
    }
    this.activeFrontend.delete(item.id)
    item.status = 'disabled'
  }

  private createSnapshot(item: PluginRecord): MydshPluginInfo {
    const running = item.backend
      ? this.fibers.get(item.id)?.state === FIBER_STATE_ACTIVE
      : this.activeFrontend.has(item.id)
    return structuredClone({ ...item, running })
  }

  private assertDependenciesSatisfied(manifest: MydshPluginManifest): void {
    for (const [depId, requiredVersion] of Object.entries(manifest.dependencies ?? {})) {
      const target =
        this.records.get(depId) ?? this.config.builtin?.find(plugin => plugin.id === depId)
      const isActive =
        target !== undefined &&
        target.enabled &&
        (target.status === 'active' || target.status === 'waiting')
      if (!isActive) {
        throw new Error(`请先启用依赖插件：${depId}`)
      }
      if (requiredVersion !== '*' && target.version !== requiredVersion) {
        throw new Error(`依赖插件 ${depId} 需要版本 ${requiredVersion}，当前是 ${target.version}。`)
      }
    }
  }

  private async checkBusyOrDependents(id: string): Promise<string | undefined> {
    const dependents = [...this.records.values()].filter(
      item => item.id !== id && item.enabled && id in (item.dependencies ?? {}),
    )
    if (dependents.length > 0) {
      throw new Error(`请先停用依赖此插件的扩展：${dependents.map(item => item.name).join('、')}`)
    }
    return this.config.isBusy?.(id)
  }

  private requireUserRecord(id: string): PluginRecord {
    requirePluginId(id)
    if (this.config.builtin?.some(item => item.id === id)) {
      throw new Error('核心插件随运行核心管理，不能通过扩展操作修改。')
    }
    const item = this.records.get(id)
    if (item === undefined) throw new Error('找不到此插件。')
    return item
  }

  private persist(): Promise<void> {
    const plugins = [...this.records.values()].map(item => {
      const { running: _running, ...record } = item as MydshPluginInfo
      return record
    })
    return atomicJson(this.indexFile, { version: 1, plugins }).then(() => {
      this.config.onChange?.()
    })
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    if (this.isClosing) {
      return Promise.reject(new Error('运行时正在退出，不能更改插件。'))
    }
    const next = this.operationQueue.then(operation)
    this.operationQueue = next.catch(() => {})
    return next
  }
}
