import { FitAddon } from '@xterm/addon-fit'
import { Terminal, type ITheme } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import {
  ClipboardPaste,
  Copy,
  MessageSquarePlus,
  PanelTopOpen,
  RotateCcw,
  ScanLine,
  TerminalSquare,
  TextSelect,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import {
  DESKTOP_TERMINAL_LIMITS,
  type DesktopTerminalDescriptor,
  type DesktopTerminalKind,
} from '../../../../shared/terminal.ts'
import { getDesktopBridge } from '../../services/desktop.ts'
import type { DesktopTerminalApi } from '../../platform/contracts.ts'
import { AppAlert } from '../../shared/ui/AppAlert.tsx'
import { resolveContextMenuPoint, useContextMenu } from '../../shared/ui/AppContextMenu.tsx'
import { CapabilityState } from '../../shared/ui/CapabilityState.tsx'
import type { ProjectTaskLaunchRequest } from '../project-tasks/ProjectTasksProvider.tsx'
import styles from './TerminalView.module.css'
import {
  useWorkspaceTabs,
  type TerminalCommandRequest,
} from '../workspace-tabs/WorkspaceTabsProvider.tsx'
import { resolveAdjacentItemAfterClose } from '../workspace-tabs/tab-order.ts'

type TerminalStatus = 'starting' | 'running' | 'exited' | 'error'

interface TerminalTab {
  key: string
  number: number
  restart: number
  status: TerminalStatus
  kind: DesktopTerminalKind
  title: string
  processTitle: string | null
  taskId?: string
  initialCommand?: string
  preservedTerminalId?: string
  exitCode: number | null
}

interface TerminalPaneActions {
  detachTerminalId(): string | null
  restoreTerminalId(id: string): void
  copy(): Promise<void>
  paste(): Promise<void>
  clear(): void
  focus(): void
}

interface TerminalPaneProps {
  tabKey: string
  api: DesktopTerminalApi
  projectId: string
  taskId?: string
  initialCommand?: string
  existingTerminalId?: string
  active: boolean
  onActions(tabKey: string, actions: TerminalPaneActions | null): void
  onStatus(
    tabKey: string,
    status: TerminalStatus,
    descriptor?: DesktopTerminalDescriptor,
    exitCode?: number,
  ): void
  onError(message: string): void
}

function errorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : '终端操作失败'
  const message = raw
    .replace(/^Error invoking remote method '[^']+': Error:\s*/u, '')
    .replace(/^Error:\s*/u, '')
  return message
}

function terminalTheme(): ITheme {
  const style = getComputedStyle(document.documentElement)
  const value = (name: string, fallback: string): string =>
    style.getPropertyValue(name).trim() || fallback
  return {
    background: value('--editor-background', '#15171b'),
    foreground: value('--editor-text', '#d7dae0'),
    cursor: value('--editor-cursor', '#f4f6fa'),
    cursorAccent: value('--editor-background', '#15171b'),
    selectionBackground: value('--editor-selection', 'rgb(49 93 140 / .6)'),
    black: '#1c1d21',
    red: value('--negative', '#ff5d68'),
    green: value('--positive', '#37c66a'),
    yellow: value('--warning', '#e5a64f'),
    blue: value('--editor-accent', '#7ea2ff'),
    magenta: value('--editor-keyword', '#d18bb7'),
    cyan: value('--editor-type', '#78b7d5'),
    white: value('--editor-text', '#d7dae0'),
    brightBlack: value('--faint', '#858995'),
    brightRed: '#ff7a83',
    brightGreen: '#65d889',
    brightYellow: '#f0bd70',
    brightBlue: '#9ab7ff',
    brightMagenta: '#e4a5cc',
    brightCyan: '#9bd5ed',
    brightWhite: value('--text', '#f3f4f7'),
  }
}

