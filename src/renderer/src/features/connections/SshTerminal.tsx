/**
 * 交互式 SSH 终端视图：运行在 renderer，使用 xterm.js 与 FitAddon 订阅后台 SSH 终端流。
 * 持有前端 xterm 实例、容器尺寸观察器与外观主题观察器，在卸载时释放；
 * 远程 SSH 会话本身仍由连接工作区的显式关闭动作负责销毁。
 */
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { useEffect, useRef } from 'react'
import type {
  SshTerminal as TerminalState,
  SshTerminalEvent,
} from '../../../../../packages/connections/ssh/types.d.ts'
import { callRemote, followRemote } from '../../plugins/sdk.ts'

const RESIZE_DEBOUNCE_MS = 64
const MIN_COLUMNS = 2
const MAX_COLUMNS = 500
const MIN_ROWS = 1
const MAX_ROWS = 200
const THEME_ATTRIBUTE_FILTER = ['style', 'class', 'data-theme', 'data-color-scheme']

function readTerminalTheme() {
  const computed = getComputedStyle(document.documentElement)
  const readVar = (token: string) => computed.getPropertyValue(token).trim()
  return {
    background: readVar('--editor-background'),
    foreground: readVar('--editor-text'),
    cursor: readVar('--editor-cursor'),
    selectionBackground: readVar('--editor-selection'),
  }
}

function clampSize(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function applyTerminalEvent(
  instance: Terminal,
  event: SshTerminalEvent,
  onStatus: (value: TerminalState) => void,
) {
  if (event.type === 'snapshot') {
    instance.reset()
    instance.write(event.data)
    onStatus(event.terminal)
    return
  }
  if (event.type === 'data') {
    instance.write(event.data)
    return
  }
  onStatus(event.terminal)
  if (event.terminal.status === 'disconnected') {
    instance.write('\r\n\x1b[90m[SSH 连接已断开]\x1b[0m\r\n')
  }
}

function attachResizeDebounce(element: HTMLDivElement, fit: FitAddon): () => void {
  let timerId = 0
  const observer = new ResizeObserver(() => {
    if (timerId !== 0) window.clearTimeout(timerId)
    // 拖拽分栏时会连续触发尺寸回调，合并为一次 fit 避免向远端高频发送 PTY resize。
    timerId = window.setTimeout(() => {
      timerId = 0
      if (element.clientWidth > 0 && element.clientHeight > 0) fit.fit()
    }, RESIZE_DEBOUNCE_MS)
  })
  observer.observe(element)
  return () => {
    if (timerId !== 0) window.clearTimeout(timerId)
    observer.disconnect()
  }
}

function attachThemeObserver(instance: Terminal): () => void {
  let lastSignature = JSON.stringify(instance.options.theme)
  const observer = new MutationObserver(() => {
    const nextTheme = readTerminalTheme()
    const nextSignature = JSON.stringify(nextTheme)
    if (nextSignature === lastSignature) return
    lastSignature = nextSignature
    instance.options.theme = nextTheme
  })
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: THEME_ATTRIBUTE_FILTER,
  })
  return () => observer.disconnect()
}

/** 渲染与指定 SSH 终端会话绑定的 xterm 面板；显隐切换仅暂停绘制，不断开通道。 */
export function SshTerminal({
  terminal,
  active,
  focusOnActivate = true,
  onStatus,
  onError,
}: {
  terminal: TerminalState
  active: boolean
  focusOnActivate?: boolean
  onStatus(value: TerminalState): void
  onError(error: unknown): void
}) {
  const containerRef = useRef<HTMLDivElement>(null)
  const callbacksRef = useRef({ onStatus, onError })
  const xtermRef = useRef<Terminal | null>(null)
  const fitAddonRef = useRef<FitAddon | null>(null)
  callbacksRef.current = { onStatus, onError }

  useEffect(() => {
    const element = containerRef.current
    if (!element) return undefined

    const lifecycle = new AbortController()
    const reportError = (cause: unknown) => {
      if (!lifecycle.signal.aborted) callbacksRef.current.onError(cause)
    }

    const instance = new Terminal({
      fontFamily: 'ui-monospace, Menlo, monospace',
      fontSize: 13,
      lineHeight: 1.25,
      scrollback: 10000,
      cursorBlink: true,
      minimumContrastRatio: 4.5,
      theme: readTerminalTheme(),
    })
    const fitAddon = new FitAddon()
    instance.loadAddon(fitAddon)
    instance.open(element)
    xtermRef.current = instance
    fitAddonRef.current = fitAddon

    const inputDisposable = instance.onData(data => {
      void callRemote('mydshSsh/input', { id: terminal.id, data }, lifecycle.signal).catch(
        reportError,
      )
    })
    const resizeDisposable = instance.onResize(({ cols, rows }) => {
      void callRemote(
        'mydshSsh/resize',
        {
          id: terminal.id,
          columns: clampSize(cols, MIN_COLUMNS, MAX_COLUMNS),
          rows: clampSize(rows, MIN_ROWS, MAX_ROWS),
        },
        lifecycle.signal,
      ).catch(reportError)
    })
    const stopStream = followRemote(
      'mydshSsh/events',
      { id: terminal.id },
      rawEvent =>
        applyTerminalEvent(instance, rawEvent as SshTerminalEvent, callbacksRef.current.onStatus),
      reportError,
    )
    const detachResize = attachResizeDebounce(element, fitAddon)
    const detachTheme = attachThemeObserver(instance)

    return () => {
      lifecycle.abort()
      stopStream()
      inputDisposable.dispose()
      resizeDisposable.dispose()
      detachResize()
      detachTheme()
      instance.dispose()
      xtermRef.current = null
      fitAddonRef.current = null
    }
  }, [terminal.id])

  useEffect(() => {
    if (!active) return undefined
    const frameId = requestAnimationFrame(() => {
      fitAddonRef.current?.fit()
      if (focusOnActivate) xtermRef.current?.focus()
    })
    return () => cancelAnimationFrame(frameId)
  }, [active, focusOnActivate])

  return (
    <div
      ref={containerRef}
      className="connections-terminal"
      id={`ssh-terminal-panel-${terminal.id}`}
      role="tabpanel"
      aria-labelledby={`ssh-terminal-tab-${terminal.id}`}
      hidden={!active}
      data-ssh-terminal={terminal.id}
      aria-label={`SSH 终端：${terminal.name}`}
    />
  )
}
