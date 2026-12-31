/**
 * 全局会话搜索弹窗：通过 Portal 渲染模态搜索对话框，合并本地标题/项目筛选与防抖后的后端全文检索，
 * 并维护键盘焦点陷阱与关闭后的焦点归还。
 * 运行在 renderer；持有全局 keydown 监听、搜索防抖定时器与进行中的检索请求，关闭或卸载时全部释放。
 */
import { LoaderCircle, Search, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import {
  DESKTOP_SESSION_SEARCH_QUERY_MAX_LENGTH,
  DESKTOP_SESSION_SEARCH_RESULT_LIMIT,
  sanitizeDesktopSessionSearchQuery,
  type DesktopSessionSearchResult,
} from '../../../../shared/session-capabilities.ts'
import { sessionsForProject, type ProjectSummary } from '../../domain/project.ts'
import { relativeTime, sessionTitle, type SessionSummary } from '../../domain/session.ts'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../hooks/useWorkspace.ts'

interface SessionSearchProps {
  open: boolean
  onClose(): void
  onSelectSession?(sessionId: string): void
}

type RemoteSearchState = DesktopSessionSearchResult & {
  readonly query: string
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
}

interface SearchResultEntry {
  readonly session: SessionSummary
  readonly project: string
  readonly snippet: string | undefined
}

interface SearchProjection {
  readonly items: readonly SearchResultEntry[]
  readonly hasMore: boolean
}

const SEARCH_DEBOUNCE_MS = 250

const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',')

const INITIAL_REMOTE_SEARCH: RemoteSearchState = Object.freeze({
  query: '',
  status: 'idle',
  items: Object.freeze([]),
  hasMore: false,
})

function buildSessionProjectOwners(
  sessions: readonly SessionSummary[],
  projects: readonly ProjectSummary[],
  workProject: ProjectSummary | null | undefined,
): Map<string, string> {
  const owners = new Map<string, string>()
  if (workProject !== null && workProject !== undefined) {
    for (const session of sessionsForProject(sessions, workProject)) {
      owners.set(session.sessionId, 'Work')
    }
  }
  for (const project of projects) {
    for (const session of sessionsForProject(sessions, project)) {
      if (!owners.has(session.sessionId)) {
        owners.set(session.sessionId, project.name)
      }
    }
  }
  return owners
}

function resolveProjectLabel(session: SessionSummary, owners: ReadonlyMap<string, string>): string {
  const owner = owners.get(session.sessionId)
  if (owner !== undefined) return owner
  if (typeof session.cwd === 'string' && session.cwd !== '') {
    const folder = session.cwd.split('/').findLast(part => part !== '')
    if (folder !== undefined) return `历史会话 · ${folder}`
  }
  return '历史会话'
}

function buildSearchProjection(options: {
  readonly query: string
  readonly sessions: readonly SessionSummary[]
  readonly projects: readonly ProjectSummary[]
  readonly workProject: ProjectSummary | null | undefined
  readonly remoteSearch: RemoteSearchState
}): SearchProjection {
  const { query, sessions, projects, workProject, remoteSearch } = options
  const normalized = query.trim().toLocaleLowerCase()
  const owners = buildSessionProjectOwners(sessions, projects, workProject)

  if (normalized === '') {
    return {
      items: sessions.map(session => ({
        session,
        project: resolveProjectLabel(session, owners),
        snippet: undefined,
      })),
      hasMore: false,
    }
  }

  const matchedRemote = remoteSearch.query === normalized ? remoteSearch.items : []
  const remoteBySessionId = new Map(matchedRemote.map(item => [item.sessionId, item]))
  const sessionById = new Map(sessions.map(session => [session.sessionId, session]))

  const merged: SessionSummary[] = []
  const seenIds = new Set<string>()
  for (const session of sessions) {
    if (session.blank) continue
    const titleHit = sessionTitle(session).toLocaleLowerCase().includes(normalized)
    const projectHit = resolveProjectLabel(session, owners).toLocaleLowerCase().includes(normalized)
    if (!titleHit && !projectHit) continue
    seenIds.add(session.sessionId)
    merged.push(session)
  }

  for (const remoteItem of matchedRemote) {
    const candidate = sessionById.get(remoteItem.sessionId)
    if (candidate === undefined || candidate.blank || seenIds.has(candidate.sessionId)) continue
    seenIds.add(candidate.sessionId)
    merged.push(candidate)
  }

  const matchesRemoteQuery = remoteSearch.query === normalized
  return {
    items: merged.slice(0, DESKTOP_SESSION_SEARCH_RESULT_LIMIT).map(session => ({
      session,
      project: resolveProjectLabel(session, owners),
      snippet: remoteBySessionId.get(session.sessionId)?.snippet,
    })),
    hasMore:
      matchesRemoteQuery &&
      (remoteSearch.hasMore || merged.length > DESKTOP_SESSION_SEARCH_RESULT_LIMIT),
  }
}

