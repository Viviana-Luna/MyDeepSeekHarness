/**
 * 内置浏览器面板组件：运行在 renderer。
 * 提供独立导航栏（后退、前进、刷新/停止、地址栏、本地预览徽章与外部浏览器打开）、
 * AI 自动化接管提示条及底层原生 `WebContentsView` 视口宿主；卸载时释放浏览器与自动化订阅并隐藏原生视图。
 */
import {
  ArrowLeft,
  ArrowRight,
  CornerDownLeft,
  ExternalLink,
  Globe,
  LoaderCircle,
  RotateCw,
  ShieldAlert,
  Square,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  formatKillSwitchLabel,
  type AutomationTakeoverState,
} from '../../../../shared/automation.ts'
import {
  EMPTY_BROWSER_STATE,
  type BrowserRequest,
  type BrowserState,
} from '../../../../shared/browser.ts'
import { useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import type { IslandPresentationProps } from '../../plugins/registry.ts'
import { useWorkspaceTabs } from '../workspace-tabs/WorkspaceTabsProvider.tsx'
import { useBrowserViewportSync, type TabScopedBrowserClient } from './useBrowserViewportSync.ts'
import './browser.css'

function resolveAddressText(state: BrowserState): string {
  return state.previewPath || state.url
}

function BrowserTakeoverBar() {
  const automation = window.dshDesktop?.automation
  const [takeover, setTakeover] = useState<AutomationTakeoverState | null>(null)
  const [stopping, setStopping] = useState(false)
  const [stopError, setStopError] = useState('')

  useEffect(() => {
    if (automation === undefined) return undefined
    let mounted = true
    void automation
      .status()
      .then(status => {
        if (mounted) setTakeover(status.takeover)
      })
      .catch(() => {})
    const unsubscribe = automation.onStateChanged(next => {
      if (!mounted) return
      setTakeover(next)
      if (!next.active) setStopError('')
    })
    return () => {
      mounted = false
      unsubscribe()
    }
  }, [automation])

  if (automation === undefined || !takeover?.active || takeover.kind !== 'embedded-browser') {
    return null
  }

  const killLabel = formatKillSwitchLabel(takeover.killSwitchShortcut)
  const summary =
    stopError || `AI 正在控制内置浏览器（第 ${takeover.stepCount} 步）· 可随时按 ${killLabel} 急停`

  return (
    <div className="browser-takeover-bar" role="status" aria-live="polite">
      <ShieldAlert size={13} aria-hidden="true" />
      <span title={summary}>{summary}</span>
      <button
        type="button"
        disabled={stopping}
        onClick={() => {
          setStopping(true)
          setStopError('')
          void automation
            .stopTakeover()
            .catch(() => {
              setStopError('停止接管失败，请重试或按急停快捷键')
            })
            .finally(() => {
              setStopping(false)
            })
        }}
      >
        <Square size={11} aria-hidden="true" />
        <span>{stopping ? '停止中…' : '停止接管'}</span>
      </button>
    </div>
  )
}

interface BrowserToolbarProps {
  readonly state: BrowserState
  readonly previewPath: string | null
  readonly address: string
  readonly hasClient: boolean
  readonly onAddressChange: (nextAddress: string) => void
  readonly onRequest: (request: BrowserRequest) => void
}

function BrowserToolbar({
  state,
  previewPath,
  address,
  hasClient,
  onAddressChange,
  onRequest,
}: BrowserToolbarProps) {
  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (previewPath !== null && address.trim() === previewPath) {
      onRequest({ action: 'reload' })
      return
    }
    onRequest({ action: 'navigate', url: address })
  }

  return (
    <form className="browser-toolbar" onSubmit={handleSubmit}>
      <button
        type="button"
        className="browser-nav-button"
        aria-label="网页后退"
        title="后退"
        disabled={!state.canGoBack}
        onClick={() => {
          onRequest({ action: 'back' })
        }}
      >
        <ArrowLeft size={15} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="browser-nav-button"
        aria-label="网页前进"
        title="前进"
        disabled={!state.canGoForward}
        onClick={() => {
          onRequest({ action: 'forward' })
        }}
      >
        <ArrowRight size={15} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="browser-nav-button"
        aria-label={state.loading ? '停止加载网页' : '重新加载网页'}
        title={state.loading ? '停止加载' : '重新加载'}
        disabled={!state.url}
        onClick={() => {
          onRequest({ action: state.loading ? 'stop' : 'reload' })
        }}
      >
        {state.loading ? (
          <X size={15} aria-hidden="true" />
        ) : (
          <RotateCw size={14} aria-hidden="true" />
        )}
      </button>
      {previewPath !== null && (
        <span className="browser-preview-badge" title={`本地项目预览：${previewPath}`}>
          本地预览
        </span>
      )}
      <div className="browser-address-field">
        <input
          type="text"
          inputMode="url"
          aria-label="网页地址"
          placeholder="输入网址或 localhost 地址"
          value={address}
          onChange={event => {
            onAddressChange(event.target.value)
          }}
          onFocus={event => {
            event.currentTarget.select()
          }}
        />
        <button
          type="submit"
          className="browser-go-button"
          aria-label="打开网页"
          title="前往输入的网址（Enter）"
          disabled={!address.trim() || !hasClient}
        >
          <CornerDownLeft size={13} aria-hidden="true" />
          <span className="browser-action-label">前往</span>
        </button>
      </div>
      <button
        type="button"
        className="browser-external-button"
        aria-label="在系统浏览器中打开"
        title="在系统浏览器中打开当前网页"
        disabled={!state.url}
        onClick={() => {
          onRequest({ action: 'external' })
        }}
      >
        <ExternalLink size={14} aria-hidden="true" />
        <span className="browser-action-label">外部打开</span>
      </button>
    </form>
  )
}

