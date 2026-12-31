/**
 * MyDSH 插件源码转换工作区控制器：运行在后台 Runtime 进程，负责管理转换任务记录、
 * 隔离来源副本、触发静态构建验证及将未篡改产物移交插件管理器安装。
 * 拥有每个在途转换任务的 `AbortController` 跟踪表，须在运行核心退出时由 `dispose()` 中止并等待收尾。
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import type { ConversionRecord, ConversionSource, MydshPluginServicesConfig } from './contracts.ts'
import { executeValidationPipeline } from './converter-pipeline.ts'
import { acquireConversionSource, PluginToolchainRunner } from './converter-runner.ts'
import { atomicJson, directoryDigest } from './files.ts'
import type { MydshPluginManager } from './manager.ts'

const CONVERSION_ID_PATTERN = /^[a-f0-9-]{36}$/u

function linkAbortSignal(
  externalSignal: AbortSignal | undefined,
  controller: AbortController,
): () => void {
  const onAbort = (): void => {
    controller.abort(externalSignal?.reason)
  }
  if (externalSignal?.aborted) onAbort()
  else externalSignal?.addEventListener('abort', onAbort, { once: true })
  return () => {
    externalSignal?.removeEventListener('abort', onAbort)
  }
}

/**
 * 提供插件源码准备、静态验证与产物安装编排；实际源码重写由 Agent 通过普通文件工具完成。
 */
export class MydshPluginConverter {
  private readonly activeTasks = new Map<string, AbortController>()
  private readonly idleWaiters = new Set<() => void>()
  private readonly runner: PluginToolchainRunner
  private isClosing = false

  constructor(
    private readonly manager: MydshPluginManager,
    private readonly config: MydshPluginServicesConfig,
  ) {
    this.runner = new PluginToolchainRunner(config)
  }

