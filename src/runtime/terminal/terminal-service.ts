/**
 * 桌面交互终端核心服务：运行在后台 Runtime 进程，负责管理每个窗口归属的 PTY 进程、
 * 合并高频输出流并在退出或释放时确保进程树完整回收。
 * 本模块拥有已分配的 PTY 句柄、事件订阅与输出合并定时器，调用方须在服务销毁时调用 `dispose()`。
 */

import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import type { ProjectTaskLaunch } from '../../shared/project-tasks.ts'
import {
  DESKTOP_TERMINAL_LIMITS,
  type DesktopTerminalCreateRequest,
  type DesktopTerminalDescriptor,
  type DesktopTerminalEvent,
} from '../../shared/terminal.ts'
import {
  buildTerminalEnvironment,
  parseBoundedInteger,
  parseCreateRequest,
  parseTerminalId,
  parseTerminalInput,
  resolveLoginShell,
  type TerminalShellSpec,
} from './shell-resolver.ts'

export { resolveLoginShell, type TerminalShellSpec } from './shell-resolver.ts'

interface Disposable {
  dispose(): void
}

/** 底层 PTY 进程句柄抽象，由具体子进程运行时适配并提供读写、缩放与终止能力。 */
export interface TerminalProcess {
  readonly pid: number
  onData(listener: (data: string) => void): Disposable
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): Disposable
  write(data: string): void | Promise<void>
  resize(columns: number, rows: number): void | Promise<void>
  kill(signal?: string): void | Promise<void>
}

/** 启动单条交互终端或项目任务终端所需的完整进程参数。 */
export interface TerminalSpawnOptions {
  executable: string
  args: readonly string[]
  cwd: string
  env: Record<string, string>
  columns: number
  rows: number
}

/** 负责实际拉起 PTY 进程的工厂函数类型。 */
export type TerminalProcessFactory = (
  options: TerminalSpawnOptions,
) => TerminalProcess | Promise<TerminalProcess>

/** 后台终端服务对外公开的生命周期与交互契约；事件订阅取消不销毁已创建的终端。 */
export interface TerminalService {
  create(
    ownerId: number,
    input: unknown,
    task?: ProjectTaskLaunch,
  ): Promise<DesktopTerminalDescriptor>
  ready(ownerId: number, id: unknown): void
  write(ownerId: number, id: unknown, input: unknown): void | Promise<void>
  resize(ownerId: number, id: unknown, columns: unknown, rows: unknown): void | Promise<void>
  close(ownerId: number, id: unknown): Promise<void>
  dispose(): Promise<void>
}

/** 创建终端服务实例所需的事件推送、项目目录解析与进程工厂配置。 */
export interface TerminalServiceOptions {
  onEvent: (event: DesktopTerminalEvent) => void
  resolveProjectDirectory: (projectId: unknown) => string
  processFactory: TerminalProcessFactory
  resolveShell?: () => TerminalShellSpec
}

type ResolvedTerminalLaunch =
  | {
      readonly kind: 'shell'
      readonly title: string
      readonly executable: string
      readonly args: readonly string[]
      readonly cwd: string
      readonly env: Record<string, string>
    }
  | {
      readonly kind: 'task'
      readonly title: string
      readonly taskId: string
      readonly allowConcurrent: boolean
      readonly executable: string
      readonly args: readonly string[]
      readonly cwd: string
      readonly env: Record<string, string>
    }

const OUTPUT_COALESCE_INTERVAL_MS = 16
const OUTPUT_COALESCE_CHAR_THRESHOLD = 32 * 1024

class TerminalSession {
  readonly id: string
  readonly ownerId: number
  readonly process: TerminalProcess
  readonly taskId: string | undefined

  private isAttached = false
  private isDetached = false
  private pendingOutput = ''
  private coalesceBuffer: string[] = []
  private coalesceLength = 0
  private coalesceTimer: ReturnType<typeof setTimeout> | undefined
  private pendingExit: Extract<DesktopTerminalEvent, { type: 'exit' }> | undefined
  private dataSubscription: Disposable | undefined
  private exitSubscription: Disposable | undefined
  private readonly emit: (event: DesktopTerminalEvent) => void
  private readonly onUnregister: (session: TerminalSession) => void