function renderViewportFallback(options: {
  readonly errorMessage: string
  readonly hasUrl: boolean
  readonly hasClient: boolean
  readonly onReload: () => void
}): ReactNode {
  if (options.errorMessage !== '') {
    return (
      <div className="browser-empty" role="alert">
        <Globe size={24} />
        <p>{options.errorMessage}</p>
        <button type="button" onClick={options.onReload}>
          重新加载
        </button>
      </div>
    )
  }
  if (!options.hasUrl) {
    return (
      <div className="browser-empty">
        <Globe size={28} />
        <strong>浏览网页与本地预览</strong>
        <p>
          {options.hasClient
            ? '输入网址开始，网页会保留在当前窗口。'
            : '内置浏览器需要在 MyDSH 桌面应用中使用。'}
        </p>
      </div>
    )
  }
  return null
}

function useBrowserSession(tabId: string, client: TabScopedBrowserClient | undefined) {
  const tabs = useWorkspaceTabs()
  const store = useWorkspaceStore()
  const [state, setState] = useState<BrowserState>(EMPTY_BROWSER_STATE)
  const [hydrated, setHydrated] = useState(false)
  const [address, setAddress] = useState('')
  const [error, setError] = useState('')
  const aliveRef = useRef(true)
  const latestAddressRef = useRef('')

  const activateTabRef = useRef<() => void>(() => {})
  activateTabRef.current = () => {
    const workTabId = `browser:${tabId}`
    if (tabs?.split?.includes(workTabId)) tabs.focus(workTabId)
    else {
      tabs?.selectBrowser?.(tabId)
      store.setView('browser')
    }
  }

  const updateBrowser = tabs?.updateBrowser
  const previewPath = state.previewPath ?? null
  const previewFileName = previewPath?.split('/').at(-1) ?? ''

  useEffect(() => {
    const resolvedTitle = state.title || previewFileName || state.url
    if (!hydrated && !resolvedTitle) return
    updateBrowser?.(tabId, resolvedTitle || '新网页')
  }, [hydrated, previewFileName, state.title, state.url, tabId, updateBrowser])

  useEffect(() => {
    aliveRef.current = true
    setHydrated(false)
    void client
      ?.request({ action: 'read' })
      .then(snapshot => {
        if (!aliveRef.current) return
        setHydrated(true)
        setState(snapshot)
        const shown = resolveAddressText(snapshot)
        latestAddressRef.current = shown
        setAddress(shown)
      })
      .catch(caught => {
        if (aliveRef.current) {
          setError(caught instanceof Error ? caught.message : '无法读取浏览器状态')
        }
      })
    const unsubscribe = client?.onChanged(next => {
      if (!aliveRef.current) return
      setHydrated(true)
      if (next.focused) activateTabRef.current()
      setState(next)
      const shown = resolveAddressText(next)
      if (shown !== latestAddressRef.current) {
        latestAddressRef.current = shown
        setAddress(shown)
      }
    })
    return () => {
      aliveRef.current = false
      unsubscribe?.()
      void client?.request({ action: 'layout', visible: false }).catch(() => {})
    }
  }, [client, tabId])

  const sendRequest = useCallback(
    (request: BrowserRequest) => {
      setError('')
      void client
        ?.request(request)
        .then(next => {
          if (!aliveRef.current) return
          setState(next)
          if (request.action !== 'read') {
            const shown = resolveAddressText(next)
            latestAddressRef.current = shown
            setAddress(shown)
          }
        })
        .catch(caught => {
          if (aliveRef.current) {
            setError(caught instanceof Error ? caught.message : '浏览器操作失败')
          }
        })
    },
    [client],
  )

  return { state, previewPath, address, setAddress, error, sendRequest }
}

