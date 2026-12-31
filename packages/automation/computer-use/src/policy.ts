/**
 * 桌面 Computer Use 会话授权与截帧归属管理：按会话维护已批准目标作用域、当前活跃目标与最近截帧索引，
 * 并提供不可信窗口文本清洗与严格窗口匹配校验。
 * 运行在后台 Runtime；所有授权仅驻留内存，随会话释放、归档或插件停用自动清空。
 */
import type { Context } from '@deepseek-ai/cordis'
import '@mydsh/connection-access'

/** 主进程 `automation.computer.status` 返回的系统权限、显示器与可见窗口快照。 */
export interface ComputerUseStatusPayload {
  readonly permissions: {
    readonly platform: 'darwin' | 'win32' | 'other'
    readonly supported: boolean
    readonly nativeLoaded: boolean
    readonly accessibility: boolean
    readonly screenRecording: boolean
    readonly elevated?: boolean
    readonly note?: string
  }
  readonly scope: 'window' | 'display'
  readonly confirmEveryAction: boolean
  readonly maxImageLongEdge: number
  readonly displays: ReadonlyArray<{
    readonly id: number
    readonly label: string
    readonly bounds: {
      readonly x: number
      readonly y: number
      readonly width: number
      readonly height: number
    }
    readonly scaleFactor: number
    readonly primary: boolean
  }>
  readonly windows: ReadonlyArray<{
    readonly windowId: number
    readonly pid: number
    readonly appName: string
    readonly bundleId: string
    readonly title: string
    readonly bounds: {
      readonly x: number
      readonly y: number
      readonly width: number
      readonly height: number
    }
    readonly isFrontmost: boolean
  }>
}

/** 单个会话最近聚焦或截帧锁定的目标桌面应用上下文。 */
export interface SessionTargetContext {
  readonly scopeKey: string
  readonly label: string
  readonly windowId?: number
  readonly pid?: number
}

/** 单次截图 `captureId` 绑定的授权作用域记录，防止跨应用复用旧截帧绕过授权。 */
export interface CapturedTargetRecord {
  readonly captureId: string
  readonly scopeKey: string
  readonly label: string
  readonly scope: 'window' | 'display'
  readonly windowId?: number
  readonly pid?: number
}

/** 桌面 Computer Use 内存级会话授权与截帧归属存储接口。 */
export interface ComputerSessionGrantStore {
  hasTargetGrant(sessionId: string, scopeKey: string): boolean
  grantTarget(sessionId: string, scopeKey: string): void
  getActiveTarget(sessionId: string): SessionTargetContext | undefined
  setActiveTarget(sessionId: string, target: SessionTargetContext): void
  recordCapture(sessionId: string, record: CapturedTargetRecord): void
  getCapture(sessionId: string, captureId: string): CapturedTargetRecord | undefined
  revokeSession(sessionId: string): void
}

/** 单会话最多保留 24 条最近截帧归属，避免长会话无限累积内存。 */
const MAX_CAPTURES_PER_SESSION = 24

function isDisallowedControlOrBidi(code: number): boolean {
  if (code === 0x7f) return true
  if (code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d) return true
  return (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)
}

function stripControlAndBidi(text: string): string {
  let out = ''
  for (let i = 0; i < text.length; i += 1) {
    if (!isDisallowedControlOrBidi(text.charCodeAt(i))) {
      out += text[i]
    }
  }
  return out
}

interface SessionComputerState {
  readonly grants: Set<string>
  activeTarget?: SessionTargetContext
  readonly captures: Map<string, CapturedTargetRecord>
}

/** 清洗来自外部应用标题或无障碍树的不可信文本，去除双向字符欺骗与控制字符并按长度截断。 */
export function sanitizeUntrustedText(raw: string, maxLen = 200, collapseNewlines = true): string {
  const stripped = stripControlAndBidi(raw)
  const formatted = collapseNewlines ? stripped.replace(/[\r\n]+/gu, ' ').trim() : stripped
  return formatted.length > maxLen ? `${formatted.slice(0, maxLen)}…` : formatted
}

/**
 * 严格按 `windowId` 优先于 `pid` 的规则匹配当前可见窗口。
 * 显式传入的标识不存在或两者指向不同进程时直接拒绝。
 * @throws 窗口未找到或 `window_id` 与 `pid` 归属冲突时抛出中文错误。
 */
export function matchWindowStrict(
  windows: ComputerUseStatusPayload['windows'],
  windowId?: number,
  pid?: number,
): ComputerUseStatusPayload['windows'][number] | undefined {
  if (windowId === undefined && pid === undefined) return undefined
  if (windowId !== undefined) {
    const matchedById = windows.find(item => item.windowId === windowId)
    if (!matchedById) {
      throw new Error(
        `未在当前可见窗口列表中找到 window_id=${windowId}，请重新调用 computer_status`,
      )
    }
    if (pid !== undefined && matchedById.pid !== pid) {
      throw new Error(
        `参数冲突：window_id=${windowId} 归属进程 pid=${matchedById.pid}，与传入的 pid=${pid} 不一致`,
      )
    }
    return matchedById
  }
  const matchedByPid = windows.find(item => item.pid === pid)
  if (!matchedByPid) {
    throw new Error(`未在当前可见窗口列表中找到 pid=${pid}，请重新调用 computer_status`)
  }
  return matchedByPid
}

/** 校验工具参数对象不含 Schema 允许集合之外的未知字段。 */
export function assertAllowedFields(
  args: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  toolName: string,
): void {
  const extras = Object.keys(args).filter(key => !allowed.has(key))
  if (extras.length > 0) {
    throw new Error(`参数错误：${toolName} 不支持未知参数 ${extras.join(', ')}`)
  }
}

/** 创建挂钩 Cordis 会话生命周期的桌面授权与截帧归属表，在会话结束或插件卸载时彻底撤权。 */
export function createComputerSessionGrantStore(ctx: Context): ComputerSessionGrantStore {
  const states = new Map<string, SessionComputerState>()

  const ensureState = (sessionId: string): SessionComputerState => {
    let state = states.get(sessionId)
    if (!state) {
      state = { grants: new Set(), captures: new Map() }
      states.set(sessionId, state)
    }
    return state
  }

  const revokeSession = (sessionId: string): void => {
    states.delete(sessionId)
  }

  ctx.on('agent/disposed', ({ agent }) => revokeSession(agent.id))
  ctx.on('session/disposed', session => revokeSession(session.id))
  ctx.on('api-session/removed', sessionId => revokeSession(sessionId))
  ctx.effect(() => () => {
    states.clear()
  })

  return {
    hasTargetGrant: (sessionId, scopeKey) =>
      states.get(sessionId)?.grants.has(scopeKey.toLowerCase()) ?? false,
    grantTarget(sessionId, scopeKey) {
      ensureState(sessionId).grants.add(scopeKey.toLowerCase())
    },
    getActiveTarget: sessionId => states.get(sessionId)?.activeTarget,
    setActiveTarget(sessionId, target) {
      ensureState(sessionId).activeTarget = target
    },
    recordCapture(sessionId, record) {
      const captures = ensureState(sessionId).captures
      captures.set(record.captureId, record)
      while (captures.size > MAX_CAPTURES_PER_SESSION) {
        const oldestKey = captures.keys().next().value
        if (oldestKey === undefined) break
        captures.delete(oldestKey)
      }
    },
    getCapture: (sessionId, captureId) => states.get(sessionId)?.captures.get(captureId),
    revokeSession,
  }
}