function cycleDialogTabFocus(dialog: HTMLElement, event: KeyboardEvent): void {
  const focusables = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)]
  if (focusables.length === 0) {
    event.preventDefault()
    return
  }
  const first = focusables[0]
  const last = focusables.at(-1)
  if (first === undefined || last === undefined) return

  if (!dialog.contains(document.activeElement)) {
    event.preventDefault()
    const target = event.shiftKey ? last : first
    target.focus()
    return
  }
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault()
    last.focus()
    return
  }
  if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault()
    first.focus()
  }
}

function useSearchDialogLifecycle(options: {
  readonly open: boolean
  readonly dialogRef: RefObject<HTMLDivElement | null>
  readonly inputRef: RefObject<HTMLInputElement | null>
  readonly onClose: () => void
  readonly onReset: () => void
  readonly onCancelSearch: () => void
}): void {
  const { open, dialogRef, inputRef, onClose, onReset, onCancelSearch } = options
  const priorFocusRef = useRef<HTMLElement | null>(null)
  const onResetRef = useRef(onReset)
  onResetRef.current = onReset
  const onCancelSearchRef = useRef(onCancelSearch)
  onCancelSearchRef.current = onCancelSearch

  useEffect(() => {
    if (!open) return
    priorFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
    onResetRef.current()

    const focusFrame = window.requestAnimationFrame(() => {
      inputRef.current?.focus()
    })

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
        return
      }
      if (event.key === 'Tab' && dialogRef.current !== null) {
        cycleDialogTabFocus(dialogRef.current, event)
      }
    }

    document.addEventListener('keydown', handleKeyDown)
    return () => {
      window.cancelAnimationFrame(focusFrame)
      document.removeEventListener('keydown', handleKeyDown)
      // 搜索命中后可能开启新标签并移动入口位置，旧触发节点脱树时回退到当前搜索按钮。
      const fallbackTrigger = document.querySelector<HTMLButtonElement>(
        'button[aria-controls="session-search-dialog"]',
      )
      const returnFocus = priorFocusRef.current?.isConnected
        ? priorFocusRef.current
        : fallbackTrigger
      returnFocus?.focus()
      priorFocusRef.current = null
      onCancelSearchRef.current()
    }
  }, [dialogRef, inputRef, onClose, open])
}

function useRemoteSessionSearch(
  open: boolean,
  query: string,
  setRemoteSearch: (state: RemoteSearchState) => void,
): void {
  const store = useWorkspaceStore()

  useEffect(() => {
    if (!open) return
    const normalized = query.trim().toLocaleLowerCase()
    if (normalized === '') {
      store.cancelSessionSearch()
      setRemoteSearch(INITIAL_REMOTE_SEARCH)
      return
    }

    setRemoteSearch({ query: normalized, status: 'loading', items: [], hasMore: false })
    let active = true
    const timer = window.setTimeout(() => {
      void store
        .searchSessions(normalized)
        .then(result => {
          if (active) setRemoteSearch({ query: normalized, status: 'ready', ...result })
        })
        .catch(() => {
          if (active) {
            setRemoteSearch({ query: normalized, status: 'error', items: [], hasMore: false })
          }
        })
    }, SEARCH_DEBOUNCE_MS)

    return () => {
      active = false
      window.clearTimeout(timer)
      store.cancelSessionSearch()
    }
  }, [open, query, setRemoteSearch, store])
}

function SearchStatusLine({
  query,
  remoteStatus,
  resultCount,
}: {
  readonly query: string
  readonly remoteStatus: RemoteSearchState['status']
  readonly resultCount: number
}) {
  const trimmed = query.trim()
  if (remoteStatus === 'loading' && trimmed !== '') {
    return (
      <p className="session-search-count" aria-live="polite">
        <LoaderCircle className="spin" size={13} aria-hidden="true" />
        正在搜索已保存内容…
      </p>
    )
  }
  const summary =
    trimmed === '' ? `${String(resultCount)} 个会话` : `${String(resultCount)} 个匹配结果`
  return (
    <p className="session-search-count" aria-live="polite">
      {summary}
    </p>
  )
}