/** 渲染与指定标签绑定的内置浏览器面板，管理地址栏交互、错误空态与原生视口同步。 */
export function BrowserPanel({
  visibility,
  tabId = 'default',
}: IslandPresentationProps & { readonly tabId?: string }) {
  const bridge = window.dshDesktop?.browser
  const client = useMemo<TabScopedBrowserClient | undefined>(() => {
    if (bridge === undefined) return undefined
    return {
      request: request => bridge.request({ ...request, tabId }),
      onChanged: listener =>
        bridge.onChanged(value => {
          if ((value.tabId ?? 'default') === tabId) listener(value)
        }),
    }
  }, [bridge, tabId])

  const viewportRef = useRef<HTMLDivElement>(null)
  const { state, previewPath, address, setAddress, error, sendRequest } = useBrowserSession(
    tabId,
    client,
  )
  const combinedError = error || state.error || ''

  useBrowserViewportSync({
    viewportRef,
    client,
    visibility,
    hasError: Boolean(combinedError),
    url: state.url,
  })

  return (
    <section className="browser-panel" aria-label="内置浏览器">
      <BrowserToolbar
        state={state}
        previewPath={previewPath}
        address={address}
        hasClient={client !== undefined}
        onAddressChange={setAddress}
        onRequest={sendRequest}
      />
      <BrowserTakeoverBar />
      {state.url && (
        <div className="browser-caption">
          {state.loading && <LoaderCircle size={12} className="spin" aria-hidden="true" />}
          <span title={previewPath ?? (state.title || state.url)}>
            {state.title || previewPath || state.url}
          </span>
          <button
            type="button"
            aria-label="关闭网页"
            title="关闭当前网页"
            onClick={() => {
              sendRequest({ action: 'close' })
            }}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      )}
      <div className="browser-viewport" ref={viewportRef}>
        {renderViewportFallback({
          errorMessage: combinedError,
          hasUrl: Boolean(state.url),
          hasClient: client !== undefined,
          onReload: () => {
            sendRequest({ action: 'reload' })
          },
        })}
      </div>
    </section>
  )
}
