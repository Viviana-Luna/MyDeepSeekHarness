/**
 * 运行核心向主进程发起的系统能力反向调用（`main-call`）桥接器。
 * 运行在 Electron 主进程；仅放行目录选择、窗口连接身份令牌、连接凭据封包与桌面自动化等
 * 白名单系统操作，施加单弹窗互斥、并发上限与取消传播，并在子进程退出或停止时回收在途调用。
 */

import { randomUUID } from 'node:crypto'
import type { UtilityProcess } from 'electron'
import { assertBoundedPayload, isRecord } from '../../shared/validation.ts'
import type { RuntimeSupervisorOptions } from './runtime-supervisor-types.ts'

const MAX_CALL_ID_LENGTH = 128
const MAX_CONCURRENT_SYSTEM_CALLS = 8
const CONNECTION_PAYLOAD_MAX_BYTES = 256 * 1024
const AUTOMATION_PAYLOAD_MAX_BYTES = 2 * 1024 * 1024

const CONNECTION_SYSTEM_METHODS = new Set([
  'ssh.seal',
  'ssh.open',
  'ssh.import-key',
  'database.seal',
  'database.open',
  'database.pick-sqlite',
])

/** 运行核心子进程发来的 `main-call` 请求消息结构。 */
export interface RuntimeMainCallMessage {
  readonly id?: unknown
  readonly method?: unknown
  readonly payload?: unknown
}

interface ActiveDirectoryPick {
  readonly child: UtilityProcess
  readonly id: string
  readonly controller: AbortController
  readonly task: Promise<string | null>
}

/** 调度单次 `main-call` 请求的上下文参数。 */
export interface HandleMainCallContext {
  readonly child: UtilityProcess
  readonly message: RuntimeMainCallMessage
  readonly isStopping: () => boolean
  readonly sendReply: (reply: {
    readonly type: 'main-result'
    readonly id: string
    readonly value?: unknown
    readonly error?: string
  }) => void
}

/**
 * 承载运行核心到主进程的白名单系统调用，并维护当次监督器代际的随机窗口连接令牌。
 */
export class RuntimeMainCallBridge {
  private readonly windowToken = randomUUID() + randomUUID()
  private readonly activeSystemCalls = new Map<string, AbortController>()
  private activeDirectoryPick: ActiveDirectoryPick | undefined

  constructor(private readonly options: RuntimeSupervisorOptions) {}

  get token(): string {
    return this.windowToken
  }

  cancel(child: UtilityProcess, id: unknown): void {
    if (this.activeDirectoryPick?.child === child && this.activeDirectoryPick.id === id) {
      this.activeDirectoryPick.controller.abort()
    }
    if (typeof id === 'string') {
      this.activeSystemCalls.get(id)?.abort()
    }
  }

  abortForChildExit(child: UtilityProcess, isActiveChild: boolean): void {
    if (this.activeDirectoryPick?.child === child) {
      this.activeDirectoryPick.controller.abort()
    }
    if (isActiveChild) {
      for (const controller of this.activeSystemCalls.values()) {
        controller.abort()
      }
    }
  }

  abortAllForStop(): Promise<unknown> | undefined {
    this.activeDirectoryPick?.controller.abort()
    for (const controller of this.activeSystemCalls.values()) {
      controller.abort()
    }
    return this.activeDirectoryPick?.task.catch(() => {})
  }

  async handle(context: HandleMainCallContext): Promise<void> {
    const { child, message, isStopping, sendReply } = context
    if (typeof message.id !== 'string' || message.id.length > MAX_CALL_ID_LENGTH) return
    const callId = message.id
    try {
      if (isStopping()) throw new Error('运行核心正在停止，不能开始系统操作')
      const value = await this.dispatchMethod(child, callId, message.method, message.payload)
      sendReply({ type: 'main-result', id: callId, value })
    } catch (error) {
      sendReply({
        type: 'main-result',
        id: callId,
        error: error instanceof Error ? error.message : '系统操作失败',
      })
    }
  }

  private async dispatchMethod(
    child: UtilityProcess,
    callId: string,
    method: unknown,
    payload: unknown,
  ): Promise<unknown> {
    if (method === 'directory.pick') {
      return this.executeDirectoryPick(child, callId, payload)
    }
    if (method === 'ssh.window-token') {
      if (!isRecord(payload) || Object.keys(payload).length !== 0) {
        throw new Error('桌面连接身份请求无效')
      }
      return this.windowToken
    }
    if (
      typeof method === 'string' &&
      (CONNECTION_SYSTEM_METHODS.has(method) || method.startsWith('automation.'))
    ) {
      return this.executeSystemHandler(callId, method, payload)
    }
    throw new Error('未知系统操作')
  }

  private async executeDirectoryPick(
    child: UtilityProcess,
    callId: string,
    payload: unknown,
  ): Promise<string | null> {
    if (!isRecord(payload) || Object.keys(payload).length !== 0) {
      throw new Error('目录选择不接受自定义系统参数')
    }
    const picker = this.options.pickDirectory
    if (picker === undefined) throw new Error('桌面目录选择不可用')
    if (this.activeDirectoryPick !== undefined) throw new Error('请先完成当前目录选择')

    const controller = new AbortController()
    const request: ActiveDirectoryPick = {
      child,
      id: callId,
      controller,
      task: Promise.resolve().then(() => picker(controller.signal)),
    }
    this.activeDirectoryPick = request
    try {
      const selectedPath = await request.task
      request.controller.signal.throwIfAborted()
      return selectedPath
    } finally {
      if (this.activeDirectoryPick === request) {
        this.activeDirectoryPick = undefined
      }
    }
  }

  private async executeSystemHandler(
    callId: string,
    method: string,
    payload: unknown,
  ): Promise<unknown> {
    const isAutomation = method.startsWith('automation.')
    const handler = isAutomation ? this.options.automationSystem : this.options.connectionSystem
    const maxBytes = isAutomation ? AUTOMATION_PAYLOAD_MAX_BYTES : CONNECTION_PAYLOAD_MAX_BYTES
    if (
      !isRecord(payload) ||
      handler === undefined ||
      this.activeSystemCalls.size >= MAX_CONCURRENT_SYSTEM_CALLS ||
      this.activeSystemCalls.has(callId)
    ) {
      throw new Error(
        isAutomation ? '桌面自动化服务不可用或并发请求过多' : '连接凭据服务不可用或请求过多',
      )
    }
    assertBoundedPayload(payload, maxBytes)
    const controller = new AbortController()
    this.activeSystemCalls.set(callId, controller)
    try {
      const value = await handler(method, payload, controller.signal)
      controller.signal.throwIfAborted()
      return value
    } finally {
      if (this.activeSystemCalls.get(callId) === controller) {
        this.activeSystemCalls.delete(callId)
      }
    }
  }
}