/** 渲染模态会话搜索对话框，支持标题、项目与历史正文联合检索。 */
export function SessionSearch({ open, onClose, onSelectSession }: SessionSearchProps) {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const [query, setQuery] = useState('')
  const [remoteSearch, setRemoteSearch] = useState<RemoteSearchState>(INITIAL_REMOTE_SEARCH)
  const dialogRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  const projection = useMemo(
    () =>
      buildSearchProjection({
        query,
        sessions: snapshot.sessions,
        projects: snapshot.projects,
        workProject: snapshot.workProject,
        remoteSearch,
      }),
    [query, remoteSearch, snapshot.projects, snapshot.sessions, snapshot.workProject],
  )

  useSearchDialogLifecycle({
    open,
    dialogRef,
    inputRef,
    onClose,
    onReset: () => {
      setQuery('')
      setRemoteSearch(INITIAL_REMOTE_SEARCH)
    },
    onCancelSearch: () => {
      store.cancelSessionSearch()
    },
  })

  useRemoteSessionSearch(open, query, setRemoteSearch)

  if (!open) return null

  const trimmedQuery = query.trim()
  const chooseSession = (sessionId: string) => {
    if (onSelectSession === undefined) {
      store.selectSession(sessionId)
    } else {
      onSelectSession(sessionId)
    }
    onClose()
  }

  return createPortal(
    <div
      className="session-search-backdrop"
      onClick={event => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        id="session-search-dialog"
        ref={dialogRef}
        className="session-search-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="session-search-title"
        aria-describedby="session-search-description"
      >
        <header>
          <div>
            <h2 id="session-search-title">搜索会话</h2>
            <p id="session-search-description">搜索全部会话的标题、所属项目和已保存的聊天内容。</p>
          </div>
          <button
            className="session-search-close"
            type="button"
            aria-label="关闭会话搜索"
            onClick={onClose}
          >
            <X size={17} aria-hidden="true" />
          </button>
        </header>

        <label className="session-search-input">
          <Search size={16} aria-hidden="true" />
          <span className="visually-hidden">会话搜索词</span>
          <input
            ref={inputRef}
            type="search"
            value={query}
            placeholder="搜索标题、项目或聊天内容"
            autoComplete="off"
            spellCheck="false"
            aria-controls="session-search-results"
            maxLength={DESKTOP_SESSION_SEARCH_QUERY_MAX_LENGTH}
            onChange={event => {
              setQuery(sanitizeDesktopSessionSearchQuery(event.currentTarget.value))
            }}
          />
        </label>

        <SearchStatusLine
          query={query}
          remoteStatus={remoteSearch.status}
          resultCount={projection.items.length}
        />

        <ul
          id="session-search-results"
          className="session-search-results"
          aria-label="会话搜索结果"
        >
          {projection.items.map(({ session, project, snippet }) => {
            const isActive = session.sessionId === snapshot.selectedSessionId
            const itemClass = isActive ? 'session-search-result is-active' : 'session-search-result'
            return (
              <li key={session.sessionId}>
                <button
                  className={itemClass}
                  type="button"
                  aria-current={isActive ? 'true' : undefined}
                  onClick={() => {
                    chooseSession(session.sessionId)
                  }}
                >
                  <span>
                    <strong>{sessionTitle(session)}</strong>
                    <small>{project}</small>
                    {snippet !== undefined && snippet !== '' && (
                      <span className="session-search-result__snippet">{snippet}</span>
                    )}
                  </span>
                  <time>{relativeTime(session.updatedAt)}</time>
                </button>
              </li>
            )
          })}
        </ul>

        {remoteSearch.status === 'error' && trimmedQuery !== '' && (
          <p className="session-search-notice" role="status">
            内容搜索暂不可用，当前仍显示标题和项目名称匹配。
          </p>
        )}
        {projection.hasMore && (
          <p className="session-search-notice">结果超过 20 个，请缩小搜索范围。</p>
        )}
        {projection.items.length === 0 && remoteSearch.status !== 'loading' && (
          <p className="session-search-empty" role="status">
            {trimmedQuery === '' ? '当前还没有会话。' : `没有找到与“${trimmedQuery}”相关的会话。`}
          </p>
        )}
      </div>
    </div>,
    document.body,
  )
}
