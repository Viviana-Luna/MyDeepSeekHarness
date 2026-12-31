/**
 * 单个 xterm.js 终端窗格组件：运行在 renderer。
 * 持有单个 `Terminal`、`FitAddon`、尺寸防抖 `ResizeObserver`、主题 `MutationObserver` 与后端 PTY 句柄；
 * 仅通过 `hidden={!active}` 控制显隐以保持 PTY 存活，仅在真正卸载时释放观察器、订阅并关闭未被外部接管的 PTY。
 */
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { ClipboardPaste, Copy, ScanLine, TextSelect } from 'lucide-react'
import { useEffect, useRef, type MouseEvent, type MutableRefObject } from 'react'
import {
  DESKTOP_TERMINAL_LIMITS,
  type DesktopTerminalDescriptor,
} from '../../../../shared/terminal.ts'
import type { DesktopTerminalApi } from '../../platform/contracts.ts'
import {
  resolveContextMenuPoint,
  useContextMenu,
  type ContextMenuEntry,
} from '../../shared/ui/AppContextMenu.tsx'
import {
  formatTerminalError,
  readTerminalTheme,
  type TerminalPaneActions,
  type TerminalStatus,
} from './terminal-model.ts'
import styles from './TerminalView.module.css'

const RESIZE_DEBOUNCE_MS = 64
const INITIAL_COMMAND_DELAY_MS = 120
const DEFAULT_TERMINAL_FONT_SIZE = 13
const DEFAULT_TERMINAL_FONT_FAMILY = 'ui-monospace, Menlo, monospace'

/** 单个终端窗格组件属性。 */
export interface TerminalPaneProps {
  readonly tabKey: string
  readonly api: DesktopTerminalApi
  readonly projectId: string
  readonly taskId?: string
  readonly initialCommand?: string
  readonly existingTerminalId?: string
  readonly active: boolean
  readonly onActions: (tabKey: string, actions: TerminalPaneActions | null) => void
  readonly onStatus: (
    tabKey: string,
    status: TerminalStatus,
    descriptor?: DesktopTerminalDescriptor,
    exitCode?: number,
  ) => void
  readonly onError: (message: string) => void
}

interface PtyRuntimeContext {
  readonly host: HTMLDivElement
  readonly terminal: Terminal
  readonly api: DesktopTerminalApi
  readonly tabKey: string
  readonly projectId: string
  readonly taskId: string | undefined
  readonly getTerminalId: () => string | null
  readonly setTerminalId: (id: string | null) => void
  readonly isDisposed: () => boolean
  readonly isActive: () => boolean
  readonly consumeInitialCommand: () => string | undefined
  readonly onStatus: TerminalPaneProps['onStatus']
  readonly onFail: (caught: unknown) => void
}

interface MountTerminalOptions {
  readonly host: HTMLDivElement
  readonly tabKey: string
  readonly api: DesktopTerminalApi
  readonly projectId: string
  readonly taskId: string | undefined
  readonly existingTerminalId: string | undefined
  readonly activeRef: MutableRefObject<boolean>
  readonly initialCommandRef: MutableRefObject<string | undefined>
  readonly terminalRef: MutableRefObject<Terminal | null>
  readonly paneActionsRef: MutableRefObject<TerminalPaneActions | null>
  readonly liveTerminalIdRef: MutableRefObject<string | null>
  readonly onActions: TerminalPaneProps['onActions']
  readonly onStatus: TerminalPaneProps['onStatus']
  readonly onError: TerminalPaneProps['onError']
}

