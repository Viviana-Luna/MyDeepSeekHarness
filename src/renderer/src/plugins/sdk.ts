/**
 * 用户扩展的公开前端 SDK 入口（`@mydsh/ui`）：运行于 renderer，由宿主共享实例注入给插件，
 * 同时作为 `packages/ui-sdk/build.mjs` 提取声明闭包的唯一入口。
 * 本模块仅维护递增请求序号，单次取消与流订阅均由调用方按插件生命周期释放。
 */
export {
  MydshSlots,
  type ActionSlot,
  type IslandContribution,
  type IslandPlacement,
  type IslandPresentationProps,
  type IslandScope,
  type IslandVisibility,
  type ModeContribution,
  type OverlayContribution,
  type SettingsContribution,
  type SettingsPageProps,
  type ToolResultProps,
} from './registry.ts'
export { PluginActions, PluginBoundary, useIslands, useModes, useUiRuntime } from './react.tsx'
export { useWorkspaceSnapshot, useWorkspaceStore } from '../hooks/useWorkspace.ts'
export { useProjectWorkspace } from '../features/project-workspace/ProjectWorkspaceProvider.tsx'
export { getDesktopBridge } from '../services/desktop.ts'

import { getDesktopBridge } from '../services/desktop.ts'

const MAX_REMOTE_CALL_SEQUENCE = 999_999_999_999
let remoteCallSequence = 0

function createAbortError(): DOMException {
  return new DOMException('调用已取消', 'AbortError')
}

function allocateCallId(): string {
  if (remoteCallSequence >= MAX_REMOTE_CALL_SEQUENCE) {
    throw new Error('本页调用编号已耗尽，请重新启动 MyDSH')
  }
  remoteCallSequence += 1
  return String(remoteCallSequence)
}

/**
 * 调用运行时公开业务端点，参数由后台 Typert 校验。
 * 传入 `signal` 时通过递增请求编号通知主进程取消对应后台调用；取消后立即以 `AbortError`
 * 拒绝且不在重连时重放。插件应在停用清理时触发对应 `AbortController.abort()`。
 */
export function callRemote(
  endpoint: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  if (signal?.aborted) return Promise.reject(createAbortError())

  const { remote } = getDesktopBridge()
  if (signal === undefined) return remote.call(endpoint, args)

  let callId: string
  try {
    callId = allocateCallId()
  } catch (error) {
    return Promise.reject(error)
  }

  // 先发出请求再注册取消，确保主进程收到 cancelCall 时可定位到同一条活动调用。
  const remotePromise = remote.call(endpoint, args, callId)
  return new Promise((resolve, reject) => {
    const handleAbort = () => {
      void remote.cancelCall(callId).catch(() => undefined)
      reject(createAbortError())
    }
    signal.addEventListener('abort', handleAbort, { once: true })
    if (signal.aborted) handleAbort()
    // 消费远端迟到的结果或拒绝，避免本地提前取消后产生未处理的 Promise 拒绝。
    remotePromise.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', handleAbort)
    })
  })
}

/**
 * 订阅运行时公开逻辑流，返回取消订阅函数。
 * 插件级订阅请配合 `ctx.effect(() => followRemote(...))` 在停用时释放。
 */
export function followRemote(
  endpoint: string,
  args: Record<string, unknown>,
  onItem: (value: unknown) => void,
  onError: (message: string) => void,
): () => void {
  return getDesktopBridge().remote.follow(endpoint, args, onItem, onError)
}