function TerminalPane({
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
  const existingTerminalIdRef = useRef(existingTerminalId)
  existingTerminalIdRef.current = existingTerminalId
  const initialCommandRef = useRef(initialCommand)
  initialCommandRef.current = initialCommand

  useEffect(() => {
    const host = hostRef.current
    if (host === null) return undefined
    let disposed = false
    const initialTerminalId = existingTerminalIdRef.current ?? null
    let terminalId: string | null = initialTerminalId
    const notify = (caught: unknown): void => {
      if (disposed) return
      onError(errorMessage(caught))
    }
    const fail = (caught: unknown): void => {
      notify(caught)
      onStatus(tabKey, 'error')
    }
    const computed = getComputedStyle(document.documentElement)
    const fontSize = Number.parseFloat(computed.getPropertyValue('--editor-font-size')) || 13
    const terminal = new Terminal({
      allowProposedApi: false,
      convertEol: false,
      cursorBlink: true,
      cursorStyle: 'bar',
      fontFamily:
        computed.getPropertyValue('--editor-font-family').trim() ||
        'ui-monospace, Menlo, monospace',
      fontSize,
      lineHeight: 1.25,
      minimumContrastRatio: 4.5,
      scrollback: 10_000,
      smoothScrollDuration: 80,
      theme: terminalTheme(),
    })
    const fit = new FitAddon()
    terminal.loadAddon(fit)
    terminal.open(host)
    terminalRef.current = terminal
    liveTerminalIdRef.current = initialTerminalId

    const copy = async (): Promise<void> => {
      if (!terminal.hasSelection()) return
      terminal.focus()
      await api.clipboard('copy')
    }
    const paste = async (): Promise<void> => {
      if (terminalId === null) return
      terminal.focus()
      await api.clipboard('paste')
    }
    const actions: TerminalPaneActions = {
      detachTerminalId: () => {
        const id = terminalId
        terminalId = null
        liveTerminalIdRef.current = null
        return id
      },
      restoreTerminalId: id => {
        if (!disposed) {
          terminalId = id
          liveTerminalIdRef.current = id
          host.dataset.terminalId = id
        }
      },
      copy: async () => {
        await copy().catch(notify)
      },
      paste: async () => {
        await paste().catch(notify)
      },
      clear: () => {
        terminal.clear()
      },
      focus: () => {
        terminal.focus()
      },
    }
    paneActionsRef.current = actions
    onActions(tabKey, actions)

    // 键盘复制粘贴交给 Chromium 与 xterm 的原生事件；异步 readText 会被 sandbox 拒绝。

    const fitTerminal = (): void => {
      if (disposed || !activeRef.current || host.clientWidth === 0 || host.clientHeight === 0)
        return
      try {
        fit.fit()
      } catch (caught) {
        fail(caught)
      }
    }
    const frame = requestAnimationFrame(fitTerminal)
    let resizeTimer = 0
    // 合并侧栏过渡与窗口缩放期间的连续尺寸变更，避免逐帧触发终端全量重排与 PTY SIGWINCH 风暴。
    const resizeObserver = new ResizeObserver(() => {
      if (resizeTimer !== 0) window.clearTimeout(resizeTimer)
      resizeTimer = window.setTimeout(() => {
        resizeTimer = 0
        fitTerminal()
      }, 64)
    })
    resizeObserver.observe(host)
    const resizeSubscription = terminal.onResize(({ cols, rows }) => {
      if (terminalId !== null) void api.resize(terminalId, cols, rows).catch(fail)
    })
    const inputSubscription = terminal.onData(data => {
      if (terminalId !== null) void api.write(terminalId, data).catch(fail)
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
    let lastThemeSignature = JSON.stringify(terminal.options.theme)
    const themeObserver = new MutationObserver(() => {
      const nextTheme = terminalTheme()
      const signature = JSON.stringify(nextTheme)
      if (signature === lastThemeSignature) return
      lastThemeSignature = signature
      terminal.options.theme = nextTheme
    })
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['style', 'class', 'data-theme', 'data-color-scheme'],
    })

    if (initialTerminalId !== null) {
      host.dataset.terminalId = initialTerminalId
      if (activeRef.current) terminal.focus()
    } else {
      void (async () => {
        try {
          fitTerminal()
          const descriptor = await api.create({
            projectId,
            ...(taskId === undefined ? {} : { taskId }),
            columns: Math.max(DESKTOP_TERMINAL_LIMITS.minColumns, terminal.cols || 80),
            rows: Math.max(DESKTOP_TERMINAL_LIMITS.minRows, terminal.rows || 24),
          })
          if (disposed) {
            await api.close(descriptor.id).catch(() => undefined)
            return
          }
          terminalId = descriptor.id
          liveTerminalIdRef.current = descriptor.id
          host.dataset.terminalId = descriptor.id
          onStatus(tabKey, 'running', descriptor)
          await api.resize(descriptor.id, terminal.cols, terminal.rows)
          await api.ready(descriptor.id)
          const pendingCommand = initialCommandRef.current
          if (pendingCommand && pendingCommand.trim() !== '') {
            initialCommandRef.current = undefined
            window.setTimeout(() => {
              if (!disposed && liveTerminalIdRef.current === descriptor.id) {
                void api.write(descriptor.id, `${pendingCommand}\r`).catch(() => undefined)
              }
            }, 120)
          }
          if (activeRef.current) terminal.focus()
        } catch (caught) {
          fail(caught)
        }
      })()
    }

    return () => {
      disposed = true
      if (resizeTimer !== 0) window.clearTimeout(resizeTimer)
      cancelAnimationFrame(frame)
      resizeObserver.disconnect()
      themeObserver.disconnect()
      stopEvents()
      inputSubscription.dispose()
      resizeSubscription.dispose()
      onActions(tabKey, null)
      paneActionsRef.current = null
      terminalRef.current = null
      const closingId = terminalId
      terminalId = null
      liveTerminalIdRef.current = null
      delete host.dataset.terminalId
      if (closingId !== null) void api.close(closingId).catch(() => undefined)
      terminal.dispose()
    }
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

  return (
    <>
      <div
        ref={hostRef}
        className={styles.terminalHost}
        hidden={!active}
        onContextMenu={event => {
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
            items: [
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
                disabled: liveTerminalIdRef.current === null,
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
            ],
          })
        }}
      />
      {contextMenuNode}
    </>
  )
}

function statusLabel(tab: TerminalTab): string {
  if (tab.status === 'starting') return '启动中'
  if (tab.status === 'running')
    return tab.kind === 'shell' ? (tab.processTitle ?? '运行中') : '运行中'
  if (tab.status === 'exited') return `已退出 ${String(tab.exitCode ?? 0)}`
  return '启动失败'
}

export interface TerminalViewProps {
  projectId: string | null
  projectName?: string
  visible?: boolean
  canCreate?: boolean
  launchRequest?: ProjectTaskLaunchRequest | null
  commandRequest?: TerminalCommandRequest | null
  onConsumeLaunchRequest?: ((key: number) => void) | undefined
  onConsumeCommandRequest?: ((key: number) => void) | undefined
  onTabCountChange?(count: number): void
  onOpenInMain?: (() => void) | undefined
}

export function TerminalView({
  projectId,
  projectName = '当前项目',
  visible = true,
  canCreate = true,
  launchRequest = null,
  commandRequest = null,
  onConsumeLaunchRequest,
  onConsumeCommandRequest,
  onTabCountChange,
  onOpenInMain,
}: TerminalViewProps) {
  const sharedTabs = useWorkspaceTabs()
  const publishTerminalGroup = sharedTabs?.publishTerminalGroup
  const removeTerminalGroup = sharedTabs?.removeTerminalGroup
  const api = getDesktopBridge().terminal
  const nextNumber = useRef(0)
  const actions = useRef(new Map<string, TerminalPaneActions>())
  const closing = useRef(new Set<string>())
  const failedCloseIds = useRef(new Map<string, string>())
  const mountedRef = useRef(true)
  const activated = useRef(false)
  const consumedLaunchKey = useRef(0)
  const [tabs, setTabs] = useState<TerminalTab[]>([])
  const [closingKeys, setClosingKeys] = useState<ReadonlySet<string>>(() => new Set())
  const tabsRef = useRef<readonly TerminalTab[]>(tabs)
  tabsRef.current = tabs
  const visibleTabs = useMemo(
    () => tabs.filter(tab => !closingKeys.has(tab.key)),
    [closingKeys, tabs],
  )
  const [activeKey, setActiveKey] = useState('')
  const [error, setError] = useState<string | null>(null)
  const clearError = useCallback(() => {
    setError(null)
  }, [])
  const tabCountListener = useRef(onTabCountChange)
  tabCountListener.current = onTabCountChange

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  useEffect(() => {
    tabCountListener.current?.(visibleTabs.length)
  }, [visibleTabs.length])
  useEffect(
    () => () => {
      tabCountListener.current?.(0)
    },
    [],
  )

  const updateTab = useCallback((key: string, patch: Partial<TerminalTab>) => {
    setTabs(current => current.map(tab => (tab.key === key ? { ...tab, ...patch } : tab)))
  }, [])
  const createTab = useCallback(() => {
    const activeTabCount = tabsRef.current.filter(tab => !closing.current.has(tab.key)).length
    if (!canCreate || activeTabCount >= DESKTOP_TERMINAL_LIMITS.maxTerminals) return
    activated.current = true
    const number = nextNumber.current + 1
    nextNumber.current = number
    const tab: TerminalTab = {
      key: `terminal-${String(number)}`,
      number,
      restart: 0,
      status: 'starting',
      kind: 'shell',
      title: `终端 ${String(number)}`,
      processTitle: null,
      exitCode: null,
    }
    setTabs(current => [...current, tab])
    setActiveKey(tab.key)
  }, [canCreate])
  const closeTab = useCallback(
    async (key: string) => {
      if (closing.current.has(key)) return
      closing.current.add(key)
      activated.current = true
      // 先同步接管 PTY 标识并立即摘除可见标签，避免 Windows 下等待 Shell 进程退出时卡住界面切换；
      // 若后台关闭失败则恢复标签与原 PTY 标识，不重复创建终端并允许重试。
      const closingTerminalId =
        actions.current.get(key)?.detachTerminalId() ?? failedCloseIds.current.get(key) ?? null
      const previousTabs = tabsRef.current
      const visibleBefore = previousTabs.filter(
        tab => tab.key === key || !closing.current.has(tab.key),
      )
      const visibleIndex = visibleBefore.findIndex(tab => tab.key === key)
      const adjacentTab = resolveAdjacentItemAfterClose(visibleBefore, visibleIndex)
      setClosingKeys(current => {
        const next = new Set(current)
        next.add(key)
        return next
      })
      setActiveKey(current => (current === key ? (adjacentTab?.key ?? '') : current))
      try {
        if (closingTerminalId !== null && api !== undefined) {
          await api.close(closingTerminalId)
        }
        failedCloseIds.current.delete(key)
        actions.current.delete(key)
        const remaining = tabsRef.current.filter(tab => tab.key !== key)
        tabsRef.current = remaining
        if (mountedRef.current) setTabs(remaining)
      } catch (cause) {
        if (closingTerminalId !== null) {
          failedCloseIds.current.set(key, closingTerminalId)
          actions.current.get(key)?.restoreTerminalId(closingTerminalId)
          if (mountedRef.current) {
            setTabs(current =>
              current.map(tab =>
                tab.key === key ? { ...tab, preservedTerminalId: closingTerminalId } : tab,
              ),
            )
          }
        }
        if (mountedRef.current) {
          setError(errorMessage(cause))
          setActiveKey(current => (current === '' ? key : current))
        }
      } finally {
        closing.current.delete(key)
        if (mountedRef.current) {
          setClosingKeys(current => {
            if (!current.has(key)) return current
            const next = new Set(current)
            next.delete(key)
            return next
          })
        }
      }
    },
    [api],
  )
  const restartTab = useCallback(
    (key: string) => {
      clearError()
      failedCloseIds.current.delete(key)
      setTabs(current =>
        current.map(tab => {
          if (tab.key !== key) return tab
          const { preservedTerminalId: _preserved, ...rest } = tab
          return {
            ...rest,
            restart: tab.restart + 1,
            status: 'starting',
            processTitle: null,
            exitCode: null,
          }
        }),
      )
    },
    [clearError],
  )
  const registerActions = useCallback((key: string, value: TerminalPaneActions | null) => {
    if (value === null) actions.current.delete(key)
    else actions.current.set(key, value)
  }, [])
  const handleStatus = useCallback(
    (
      key: string,
      status: TerminalStatus,
      descriptor?: DesktopTerminalDescriptor,
      exitCode?: number,
    ) => {
      updateTab(key, {
        status,
        ...(descriptor === undefined
          ? {}
          : {
              kind: descriptor.kind,
              title:
                descriptor.kind === 'task'
                  ? descriptor.title
                  : (tabsRef.current.find(tab => tab.key === key)?.title ?? descriptor.title),
              processTitle: descriptor.title,
              ...(descriptor.taskId === undefined ? {} : { taskId: descriptor.taskId }),
            }),
        ...(exitCode === undefined ? {} : { exitCode }),
      })
    },
    [updateTab],
  )
  const launchTask = useCallback(
    (request: ProjectTaskLaunchRequest) => {
      const existing = request.allowConcurrent
        ? undefined
        : tabsRef.current.find(
            tab =>
              !closing.current.has(tab.key) && tab.kind === 'task' && tab.taskId === request.taskId,
          )
      if (existing !== undefined) {
        setActiveKey(existing.key)
        if (existing.status === 'exited' || existing.status === 'error') restartTab(existing.key)
        else
          requestAnimationFrame(() => {
            actions.current.get(existing.key)?.focus()
          })
        return
      }
      const activeTabCount = tabsRef.current.filter(tab => !closing.current.has(tab.key)).length
      if (!canCreate || activeTabCount >= DESKTOP_TERMINAL_LIMITS.maxTerminals) {
        setError(`一个窗口最多同时打开 ${String(DESKTOP_TERMINAL_LIMITS.maxTerminals)} 个终端`)
        return
      }
      const number = nextNumber.current + 1
      nextNumber.current = number
      const tab: TerminalTab = {
        key: `terminal-${String(number)}`,
        number,
        restart: 0,
        status: 'starting',
        kind: 'task',
        title: request.name,
        processTitle: null,
        taskId: request.taskId,
        exitCode: null,
      }
      setTabs(current => [...current, tab])
      setActiveKey(tab.key)
    },
    [canCreate, restartTab],
  )

  const consumedCommandKey = useRef<number | null>(null)
  const launchCommand = useCallback(
    (request: TerminalCommandRequest) => {
      const activeTabCount = tabsRef.current.filter(tab => !closing.current.has(tab.key)).length
      if (!canCreate || activeTabCount >= DESKTOP_TERMINAL_LIMITS.maxTerminals) {
        setError(`一个窗口最多同时打开 ${String(DESKTOP_TERMINAL_LIMITS.maxTerminals)} 个终端`)
        return
      }
      const number = nextNumber.current + 1
      nextNumber.current = number
      const titleLine =
        request.command
          .split(/\r?\n/u)
          .map(line => line.trim())
          .find(Boolean) ?? `终端 ${String(number)}`
      const tab: TerminalTab = {
        key: `terminal-${String(number)}`,
        number,
        restart: 0,
        status: 'starting',
        kind: 'shell',
        title: titleLine.length > 22 ? `${titleLine.slice(0, 22)}…` : titleLine,
        processTitle: null,
        initialCommand: request.command,
        exitCode: null,
      }
      setTabs(current => [...current, tab])
      setActiveKey(tab.key)
    },
    [canCreate],
  )

  useEffect(() => {
    if (launchRequest === null || launchRequest.key === consumedLaunchKey.current) return
    consumedLaunchKey.current = launchRequest.key
    activated.current = true
    launchTask(launchRequest)
    onConsumeLaunchRequest?.(launchRequest.key)
  }, [launchRequest, launchTask, onConsumeLaunchRequest])

  useEffect(() => {
    if (commandRequest === null || commandRequest.key === consumedCommandKey.current) return
    consumedCommandKey.current = commandRequest.key
    activated.current = true
    launchCommand(commandRequest)
    onConsumeCommandRequest?.(commandRequest.key)
  }, [commandRequest, launchCommand, onConsumeCommandRequest])

  useEffect(() => {
    if (!visible || activated.current || launchRequest !== null || commandRequest !== null) return
    activated.current = true
    if (tabsRef.current.length === 0) createTab()
  }, [commandRequest, createTab, launchRequest, visible])
  useLayoutEffect(() => {
    if (projectId === null) return
    publishTerminalGroup?.({
      projectAccessId: projectId,
      activeKey,
      tabs: visibleTabs.map(tab => ({ ...tab, description: statusLabel(tab) })),
      select: key => {
        if (!tabsRef.current.some(tab => tab.key === key && !closing.current.has(tab.key))) return
        setActiveKey(key)
        requestAnimationFrame(() => {
          actions.current.get(key)?.focus()
        })
      },
      close: closeTab,
      create: createTab,
      render: (key, shown) => {
        const tab = visibleTabs.find(item => item.key === key)
        if (!tab || !api) return null
        const action = actions.current.get(key)
        return (
          <section
            className={`workspace-view ${styles.view}`}
            aria-label={`${projectName} ${tab.title}`}
          >
            <header className={styles.toolbar}>
              <span className={styles.projectName}>
                {projectName} · {statusLabel(tab)}
              </span>
              <div className={styles.actions} role="group" aria-label="终端操作">
                <button
                  type="button"
                  className={styles.iconButton}
                  aria-label="新建终端"
                  title="新建终端"
                  disabled={!canCreate}
                  onClick={createTab}
                >
                  <MessageSquarePlus size={16} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className={styles.iconButton}
                  aria-label="复制所选内容"
                  title="复制"
                  disabled={!action}
                  onClick={() => {
                    void action?.copy()
                  }}
                >
                  <Copy size={16} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className={styles.iconButton}
                  aria-label="粘贴剪贴板内容"
                  title="粘贴"
                  disabled={!action}
                  onClick={() => {
                    void action?.paste()
                  }}
                >
                  <ClipboardPaste size={16} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className={styles.iconButton}
                  aria-label="清除终端显示"
                  title="清屏"
                  disabled={!action}
                  onClick={() => {
                    action?.clear()
                  }}
                >
                  <ScanLine size={16} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className={styles.iconButton}
                  aria-label="重启当前终端"
                  title="重启"
                  onClick={() => {
                    restartTab(key)
                  }}
                >
                  <RotateCcw size={16} aria-hidden="true" />
                </button>
              </div>
            </header>
            <div className={styles.panes}>
              <TerminalPane
                key={`${tab.key}:${tab.restart}`}
                tabKey={tab.key}
                api={api}
                projectId={projectId}
                {...(tab.taskId === undefined ? {} : { taskId: tab.taskId })}
                {...(tab.initialCommand === undefined
                  ? {}
                  : { initialCommand: tab.initialCommand })}
                {...(tab.preservedTerminalId === undefined
                  ? {}
                  : { existingTerminalId: tab.preservedTerminalId })}
                active={shown}
                onActions={registerActions}
                onStatus={handleStatus}
                onError={setError}
              />
            </div>
          </section>
        )
      },
    })
  }, [
    activeKey,
    closeTab,
    projectId,
    publishTerminalGroup,
    visibleTabs,
    createTab,
    api,
    projectName,
    restartTab,
    canCreate,
    error,
    clearError,
    registerActions,
    handleStatus,
  ])
  useEffect(
    () => () => {
      if (projectId !== null) removeTerminalGroup?.(projectId)
    },
    [projectId, removeTerminalGroup],
  )
  const activeActions = actions.current.get(activeKey)

  if (projectId === null) {
    return (
      <section className="workspace-view" hidden={!visible}>
        <CapabilityState
          icon={TerminalSquare}
          title="请选择一个可访问的项目"
          detail="请先选择项目，再在该项目目录中启动终端。"
        />
      </section>
    )
  }
  if (api === undefined) {
    return (
      <section className="workspace-view" hidden={!visible}>
        <CapabilityState
          icon={TerminalSquare}
          title="当前桌面桥不支持终端"
          detail="请重新启动最新版本的 MyDSH。"
        />
      </section>
    )
  }

  if (sharedTabs !== null)
    return (
      <>
        {error && (
          <AppAlert tone="error" title="终端操作失败" floating onClose={clearError}>
            {error}
          </AppAlert>
        )}
        {visibleTabs.length === 0 && (
          <div className={styles.empty}>
            <TerminalSquare size={24} />
            <strong>没有打开的终端</strong>
            <button type="button" disabled={!canCreate} onClick={createTab}>
              新建终端
            </button>
          </div>
        )}
      </>
    )

  return (
    <section
      id={visible ? 'terminal-view' : undefined}
      className={`workspace-view ${styles.view}`}
      aria-label={`${projectName} 用户终端`}
      hidden={!visible}
    >
      <header className={styles.toolbar}>
        <div
          className={styles.tabs}
          role={sharedTabs === null ? 'tablist' : undefined}
          aria-label="终端操作入口"
        >
          {sharedTabs === null &&
            visibleTabs.map(tab => (
              <div
                key={tab.key}
                className={styles.tab}
                data-active={tab.key === activeKey || undefined}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab.key === activeKey}
                  className={styles.tabSelect}
                  onClick={() => {
                    setActiveKey(tab.key)
                    requestAnimationFrame(() => {
                      actions.current.get(tab.key)?.focus()
                    })
                  }}
                >
                  <span className={styles.statusDot} data-status={tab.status} aria-hidden="true" />
                  <span>{tab.title}</span>
                  <small>{statusLabel(tab)}</small>
                </button>
                <button
                  type="button"
                  className={styles.tabClose}
                  aria-label={`关闭终端 ${String(tab.number)}`}
                  onClick={() => {
                    closeTab(tab.key)
                  }}
                >
                  <X size={16} aria-hidden="true" />
                </button>
              </div>
            ))}
        </div>
        <div className={styles.actions} role="group" aria-label="终端操作">
          <span className={styles.projectName} title={projectName}>
            {projectName}
          </span>
          <button
            type="button"
            className={styles.iconButton}
            aria-label="新建终端"
            title="新建终端"
            disabled={!canCreate || visibleTabs.length >= DESKTOP_TERMINAL_LIMITS.maxTerminals}
            onClick={createTab}
          >
            <MessageSquarePlus size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={styles.iconButton}
            aria-label="复制所选内容"
            title="复制"
            disabled={activeActions === undefined}
            onClick={() => {
              void activeActions?.copy()
            }}
          >
            <Copy size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={styles.iconButton}
            aria-label="粘贴剪贴板内容"
            title="粘贴"
            disabled={activeActions === undefined}
            onClick={() => {
              void activeActions?.paste()
            }}
          >
            <ClipboardPaste size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={styles.iconButton}
            aria-label="清除终端显示"
            title="清屏"
            disabled={activeActions === undefined}
            onClick={() => {
              activeActions?.clear()
            }}
          >
            <ScanLine size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={styles.iconButton}
            aria-label="重启当前终端"
            title="重启"
            disabled={activeKey === ''}
            onClick={() => {
              restartTab(activeKey)
            }}
          >
            <RotateCcw size={16} aria-hidden="true" />
          </button>
          {onOpenInMain !== undefined && (
            <button
              type="button"
              className={styles.iconButton}
              aria-label="在主区打开终端"
              title="在主区打开终端"
              onClick={onOpenInMain}
            >
              <PanelTopOpen size={16} aria-hidden="true" />
            </button>
          )}
        </div>
      </header>
      <div className={styles.panes}>
        {error !== null && (
          <AppAlert
            tone="error"
            title="终端操作失败"
            floating
            dismissAfterMs={8_000}
            onClose={clearError}
          >
            {error}
          </AppAlert>
        )}
        {visibleTabs.length === 0 && (
          <div className={styles.empty}>
            <TerminalSquare size={24} aria-hidden="true" />
            <strong>没有打开的终端</strong>
            <button type="button" disabled={!canCreate} onClick={createTab}>
              <MessageSquarePlus size={16} aria-hidden="true" />
              新建终端
            </button>
          </div>
        )}
        {tabs.map(tab => (
          <TerminalPane
            key={`${tab.key}:${String(tab.restart)}`}
            tabKey={tab.key}
            api={api}
            projectId={projectId}
            {...(tab.taskId === undefined ? {} : { taskId: tab.taskId })}
            {...(tab.initialCommand === undefined ? {} : { initialCommand: tab.initialCommand })}
            {...(tab.preservedTerminalId === undefined
              ? {}
              : { existingTerminalId: tab.preservedTerminalId })}
            active={visible && !closingKeys.has(tab.key) && tab.key === activeKey}
            onActions={registerActions}
            onStatus={handleStatus}
            onError={setError}
          />
        ))}
      </div>
    </section>
  )
}