  constructor(options: {
    readonly id: string
    readonly ownerId: number
    readonly process: TerminalProcess
    readonly taskId?: string | undefined
    readonly emit: (event: DesktopTerminalEvent) => void
    readonly onUnregister: (session: TerminalSession) => void
  }) {
    this.id = options.id
    this.ownerId = options.ownerId
    this.process = options.process
    this.taskId = options.taskId
    this.emit = options.emit
    this.onUnregister = options.onUnregister
  }

  bindProcessListeners(): void {
    this.dataSubscription = this.process.onData(chunk => {
      this.handleData(chunk)
    })
    this.exitSubscription = this.process.onExit(exit => {
      this.handleExit(exit)
    })
  }

  markReady(): void {
    if (this.isAttached || this.isDetached) return
    this.isAttached = true
    if (this.pendingOutput.length > 0) {
      const buffered = this.pendingOutput
      this.pendingOutput = ''
      this.emit({ type: 'data', terminalId: this.id, data: buffered })
    }
    if (this.pendingExit !== undefined) {
      const exitEvent = this.pendingExit
      this.emit(exitEvent)
      this.releaseSubscriptions()
      this.onUnregister(this)
    }
  }

  releaseSubscriptions(): void {
    if (this.isDetached) return
    this.isDetached = true
    this.clearCoalesceTimer()
    this.coalesceBuffer.length = 0
    this.coalesceLength = 0
    this.dataSubscription?.dispose()
    this.dataSubscription = undefined
    this.exitSubscription?.dispose()
    this.exitSubscription = undefined
  }

  private clearCoalesceTimer(): void {
    if (this.coalesceTimer !== undefined) {
      clearTimeout(this.coalesceTimer)
      this.coalesceTimer = undefined
    }
  }

  private flushCoalesced(): void {
    this.clearCoalesceTimer()
    if (this.coalesceBuffer.length === 0) return
    const merged = this.coalesceBuffer.join('')
    this.coalesceBuffer.length = 0
    this.coalesceLength = 0
    if (this.isAttached && !this.isDetached) {
      this.emit({ type: 'data', terminalId: this.id, data: merged })
    }
  }

  private handleData(chunk: string): void {
    if (this.isDetached) return
    if (!this.isAttached) {
      this.pendingOutput = `${this.pendingOutput}${chunk}`.slice(
        -DESKTOP_TERMINAL_LIMITS.maxPendingOutputCharacters,
      )
      return
    }
    // 首包直接发送保证键入回显零延迟；16ms 窗口内的高频批量输出合并投递，降低 IPC 负载。
    if (this.coalesceTimer === undefined) {
      this.emit({ type: 'data', terminalId: this.id, data: chunk })
      this.coalesceTimer = setTimeout(() => {
        this.flushCoalesced()
      }, OUTPUT_COALESCE_INTERVAL_MS)
      this.coalesceTimer.unref?.()
      return
    }
    this.coalesceBuffer.push(chunk)
    this.coalesceLength += chunk.length
    if (this.coalesceLength >= OUTPUT_COALESCE_CHAR_THRESHOLD) {
      this.flushCoalesced()
    }
  }

  private handleExit(exit: { exitCode: number; signal?: number }): void {
    if (this.isDetached) return
    this.dataSubscription?.dispose()
    this.dataSubscription = undefined
    this.flushCoalesced()
    this.pendingExit = {
      type: 'exit',
      terminalId: this.id,
      exitCode: exit.exitCode,
      ...(exit.signal === undefined ? {} : { signal: exit.signal }),
    }
    if (this.isAttached) {
      this.emit(this.pendingExit)
      this.releaseSubscriptions()
      this.onUnregister(this)
    }
  }
}

class DesktopTerminalService implements TerminalService {
  private readonly sessions = new Map<string, TerminalSession>()
  private readonly pendingTaskIds = new Set<string>()
  private readonly creating = new Set<Promise<DesktopTerminalDescriptor>>()
  private readonly closing = new Map<string, Promise<void>>()
  private readonly allocationCleanupFailures: unknown[] = []
  private readonly onEvent: (event: DesktopTerminalEvent) => void
  private readonly resolveProjectDirectory: (projectId: unknown) => string
  private readonly processFactory: TerminalProcessFactory
  private readonly resolveShell: () => TerminalShellSpec
  private isDisposed = false
  private pendingCreateCount = 0
  private disposePromise: Promise<void> | undefined

