/**
 * 会话视图系列测试共用夹具（供 Vitest jsdom 用例复用）：
 * 提供 Session 事件记录工厂、剪贴板/execCommand 安全替换与恢复控制器、
 * 轮次事件片段生成器以及 Composer / ProjectWorkspace / SessionSearch 共用 `DesktopBridge` 替身。
 * 剪贴板替身必须在调用方 `afterEach` 中显式调用 `restore()` 以免污染其他用例。
 */
import type { DesktopBridge, DesktopSettings } from '../src/renderer/src/platform/contracts.ts'

/** 构造一条标准的 Session 日志事件记录。 */
export function buildSessionEvent(
  type: string,
  seq: number,
  time: number,
  data: unknown,
): Record<string, unknown> {
  return { type, seq, time, data }
}

/** 生成包含 `turn/start`、用户提问、助手回复与 `turn/end` 的完整单轮事件序列。 */
export function buildCompleteTurnEvents(turnNumber: number, baseSeq: number) {
  return [
    buildSessionEvent('turn/start', baseSeq, 100, { turn: turnNumber }),
    buildSessionEvent('user/message', baseSeq + 1, 110, {
      turn: turnNumber,
      source: { kind: 'user' },
      content: [{ type: 'text', text: `第 ${String(turnNumber)} 次提问` }],
    }),
    buildSessionEvent('assistant/message', baseSeq + 2, 120, {
      turn: turnNumber,
      message: { content: [{ type: 'text', text: `第 ${String(turnNumber)} 次回答` }] },
    }),
    buildSessionEvent('turn/end', baseSeq + 3, 130, { turn: turnNumber }),
  ]
}

/** 创建可自动记录并还原 `navigator.clipboard` 与 `document.execCommand` 属性描述符的控制器。 */
export function createClipboardStubController() {
  let prevClipboard: PropertyDescriptor | undefined
  let prevExecCommand: PropertyDescriptor | undefined
  let clipboardPatched = false
  let execCommandPatched = false

  return {
    mockWriteText(writeText: (text: string) => Promise<void>) {
      if (!clipboardPatched) {
        prevClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
        clipboardPatched = true
      }
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText },
      })
    },
    mockExecCommand(execCommand: (commandId: string) => boolean) {
      if (!execCommandPatched) {
        prevExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand')
        execCommandPatched = true
      }
      Object.defineProperty(document, 'execCommand', {
        configurable: true,
        value: execCommand,
      })
    },
    restore() {
      if (clipboardPatched) {
        if (prevClipboard === undefined) {
          delete (navigator as { clipboard?: unknown }).clipboard
        } else {
          Object.defineProperty(navigator, 'clipboard', prevClipboard)
        }
        prevClipboard = undefined
        clipboardPatched = false
      }
      if (execCommandPatched) {
        if (prevExecCommand === undefined) {
          Reflect.deleteProperty(document, 'execCommand')
        } else {
          Object.defineProperty(document, 'execCommand', prevExecCommand)
        }
        prevExecCommand = undefined
        execCommandPatched = false
      }
    },
  }
}

const DEFAULT_SESSION_VIEW_SETTINGS: DesktopSettings = {
  version: 7,
  revision: 0,
  colorScheme: 'system',
  canvasColorScheme: 'follow-interface',
  fontFamily: 'system',
  fontSize: 13,
  editorFontSize: 13,
  editorLineHeight: 'standard',
  editorLigatures: false,
  islandGap: 10,
  accentColor: '#5b6cff',
  canvasTransparency: 0,
  contentScrimOpacity: 0,
  backgrounds: { canvas: null, sidebar: null, content: null },
}

const noopUnsubscribe = () => () => undefined

/** 构造已就绪的 `DesktopBridge` 替身，供 Composer、未保存保护与会话搜索用例复用。 */
export function buildSessionDesktopBridge(hostCall: DesktopBridge['host']['call']): DesktopBridge {
  return {
    version: 12,
    remote: {
      call: async () => {
        throw new Error('测试未声明扩展 Remote')
      },
      cancelCall: async () => {},
      follow: () => () => {},
    },
    setPluginBusyReasons: async () => {},
    getFrontendPlugins: async () => [],
    onFrontendPluginsChanged: noopUnsubscribe,
    host: {
      status: async () => ({
        kind: 'ready',
        ownership: 'external',
        identity: { reportedVersion: '测试版本' },
      }),
      call: hostCall,
      onStatusChanged: noopUnsubscribe,
      onSessionFrame: noopUnsubscribe,
    },
    settings: {
      read: async () => DEFAULT_SESSION_VIEW_SETTINGS,
      update: async patch => ({ ...DEFAULT_SESSION_VIEW_SETTINGS, ...patch }),
      chooseBackground: async () => null,
      applyBackground: async () => DEFAULT_SESSION_VIEW_SETTINGS,
      cancelBackground: async () => undefined,
      clearBackground: async () => DEFAULT_SESSION_VIEW_SETTINGS,
      onChanged: noopUnsubscribe,
      onOpenRequested: noopUnsubscribe,
    },
  }
}