function createConfiguredXterm(host: HTMLDivElement): {
  readonly terminal: Terminal
  readonly fit: FitAddon
} {
  const computed = getComputedStyle(document.documentElement)
  const fontSize =
    Number.parseFloat(computed.getPropertyValue('--editor-font-size')) || DEFAULT_TERMINAL_FONT_SIZE
  const fontFamily =
    computed.getPropertyValue('--editor-font-family').trim() || DEFAULT_TERMINAL_FONT_FAMILY
  const terminal = new Terminal({
    allowProposedApi: false,
    convertEol: false,
    cursorBlink: true,
    cursorStyle: 'bar',
    fontFamily,
    fontSize,
    lineHeight: 1.25,
    minimumContrastRatio: 4.5,
    scrollback: 10_000,
    smoothScrollDuration: 80,
    theme: readTerminalTheme(),
  })
  const fit = new FitAddon()
  terminal.loadAddon(fit)
  terminal.open(host)
  return { terminal, fit }
}

function createThemeMutationObserver(terminal: Terminal): MutationObserver {
  let previousSignature = JSON.stringify(terminal.options.theme)
  const observer = new MutationObserver(() => {
    const nextTheme = readTerminalTheme()
    const signature = JSON.stringify(nextTheme)
    if (signature === previousSignature) return
    previousSignature = signature
    terminal.options.theme = nextTheme
  })
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style', 'class', 'data-theme', 'data-color-scheme'],
  })
  return observer
}

function buildTerminalContextMenuItems(
  terminal: Terminal,
  paneActions: TerminalPaneActions,
  hasLivePty: boolean,
): readonly ContextMenuEntry[] {
  return [
    {
      kind: 'item',
      id: 'term-copy',
      label: '复制',
      icon: <Copy size={14} aria-hidden="true" />,
      disabled: !terminal.hasSelection(),
      onSelect: () => paneActions.copy(),
    },
    {
      kind: 'item',
      id: 'term-paste',
      label: '粘贴',
      icon: <ClipboardPaste size={14} aria-hidden="true" />,
      disabled: !hasLivePty,
      onSelect: () => paneActions.paste(),
    },
    { kind: 'separator', id: 'term-sep-buffer' },
    {
      kind: 'item',
      id: 'term-select-all',
      label: '全选',
      icon: <TextSelect size={14} aria-hidden="true" />,
      onSelect: () => {
        terminal.selectAll()
        terminal.focus()
      },
    },
    {
      kind: 'item',
      id: 'term-clear',
      label: '清空终端',
      icon: <ScanLine size={14} aria-hidden="true" />,
      onSelect: () => {
        paneActions.clear()
        terminal.focus()
      },
    },
  ]
}

async function bootstrapPtySession(runtime: PtyRuntimeContext, fitNow: () => void): Promise<void> {
  try {
    fitNow()
    const descriptor = await runtime.api.create({
      projectId: runtime.projectId,
      ...(runtime.taskId === undefined ? {} : { taskId: runtime.taskId }),
      columns: Math.max(DESKTOP_TERMINAL_LIMITS.minColumns, runtime.terminal.cols || 80),
      rows: Math.max(DESKTOP_TERMINAL_LIMITS.minRows, runtime.terminal.rows || 24),
    })
    if (runtime.isDisposed()) {
      await runtime.api.close(descriptor.id).catch(() => undefined)
      return
    }
    runtime.setTerminalId(descriptor.id)
    runtime.host.dataset.terminalId = descriptor.id
    runtime.onStatus(runtime.tabKey, 'running', descriptor)
    await runtime.api.resize(descriptor.id, runtime.terminal.cols, runtime.terminal.rows)
    await runtime.api.ready(descriptor.id)
    const pendingCommand = runtime.consumeInitialCommand()
    if (pendingCommand && pendingCommand.trim() !== '') {
      // 略作延后等待交互 Shell 初始化提示符，再向 PTY 写入初始命令。
      window.setTimeout(() => {
        if (!runtime.isDisposed() && runtime.getTerminalId() === descriptor.id) {
          void runtime.api.write(descriptor.id, `${pendingCommand}\r`).catch(() => undefined)
        }
      }, INITIAL_COMMAND_DELAY_MS)
    }
    if (runtime.isActive()) runtime.terminal.focus()
  } catch (caught) {
    runtime.onFail(caught)
  }
}