  constructor(options: TerminalServiceOptions) {
    this.onEvent = options.onEvent
    this.resolveProjectDirectory = options.resolveProjectDirectory
    this.processFactory = options.processFactory
    this.resolveShell = options.resolveShell ?? resolveLoginShell
  }

  create(
    ownerId: number,
    input: unknown,
    task?: ProjectTaskLaunch,
  ): Promise<DesktopTerminalDescriptor> {
    const pending = this.allocateSession(ownerId, input, task)
    this.creating.add(pending)
    void pending.then(
      () => this.creating.delete(pending),
      () => this.creating.delete(pending),
    )
    return pending
  }

  ready(ownerId: number, idInput: unknown): void {
    this.requireOwnedSession(ownerId, idInput).markReady()
  }

  write(ownerId: number, idInput: unknown, input: unknown): void | Promise<void> {
    const session = this.requireOwnedSession(ownerId, idInput)
    return session.process.write(parseTerminalInput(input))
  }

  resize(
    ownerId: number,
    idInput: unknown,
    columnsInput: unknown,
    rowsInput: unknown,
  ): void | Promise<void> {
    const session = this.requireOwnedSession(ownerId, idInput)
    const columns = parseBoundedInteger(
      columnsInput,
      '终端列数',
      DESKTOP_TERMINAL_LIMITS.minColumns,
      DESKTOP_TERMINAL_LIMITS.maxColumns,
    )
    const rows = parseBoundedInteger(
      rowsInput,
      '终端行数',
      DESKTOP_TERMINAL_LIMITS.minRows,
      DESKTOP_TERMINAL_LIMITS.maxRows,
    )
    return session.process.resize(columns, rows)
  }

  close(ownerId: number, idInput: unknown): Promise<void> {
    return this.terminateSession(this.requireOwnedSession(ownerId, idInput))
  }

  dispose(): Promise<void> {
    if (this.disposePromise !== undefined) return this.disposePromise
    this.isDisposed = true
    this.disposePromise = this.runDispose()
    return this.disposePromise
  }

  private emitEvent(event: DesktopTerminalEvent): void {
    if (!this.isDisposed) this.onEvent(event)
  }

  private unregisterSession(session: TerminalSession): void {
    if (this.sessions.get(session.id) !== session) return
    session.releaseSubscriptions()
    this.sessions.delete(session.id)
  }

  private requireOwnedSession(ownerId: number, idInput: unknown): TerminalSession {
    const id = parseTerminalId(idInput)
    const session = this.sessions.get(id)
    if (session === undefined || session.ownerId !== ownerId) {
      throw new Error('终端不存在或不属于当前窗口')
    }
    return session
  }

  private resolveLaunch(
    request: DesktopTerminalCreateRequest,
    task: ProjectTaskLaunch | undefined,
  ): ResolvedTerminalLaunch {
    if (request.taskId === undefined) {
      const shell = this.resolveShell()
      return {
        kind: 'shell',
        // 去掉 Windows 可执行扩展名，使标签名称与 POSIX 下的 zsh/bash 保持一致。
        title: basename(shell.executable).replace(/\.exe$/iu, ''),
        executable: shell.executable,
        args: shell.args,
        cwd: this.resolveProjectDirectory(request.projectId),
        env: buildTerminalEnvironment(),
      }
    }
    if (task === undefined || task.taskId !== request.taskId) {
      throw new Error('项目任务尚未由桌面确认')
    }
    return {
      kind: 'task',
      title: task.name,
      taskId: task.taskId,
      allowConcurrent: task.allowConcurrent,
      executable: task.executable,
      args: task.args,
      cwd: task.cwd,
      env: buildTerminalEnvironment(task.env),
    }
  }

  private reserveExclusiveTask(launch: ResolvedTerminalLaunch): string | undefined {
    if (launch.kind !== 'task' || launch.allowConcurrent) return undefined
    const isRunning =
      this.pendingTaskIds.has(launch.taskId) ||
      [...this.sessions.values()].some(session => session.taskId === launch.taskId)
    if (isRunning) throw new Error('该项目任务已经在终端中运行')
    this.pendingTaskIds.add(launch.taskId)
    return launch.taskId
  }

