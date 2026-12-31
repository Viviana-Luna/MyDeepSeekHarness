/**
 * 快速打开项目文件对话框：运行在 renderer。
 * 按文件名或相对路径防抖查询项目文件索引，支持焦点陷阱、键盘上下选择与回车打开；
 * 关闭或卸载时自动撤销键盘监听、清理未决查询并将焦点归还触发元素。
 */
import { File, LoaderCircle, Search, X } from 'lucide-react'
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import { useProjectWorkspace } from '../project-workspace/ProjectWorkspaceProvider.tsx'
import type {
  FileIndexMatch,
  FileIndexPhase,
  FileIndexQueryResult,
} from '../project-workspace/project-types.ts'

interface QuickOpenDialogProps {
  readonly open: boolean
  readonly onClose: () => void
}

const QUERY_DEBOUNCE_MS = 100
const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  'input:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',')

const EMPTY_QUERY_RESULT: FileIndexQueryResult = {
  items: [],
  hasMore: false,
}

function formatQuickOpenStatus(options: {
  readonly phase: FileIndexPhase
  readonly fileCount: number
  readonly error: string | null
  readonly trimmedQuery: string
  readonly resultCount: number
}): string {
  if (options.phase === 'building') return '正在建立项目文件索引…'
  if (options.error !== null) return options.error
  if (options.trimmedQuery === '') {
    return `已索引 ${String(options.fileCount)} 个文件，显示 ${String(options.resultCount)} 个`
  }
  return `${String(options.resultCount)} 个匹配文件`
}

function trapDialogTabKey(event: KeyboardEvent, container: HTMLElement | null): void {
  if (container === null) return
  const focusable = [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)]
  const first = focusable[0]
  const last = focusable.at(-1)
  if (first === undefined || last === undefined) {
    event.preventDefault()
    return
  }
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault()
    last.focus()
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault()
    first.focus()
  }
}

function QuickOpenResultList({
  items,
  activeIndex,
  onHover,
  onChoose,
}: {
  readonly items: readonly FileIndexMatch[]
  readonly activeIndex: number
  readonly onHover: (index: number) => void
  readonly onChoose: (index: number) => void
}) {
  useEffect(() => {
    const activeNode = document.getElementById(`quick-open-result-${String(activeIndex)}`)
    if (typeof activeNode?.scrollIntoView === 'function') {
      activeNode.scrollIntoView({ block: 'nearest' })
    }
  }, [activeIndex])

  return (
    <ul
      id="quick-open-results"
      className="quick-open-results"
      role="listbox"
      aria-label="文件搜索结果"
    >
      {items.map((item, index) => (
        <li key={item.relativePath}>
          <button
            id={`quick-open-result-${String(index)}`}
            type="button"
            role="option"
            aria-selected={index === activeIndex}
            className={index === activeIndex ? 'is-active' : ''}
            onMouseEnter={() => {
              onHover(index)
            }}
            onClick={() => {
              onChoose(index)
            }}
          >
            <File size={15} aria-hidden="true" />
            <span>
              <strong>{item.name}</strong>
              <small>{item.directory === '' ? '项目根目录' : item.directory}</small>
            </span>
          </button>
        </li>
      ))}
    </ul>
  )
}

function useQuickOpenState(options: {
  readonly open: boolean
  readonly indexPhase: FileIndexPhase
  readonly buildFileIndex: () => Promise<void>
  readonly queryFiles: (query: string) => Promise<FileIndexQueryResult>
  readonly onClose: () => void
  readonly dialogRef: RefObject<HTMLDivElement | null>
  readonly inputRef: RefObject<HTMLInputElement | null>
}) {
  const { open, indexPhase, buildFileIndex, queryFiles, onClose, dialogRef, inputRef } = options
  const [query, setQuery] = useState('')
  const [result, setResult] = useState<FileIndexQueryResult>(EMPTY_QUERY_RESULT)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [activeIndex, setActiveIndex] = useState(0)

  const previousFocusRef = useRef<HTMLElement | null>(null)
  const generationRef = useRef(0)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const indexPhaseRef = useRef(indexPhase)
  indexPhaseRef.current = indexPhase

  // 必须在查询副作用之前执行：打开时重置输入与焦点，关闭清理时递增代次以丢弃过期响应。
  useEffect(() => {
    if (!open) return undefined
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
    setQuery('')
    setResult(EMPTY_QUERY_RESULT)
    setError(null)
    setActiveIndex(0)
    if (indexPhaseRef.current === 'idle' || indexPhaseRef.current === 'error') {
      void buildFileIndex()
    }
    const focusFrame = window.requestAnimationFrame(() => {
      inputRef.current?.focus()
    })
    const handleDocumentKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onCloseRef.current()
        return
      }
      if (event.key === 'Tab') trapDialogTabKey(event, dialogRef.current)
    }
    document.addEventListener('keydown', handleDocumentKeyDown)
    return () => {
      window.cancelAnimationFrame(focusFrame)
      document.removeEventListener('keydown', handleDocumentKeyDown)
      generationRef.current += 1
      previousFocusRef.current?.focus()
      previousFocusRef.current = null
    }
  }, [buildFileIndex, dialogRef, inputRef, open])

  useEffect(() => {
    if (!open) return undefined
    const token = generationRef.current + 1
    generationRef.current = token
    setLoading(true)
    setError(null)
    const delay = query.trim() === '' ? 0 : QUERY_DEBOUNCE_MS
    const timerId = window.setTimeout(() => {
      void queryFiles(query)
        .then(nextResult => {
          if (generationRef.current !== token) return
          setResult(nextResult)
          setActiveIndex(0)
        })
        .catch((caught: unknown) => {
          if (generationRef.current !== token) return
          setResult(EMPTY_QUERY_RESULT)
          setError(caught instanceof Error ? caught.message : '无法搜索项目文件')
        })
        .finally(() => {
          if (generationRef.current === token) setLoading(false)
        })
    }, delay)
    return () => {
      window.clearTimeout(timerId)
    }
  }, [open, query, queryFiles])

  return { query, setQuery, result, loading, error, activeIndex, setActiveIndex }
}