function createPaneActionHandle(options: {
  readonly host: HTMLDivElement
  readonly terminal: Terminal
  readonly api: DesktopTerminalApi
  readonly isDisposed: () => boolean
  readonly getTerminalId: () => string | null
  readonly setTerminalId: (id: string | null) => void
  readonly onNotify: (caught: unknown) => void
}): TerminalPaneActions {
  const { host, terminal, api, isDisposed, getTerminalId, setTerminalId, onNotify } = options
  // 键盘复制粘贴依赖 Chromium/xterm 原生通路，桌面桥只封装菜单与按钮触发的剪贴板动作。
  return {
    detachTerminalId: () => {
      const detached = getTerminalId()
      setTerminalId(null)
      return detached
    },
    restoreTerminalId: id => {
      if (isDisposed()) return
      setTerminalId(id)
      host.dataset.terminalId = id
    },
    copy: async () => {
      if (!terminal.hasSelection()) return
      terminal.focus()
      await api.clipboard('copy').catch(onNotify)
    },
    paste: async () => {
      if (getTerminalId() === null) return
      terminal.focus()
      await api.clipboard('paste').catch(onNotify)
    },
    clear: () => {
      terminal.clear()
    },
    focus: () => {
      terminal.focus()
    },
  }
}

function mountXtermPane(options: MountTerminalOptions): () => void {
  const { host, tabKey, api, projectId, taskId, onActions, onStatus, onError } = options
  let disposed = false
  let terminalId: string | null = options.existingTerminalId ?? null
  const setTerminalId = (id: string | null) => {
    terminalId = id
    options.liveTerminalIdRef.current = id
  }
  const notifyOnly = (caught: unknown) => {
    if (!disposed) onError(formatTerminalError(caught))
  }
  const failTerminal = (caught: unknown) => {
    notifyOnly(caught)
    onStatus(tabKey, 'error')
  }

  const { terminal, fit } = createConfiguredXterm(host)
  options.terminalRef.current = terminal
  options.liveTerminalIdRef.current = terminalId

  const paneActions = createPaneActionHandle({
    host,
    terminal,
    api,
    isDisposed: () => disposed,
    getTerminalId: () => terminalId,
    setTerminalId,
    onNotify: notifyOnly,
  })
  options.paneActionsRef.current = paneActions
  onActions(tabKey, paneActions)

  const fitNow = () => {
    if (
      disposed ||
      !options.activeRef.current ||
      host.clientWidth === 0 ||
      host.clientHeight === 0
    ) {
      return
    }
    try {
      fit.fit()
    } catch (caught) {
      failTerminal(caught)
    }
  }

  const initialFitFrame = requestAnimationFrame(fitNow)
  let resizeTimer = 0
  // 合并窗口缩放与侧栏过渡中的高频尺寸回调，避免产生 PTY SIGWINCH 风暴。
  const resizeObserver = new ResizeObserver(() => {
    if (resizeTimer !== 0) window.clearTimeout(resizeTimer)
    resizeTimer = window.setTimeout(() => {
      resizeTimer = 0
      fitNow()
    }, RESIZE_DEBOUNCE_MS)
  })
  resizeObserver.observe(host)

  const resizeSub = terminal.onResize(({ cols, rows }) => {
    if (terminalId !== null) void api.resize(terminalId, cols, rows).catch(failTerminal)
  })
  const inputSub = terminal.onData(data => {
    if (terminalId !== null) void api.write(terminalId, data).catch(failTerminal)
  })
  const stopEvents = api.onEvent(event => {
    if (event.terminalId !== terminalId || disposed) return
    if (event.type === 'data') {
      terminal.write(event.data)
      return
    }
    const detail =
      event.signal === undefined
        ? `退出码 ${String(event.exitCode)}`
        : `退出码 ${String(event.exitCode)}，信号 ${String(event.signal)}`
    terminal.write(`\r\n\u001b[90m[进程已退出：${detail}]\u001b[0m\r\n`)
    onStatus(tabKey, 'exited', undefined, event.exitCode)
  })
  const themeObserver = createThemeMutationObserver(terminal)

  if (terminalId !== null) {
    host.dataset.terminalId = terminalId
    if (options.activeRef.current) terminal.focus()
  } else {
    void bootstrapPtySession(
      {
        host,
        terminal,
        api,
        tabKey,
        projectId,
        taskId,
        getTerminalId: () => terminalId,
        setTerminalId,
        isDisposed: () => disposed,
        isActive: () => options.activeRef.current,
        consumeInitialCommand: () => {
          const command = options.initialCommandRef.current
          options.initialCommandRef.current = undefined
          return command
        },
        onStatus,
        onFail: failTerminal,
      },
      fitNow,
    )
  }

  return () => {
    disposed = true
    if (resizeTimer !== 0) window.clearTimeout(resizeTimer)
    cancelAnimationFrame(initialFitFrame)
    resizeObserver.disconnect()
    themeObserver.disconnect()
    stopEvents()
    inputSub.dispose()
    resizeSub.dispose()
    onActions(tabKey, null)
    options.paneActionsRef.current = null
    options.terminalRef.current = null
    const closingId = terminalId
    setTerminalId(null)
    delete host.dataset.terminalId
    if (closingId !== null) void api.close(closingId).catch(() => undefined)
    terminal.dispose()
  }
}