  /** 列出工作区中所有已落盘的转换任务记录，按创建时间倒序排列。 */
  async list(): Promise<ConversionRecord[]> {
    const conversionsRoot = path.join(this.config.home, 'conversions')
    await mkdir(conversionsRoot, { recursive: true })
    const entryNames = (await readdir(conversionsRoot)).filter(id => CONVERSION_ID_PATTERN.test(id))
    const settled = await Promise.all(
      entryNames.map(id =>
        this.readRecord(id).catch(() => {
          // 未完成准备或损坏的目录不视为可继续的转换任务。
          return undefined
        }),
      ),
    )
    return settled
      .filter((record): record is ConversionRecord => record !== undefined)
      .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))
  }

  /**
   * 为本地目录、HTTPS Git 仓库或精确版本 npm 包创建独立源码副本并落盘转换任务记录。
   * 失败或取消时自动清理本次创建的任务工作目录。
   * @throws 运行时正在退出、来源校验失败或复制/拉取中止时抛出中文错误。
   */
  async prepare(source: ConversionSource, signal?: AbortSignal): Promise<ConversionRecord> {
    if (this.isClosing) {
      throw new Error('运行时正在退出，不能创建转换任务。')
    }
    const id = randomUUID()
    const root = this.taskRoot(id)
    const directory = path.join(root, 'source')
    const controller = new AbortController()
    const unlinkAbort = linkAbortSignal(signal, controller)
    this.activeTasks.set(id, controller)
    try {
      controller.signal.throwIfAborted()
      await mkdir(root, { recursive: true })
      const revision = await acquireConversionSource({
        source,
        root,
        directory,
        home: this.config.home,
        runner: this.runner,
        signal: controller.signal,
      })
      const record: ConversionRecord = {
        id,
        source,
        revision,
        directory,
        status: 'prepared',
        createdAt: new Date().toISOString(),
      }
      await atomicJson(path.join(root, 'task.json'), record)
      return record
    } catch (error) {
      await rm(root, { recursive: true, force: true })
      throw error
    } finally {
      unlinkAbort()
      this.completeTask(id)
    }
  }

  /**
   * 对改写后的源码执行 TypeScript、esbuild、Typert 与语法验证，生成带联合摘要的候选产物。
   * 失败时清除半成品产物并把错误写回任务记录，源码目录保留供继续修复。
   * @throws 任务正在执行、运行时退出中或任一构建校验失败时抛出中文错误。
   */
  async validate(id: string, signal?: AbortSignal): Promise<ConversionRecord> {
    if (this.isClosing || this.activeTasks.has(id)) {
      throw new Error('此转换任务正在执行，或运行时正在退出。')
    }
    const record = await this.readRecord(id)
    const root = this.taskRoot(id)
    const artifactDirectory = path.join(root, 'artifact')
    const controller = new AbortController()
    const unlinkAbort = linkAbortSignal(signal, controller)
    this.activeTasks.set(id, controller)

    record.status = 'validating'
    delete record.error
    delete record.digest
    delete record.artifact
    try {
      controller.signal.throwIfAborted()
      await this.saveRecord(record)
      await executeValidationPipeline({
        record,
        root,
        artifactDirectory,
        runner: this.runner,
        toolchainDirectory: this.config.toolchainDirectory,
        signal: controller.signal,
      })
      record.digest = await this.computeCombinedDigest(record.directory, artifactDirectory)
      record.artifact = artifactDirectory
      record.status = 'validated'
      await this.saveRecord(record)
      return record
    } catch (error) {
      record.status = 'failed'
      record.error = error instanceof Error ? error.message : String(error)
      await rm(artifactDirectory, { recursive: true, force: true })
      await this.saveRecord(record)
      throw error
    } finally {
      try {
        await rm(path.join(root, '.typert-workspace'), { recursive: true, force: true })
      } finally {
        unlinkAbort()
        this.completeTask(id)
      }
    }
  }

  /**
   * 复核源码与产物在验证后未被篡改，并将验证产物移交插件管理器完成安装。
   * @throws 任务尚未通过验证或验证后源码/产物发生变化时抛出中文错误。
   */
  async install(id: string): Promise<ConversionRecord> {
    const record = await this.readRecord(id)
    if (
      this.activeTasks.has(id) ||
      record.status !== 'validated' ||
      !record.digest ||
      !record.artifact
    ) {
      throw new Error('请先完成插件验证，再安装转换产物。')
    }
    const artifactDirectory = path.join(this.taskRoot(id), 'artifact')
    const currentDigest = await this.computeCombinedDigest(record.directory, artifactDirectory)
    if (record.digest !== currentDigest) {
      throw new Error('源码或产物在验证后发生变化，请重新验证。')
    }
    await this.manager.install(artifactDirectory)
    record.status = 'installed'
    await this.saveRecord(record)
    return record
  }

  /** 中止指定转换任务的在途子进程操作。 */
  cancel(id: string): void {
    this.activeTasks.get(id)?.abort(new Error('用户已取消插件转换。'))
  }

  /** 标记关闭态、中止全部在途转换任务并等待所有子进程与清理工作退出。 */
  async dispose(): Promise<void> {
    this.isClosing = true
    for (const controller of this.activeTasks.values()) {
      controller.abort(new Error('运行时正在退出。'))
    }
    if (this.activeTasks.size > 0) {
      await new Promise<void>(resolve => {
        this.idleWaiters.add(resolve)
      })
    }
  }

  private async computeCombinedDigest(
    sourceDirectory: string,
    artifactDirectory: string,
  ): Promise<string> {
    const sourceDigest = await directoryDigest(sourceDirectory)
    const artifactDigest = await directoryDigest(artifactDirectory)
    return `${sourceDigest}:${artifactDigest}`
  }

  private completeTask(id: string): void {
    this.activeTasks.delete(id)
    if (this.activeTasks.size > 0) return
    for (const wake of this.idleWaiters) wake()
    this.idleWaiters.clear()
  }

  private taskRoot(id: string): string {
    if (!CONVERSION_ID_PATTERN.test(id)) {
      throw new Error('无效的转换任务标识。')
    }
    return path.join(this.config.home, 'conversions', id)
  }

  private async readRecord(id: string): Promise<ConversionRecord> {
    const root = this.taskRoot(id)
    const record = JSON.parse(
      await readFile(path.join(root, 'task.json'), 'utf8'),
    ) as ConversionRecord
    if (record.id !== id) {
      throw new Error('转换任务记录不一致。')
    }
    // 始终由任务根目录重新推导源码和产物路径，不信任磁盘 JSON 中可能被改写的路径字段。
    record.directory = path.join(root, 'source')
    if (record.artifact) record.artifact = path.join(root, 'artifact')
    return record
  }

  private saveRecord(record: ConversionRecord): Promise<void> {
    return atomicJson(path.join(this.taskRoot(record.id), 'task.json'), record)
  }
}