/** 渲染基于项目文件索引的快速打开模态框，支持方向键导航与焦点恢复。 */
export function QuickOpenDialog({ open, onClose }: QuickOpenDialogProps) {
  const workspace = useProjectWorkspace()
  const dialogRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  const { query, setQuery, result, loading, error, activeIndex, setActiveIndex } =
    useQuickOpenState({
      open,
      indexPhase: workspace.fileIndexStatus.phase,
      buildFileIndex: workspace.buildFileIndex,
      queryFiles: workspace.queryFiles,
      onClose,
      dialogRef,
      inputRef,
    })

  if (!open) return null

  const chooseItem = (index: number) => {
    const matched = result.items[index]
    if (matched === undefined) return
    void workspace.openFile(matched.relativePath)
    onClose()
  }

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActiveIndex(current => Math.min(current + 1, Math.max(0, result.items.length - 1)))
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActiveIndex(current => Math.max(0, current - 1))
    } else if (event.key === 'Enter') {
      event.preventDefault()
      chooseItem(activeIndex)
    }
  }

  const trimmedQuery = query.trim()
  const activeDescendantId =
    result.items[activeIndex] === undefined ? undefined : `quick-open-result-${String(activeIndex)}`
  const statusText = formatQuickOpenStatus({
    phase: workspace.fileIndexStatus.phase,
    fileCount: workspace.fileIndexStatus.fileCount,
    error,
    trimmedQuery,
    resultCount: result.items.length,
  })

  return createPortal(
    <div
      className="quick-open-backdrop"
      onClick={event => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        ref={dialogRef}
        className="quick-open-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="quick-open-title"
        aria-describedby="quick-open-description"
      >
        <header>
          <div>
            <h2 id="quick-open-title">快速打开文件</h2>
            <p id="quick-open-description">按文件名或相对路径查找当前项目中的文件。</p>
          </div>
          <button type="button" aria-label="关闭快速打开" onClick={onClose}>
            <X size={17} aria-hidden="true" />
          </button>
        </header>
        <label className="quick-open-input">
          <Search size={16} aria-hidden="true" />
          <span className="visually-hidden">文件名或相对路径</span>
          <input
            ref={inputRef}
            type="search"
            role="combobox"
            aria-expanded="true"
            aria-controls="quick-open-results"
            aria-activedescendant={activeDescendantId}
            value={query}
            placeholder="输入文件名或路径"
            autoComplete="off"
            spellCheck="false"
            maxLength={256}
            onChange={event => {
              setQuery(event.currentTarget.value)
            }}
            onKeyDown={handleInputKeyDown}
          />
          {loading && <LoaderCircle className="spin" size={14} aria-label="正在搜索" />}
        </label>
        <p className="quick-open-status" aria-live="polite">
          {statusText}
        </p>
        <QuickOpenResultList
          items={result.items}
          activeIndex={activeIndex}
          onHover={setActiveIndex}
          onChoose={chooseItem}
        />
        {!loading && error === null && result.items.length === 0 && (
          <p className="quick-open-empty" role="status">
            {trimmedQuery === ''
              ? '当前项目没有可索引的文件。'
              : `没有找到与“${trimmedQuery}”匹配的文件。`}
          </p>
        )}
        {result.hasMore && (
          <p className="quick-open-notice">结果超过 100 个，请继续输入以缩小范围。</p>
        )}
        {workspace.fileIndexStatus.phase === 'partial' && (
          <p className="quick-open-notice">
            {workspace.fileIndexStatus.message ?? '当前索引只完成了一部分。'}
          </p>
        )}
      </div>
    </div>,
    document.body,
  )
}