/** 挂载并维护单个终端实例的 PTY 会话、剪贴板操作、尺寸同步与右键菜单。 */
export function TerminalPane({
  tabKey,
  api,
  projectId,
  taskId,
  initialCommand,
  existingTerminalId,
  active,
  onActions,
  onStatus,
  onError,
}: TerminalPaneProps) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const terminalRef = useRef<Terminal | null>(null)
  const paneActionsRef = useRef<TerminalPaneActions | null>(null)
  const liveTerminalIdRef = useRef<string | null>(null)
  const { openContextMenu, contextMenuNode } = useContextMenu()

  const activeRef = useRef(active)
  activeRef.current = active
  const existingIdRef = useRef(existingTerminalId)
  existingIdRef.current = existingTerminalId
  const initialCommandRef = useRef(initialCommand)
  initialCommandRef.current = initialCommand

  useEffect(() => {
    const host = hostRef.current
    if (host === null) return undefined
    return mountXtermPane({
      host,
      tabKey,
      api,
      projectId,
      taskId,
      existingTerminalId: existingIdRef.current,
      activeRef,
      initialCommandRef,
      terminalRef,
      paneActionsRef,
      liveTerminalIdRef,
      onActions,
      onStatus,
      onError,
    })
  }, [api, onActions, onError, onStatus, projectId, tabKey, taskId])

  useEffect(() => {
    if (!active) return undefined
    const frame = requestAnimationFrame(() => {
      hostRef.current?.querySelector<HTMLElement>('.xterm-helper-textarea')?.focus()
    })
    return () => {
      cancelAnimationFrame(frame)
    }
  }, [active])

  const handleContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    event.preventDefault()
    event.stopPropagation()
    const terminal = terminalRef.current
    const paneActions = paneActionsRef.current
    if (terminal === null || paneActions === null) return
    const point = resolveContextMenuPoint(event)
    openContextMenu({
      x: point.x,
      y: point.y,
      label: '终端右键菜单',
      restoreFocusTo: hostRef.current?.querySelector<HTMLElement>('.xterm-helper-textarea'),
      items: buildTerminalContextMenuItems(
        terminal,
        paneActions,
        liveTerminalIdRef.current !== null,
      ),
    })
  }

  return (
    <>
      <div
        ref={hostRef}
        className={styles.terminalHost}
        hidden={!active}
        onContextMenu={handleContextMenu}
      />
      {contextMenuNode}
    </>
  )
}
