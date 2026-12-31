/**
 * 项目内容全文搜索对话框：运行在 renderer。
 * 通过 Portal 在文档顶层展示防抖文本搜索、大小写开关与按文件分组的命中行列表；
 * 关闭或卸载时自动撤销文档键盘监听、定时防抖并取消未完成的后端内容搜索任务。
 */
import { CaseSensitive, FileSearch, LoaderCircle, Search, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { AppAlert } from '../../shared/ui/AppAlert.tsx'
import { useProjectWorkspace } from '../project-workspace/ProjectWorkspaceProvider.tsx'
import type { ContentSearchMatch, ContentSearchResult } from '../project-workspace/project-types.ts'

interface ProjectSearchDialogProps {
  readonly open: boolean
  readonly onClose: () => void
}

const SEARCH_DEBOUNCE_MS = 180

const EMPTY_SEARCH_RESULT: ContentSearchResult = Object.freeze({
  items: Object.freeze([]),
  hasMore: false,
})

function groupMatchesByPath(
  matches: readonly ContentSearchMatch[],
): readonly (readonly [string, readonly ContentSearchMatch[]])[] {
  const buckets = new Map<string, ContentSearchMatch[]>()
  for (const match of matches) {
    const bucket = buckets.get(match.relativePath)
    if (bucket === undefined) buckets.set(match.relativePath, [match])
    else bucket.push(match)
  }
  return [...buckets.entries()]
}

function formatSearchStatusMessage(options: {
  readonly trimmedQuery: string
  readonly loading: boolean
  readonly matchCount: number
  readonly fileCount: number
}): string {
  if (options.trimmedQuery === '') return '输入文本后开始搜索；新查询会停止上一轮搜索。'
  if (options.loading) return '正在搜索当前项目…'
  return `找到 ${String(options.matchCount)} 处匹配，分布于 ${String(options.fileCount)} 个文件`
}

function SearchResultGroup({
  relativePath,
  matches,
  onSelectMatch,
}: {
  readonly relativePath: string
  readonly matches: readonly ContentSearchMatch[]
  readonly onSelectMatch: (relativePath: string, line: number) => void
}) {
  return (
    <section className="project-search-group">
      <h3>
        <FileSearch size={14} aria-hidden="true" />
        {relativePath}
        <span>{matches.length}</span>
      </h3>
      <ul>
        {matches.map(item => (
          <li key={`${item.relativePath}:${String(item.line)}:${String(item.column)}`}>
            <button
              type="button"
              onClick={() => {
                onSelectMatch(item.relativePath, item.line)
              }}
            >
              <span>
                {item.line}:{item.column}
              </span>
              <code>{item.preview === '' ? '空行' : item.preview}</code>
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}

function useProjectContentSearchState(options: {
  readonly open: boolean
  readonly onClose: () => void
  readonly inputRef: RefObject<HTMLInputElement | null>
  readonly searchContent: (query: string, caseSensitive: boolean) => Promise<ContentSearchResult>
  readonly cancelContentSearch: () => void
}) {
  const { open, onClose, inputRef, searchContent, cancelContentSearch } = options
  const [query, setQuery] = useState('')
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [result, setResult] = useState<ContentSearchResult>(EMPTY_SEARCH_RESULT)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const generationRef = useRef(0)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  // 必须在搜索执行副作用之前注册：打开时复位状态并聚焦，关闭时递增代次并取消未决搜索。
  useEffect(() => {
    if (!open) return undefined
    setQuery('')
    setCaseSensitive(false)
    setResult(EMPTY_SEARCH_RESULT)
    setError(null)
    const focusFrame = requestAnimationFrame(() => {
      inputRef.current?.focus()
    })
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      onCloseRef.current()
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      cancelAnimationFrame(focusFrame)
      document.removeEventListener('keydown', handleKeyDown)
      generationRef.current += 1
      cancelContentSearch()
    }
  }, [cancelContentSearch, inputRef, open])

  // 仅依赖稳定的搜索与取消回调，避免工作区草稿更新误中断当前搜索。
  useEffect(() => {
    if (!open) return undefined
    const normalized = query.trim()
    if (normalized === '') {
      generationRef.current += 1
      cancelContentSearch()
      setResult(EMPTY_SEARCH_RESULT)
      setLoading(false)
      setError(null)
      return undefined
    }
    const token = generationRef.current + 1
    generationRef.current = token
    setLoading(true)
    setError(null)
    const timerId = window.setTimeout(() => {
      void searchContent(normalized, caseSensitive)
        .then(nextResult => {
          if (generationRef.current === token) setResult(nextResult)
        })
        .catch((caught: unknown) => {
          if (generationRef.current !== token) return
          const message = caught instanceof Error ? caught.message : '无法搜索项目内容'
          if (!message.includes('已取消')) setError(message)
          setResult(EMPTY_SEARCH_RESULT)
        })
        .finally(() => {
          if (generationRef.current === token) setLoading(false)
        })
    }, SEARCH_DEBOUNCE_MS)
    return () => {
      window.clearTimeout(timerId)
    }
  }, [cancelContentSearch, caseSensitive, open, query, searchContent])

  return { query, setQuery, caseSensitive, setCaseSensitive, result, loading, error, setError }
}

/** 渲染项目全文普通文本搜索弹窗，并在用户选择匹配行后跳转打开对应文件。 */
export function ProjectSearchDialog({ open, onClose }: ProjectSearchDialogProps) {
  const { searchContent, cancelContentSearch, openFile } = useProjectWorkspace()
  const inputRef = useRef<HTMLInputElement>(null)
  const { query, setQuery, caseSensitive, setCaseSensitive, result, loading, error, setError } =
    useProjectContentSearchState({
      open,
      onClose,
      inputRef,
      searchContent,
      cancelContentSearch,
    })

  const groupedMatches = useMemo(() => groupMatchesByPath(result.items), [result.items])

  if (!open) return null

  const trimmedQuery = query.trim()
  const statusText = formatSearchStatusMessage({
    trimmedQuery,
    loading,
    matchCount: result.items.length,
    fileCount: groupedMatches.length,
  })
  const handleChooseMatch = (relativePath: string, line: number) => {
    void openFile(relativePath, line)
    onClose()
  }

  return createPortal(
    <div
      className="project-search-backdrop"
      onClick={event => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <section
        className="project-search-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="project-search-title"
        aria-describedby="project-search-description"
      >
        <header>
          <div>
            <h2 id="project-search-title">搜索项目内容</h2>
            <p id="project-search-description">在当前项目的可见文本文件中查找普通文本。</p>
          </div>
          <button type="button" aria-label="关闭项目内容搜索" onClick={onClose}>
            <X size={17} aria-hidden="true" />
          </button>
        </header>
        <div className="project-search-controls">
          <label>
            <Search size={16} aria-hidden="true" />
            <span className="visually-hidden">项目内容搜索词</span>
            <input
              ref={inputRef}
              type="search"
              value={query}
              maxLength={256}
              placeholder="输入要查找的文本"
              autoComplete="off"
              spellCheck="false"
              onChange={event => {
                setQuery(event.currentTarget.value)
              }}
            />
            {loading && <LoaderCircle className="spin" size={14} aria-label="正在搜索项目内容" />}
          </label>
          <button
            type="button"
            aria-label="区分大小写"
            aria-pressed={caseSensitive}
            title="区分大小写"
            onClick={() => {
              setCaseSensitive(value => !value)
            }}
          >
            <CaseSensitive size={17} aria-hidden="true" />
          </button>
        </div>
        <p className="project-search-status" aria-live="polite">
          {statusText}
        </p>
        {error !== null && (
          <div className="project-search-alert">
            <AppAlert
              tone="error"
              title="项目内容搜索失败"
              onClose={() => {
                setError(null)
              }}
            >
              {error}
            </AppAlert>
          </div>
        )}
        <div className="project-search-results" aria-label="项目内容搜索结果">
          {groupedMatches.map(([relativePath, matches]) => (
            <SearchResultGroup
              key={relativePath}
              relativePath={relativePath}
              matches={matches}
              onSelectMatch={handleChooseMatch}
            />
          ))}
          {!loading && error === null && trimmedQuery !== '' && result.items.length === 0 && (
            <p className="project-search-empty">当前项目没有匹配内容。</p>
          )}
        </div>
        {result.hasMore && <footer>结果超过 200 处；请缩小搜索词以查看更精确的匹配。</footer>}
      </section>
    </div>,
    document.body,
  )
}