  private async cleanupUnregisteredProcess(
    processHandle: TerminalProcess,
    originalError: unknown,
  ): Promise<never> {
    let cleanupError: unknown
    let hasCleanupError = false
    try {
      await processHandle.kill()
    } catch (error) {
      cleanupError = error
      hasCleanupError = true
      this.allocationCleanupFailures.push(error)
    }
    if (hasCleanupError) {
      throw new AggregateError([originalError, cleanupError], '终端分配失败且清理未完成', {
        cause: cleanupError,
      })
    }
    throw originalError
  }

  private async allocateSession(
    ownerId: number,
    input: unknown,
    task: ProjectTaskLaunch | undefined,
  ): Promise<DesktopTerminalDescriptor> {
    if (this.isDisposed) throw new Error('终端控制器已经关闭')
    if (this.sessions.size + this.pendingCreateCount >= DESKTOP_TERMINAL_LIMITS.maxTerminals) {
      throw new Error(`一个窗口最多同时打开 ${String(DESKTOP_TERMINAL_LIMITS.maxTerminals)} 个终端`)
    }
    const request = parseCreateRequest(input)
    this.pendingCreateCount += 1
    let reservedTaskId: string | undefined
    let processHandle: TerminalProcess | undefined
    let isRegistered = false
    try {
      const launch = this.resolveLaunch(request, task)
      reservedTaskId = this.reserveExclusiveTask(launch)
      processHandle = await this.processFactory({
        executable: launch.executable,
        args: launch.args,
        cwd: launch.cwd,
        env: launch.env,
        columns: request.columns,
        rows: request.rows,
      })
      if (this.isDisposed) throw new Error('终端窗口已经关闭')

      const id = randomUUID()
      const session = new TerminalSession({
        id,
        ownerId,
        process: processHandle,
        ...(launch.kind === 'task' ? { taskId: launch.taskId } : {}),
        emit: event => this.emitEvent(event),
        onUnregister: target => this.unregisterSession(target),
      })
      this.sessions.set(id, session)
      isRegistered = true
      session.bindProcessListeners()
      return {
        id,
        pid: processHandle.pid,
        kind: launch.kind,
        title: launch.title,
        ...(launch.kind === 'task' ? { taskId: launch.taskId } : {}),
      }
    } catch (error) {
      if (processHandle !== undefined && !isRegistered) {
        return this.cleanupUnregisteredProcess(processHandle, error)
      }
      throw error
    } finally {
      this.pendingCreateCount -= 1
      if (reservedTaskId !== undefined) this.pendingTaskIds.delete(reservedTaskId)
    }
  }

  private terminateSession(session: TerminalSession): Promise<void> {
    const existing = this.closing.get(session.id)
    if (existing !== undefined) return existing
    const task = Promise.resolve()
      .then(() => session.process.kill())
      .then(() => {
        this.unregisterSession(session)
      })
    this.closing.set(session.id, task)
    void task.then(
      () => this.closing.delete(session.id),
      () => this.closing.delete(session.id),
    )
    return task
  }

  private async runDispose(): Promise<void> {
    const activeCloses = [...this.sessions.values()].map(session => this.terminateSession(session))
    // 等待分配中的 PTY 感知 isDisposed 并完成自清理，避免服务退出后遗留孤儿进程。
    await Promise.allSettled(this.creating)
    const settled = await Promise.allSettled([...activeCloses, ...this.closing.values()])
    const failures = settled
      .filter((entry): entry is PromiseRejectedResult => entry.status === 'rejected')
      .map(entry => entry.reason as unknown)
    failures.push(...this.allocationCleanupFailures)
    if (failures.length > 0) {
      throw new AggregateError(failures, '终端进程清理失败')
    }
  }
}

/**
 * 创建后台桌面终端服务实例，负责校验请求、隔离窗口归属并统一回收所有 PTY 进程。
 * 调用方在 Runtime 停止时必须等待返回实例的 `dispose()` 完成。
 */
export function createTerminalService(options: TerminalServiceOptions): TerminalService {
  return new DesktopTerminalService(options)
}
