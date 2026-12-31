/**
 * 双模式代码符号与定义选择弹窗：运行在 renderer。
 * - `outline` 模式（Ctrl/Cmd + Shift + O）：实时模糊检索并跳转到当前文件内符号大纲；
 * - `definitions` 模式：当跨文件/本地定义检索命中多处候选时弹出列表供用户精确选择。
 */
import { Code2, CornerDownRight, Hash, Search, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type {
  ContentSearchMatch,
  OutlineItem,
  OutlineItemKind,
} from '../project-workspace/project-types.ts'

/** 符号快跳弹窗运行模式。 */
export type FileSymbolDialogMode = 'outline' | 'definitions'

interface FileSymbolDialogProps {
  readonly mode: FileSymbolDialogMode | null
  readonly symbolName?: string | undefined
  readonly activeFilePath: string | null
  readonly outlineItems: readonly OutlineItem[]
  readonly definitions: readonly ContentSearchMatch[]
  readonly onSelectOutline: (line: number) => void
  readonly onSelectDefinition: (match: ContentSearchMatch) => void
  readonly onClose: () => void
}

const OUTLINE_KIND_LABELS: Readonly<Record<OutlineItemKind, string>> = Object.freeze({
  class: '类',
  interface: '接口',
  function: '函数',
  method: '方法',
  type: '类型',
  heading: '标题',
})

function emptySymbolMessage(options: {
  readonly isOutline: boolean
  readonly outlineTotal: number
  readonly query: string
}): string {
  if (!options.isOutline) return '没有符合筛选条件的定义候选。'
  if (options.outlineTotal === 0) return '当前文件暂未解析到可跳转符号。'
  return `没有找到与“${options.query.trim()}”匹配的符号。`
}

function FileSymbolResultsList({
  isOutline,
  outlineItems,
  definitions,
  activeIndex,
  onHover,
  onChoose,
}: {
  readonly isOutline: boolean
  readonly outlineItems: readonly OutlineItem[]
  readonly definitions: readonly ContentSearchMatch[]
  readonly activeIndex: number
  readonly onHover: (index: number) => void
  readonly onChoose: (index: number) => void
}) {
  return (
    <ul
      id="file-symbol-results"
      className="quick-open-results file-symbol-results"
      role="listbox"
      aria-label={isOutline ? '文件符号列表' : '定义候选列表'}
    >
      {isOutline
        ? outlineItems.map((item, index) => (
            <li key={item.id}>
              <button
                id={`file-symbol-item-${String(index)}`}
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
                {item.kind === 'heading' ? (
                  <Hash size={14} aria-hidden="true" />
                ) : (
                  <Code2 size={14} aria-hidden="true" />
                )}
                <span>
                  <strong>{item.label}</strong>
                  <small>
                    {OUTLINE_KIND_LABELS[item.kind]} · 第 {item.line} 行
                  </small>
                </span>
              </button>
            </li>
          ))
        : definitions.map((match, index) => (
            <li key={`${match.relativePath}:${String(match.line)}:${String(match.column)}`}>
              <button
                id={`file-symbol-item-${String(index)}`}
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
                <CornerDownRight size={14} aria-hidden="true" />
                <span className="file-symbol-results__def">
                  <strong>
                    {match.relativePath}:{match.line}
                  </strong>
                  <small>{match.preview || '空行'}</small>
                </span>
              </button>
            </li>
          ))}
    </ul>
  )
}

function SymbolFilterInput({
  inputRef,
  isOutline,
  query,
  activeIndex,
  itemCount,
  onQueryChange,
  onMoveIndex,
  onConfirm,
}: {
  readonly inputRef: React.RefObject<HTMLInputElement | null>
  readonly isOutline: boolean
  readonly query: string
  readonly activeIndex: number
  readonly itemCount: number
  readonly onQueryChange: (value: string) => void
  readonly onMoveIndex: (delta: -1 | 1) => void
  readonly onConfirm: () => void
}) {
  return (
    <label className="quick-open-input">
      <Search size={16} aria-hidden="true" />
      <span className="visually-hidden">筛选符号</span>
      <input
        ref={inputRef}
        type="search"
        role="combobox"
        aria-expanded="true"
        aria-controls="file-symbol-results"
        aria-activedescendant={
          itemCount > 0 ? `file-symbol-item-${String(activeIndex)}` : undefined
        }
        value={query}
        placeholder={isOutline ? '输入符号名称筛选' : '按文件路径或代码片段筛选'}
        autoComplete="off"
        spellCheck="false"
        onChange={event => {
          onQueryChange(event.currentTarget.value)
        }}
        onKeyDown={event => {
          if (event.key === 'ArrowDown') {
            event.preventDefault()
            onMoveIndex(1)
          } else if (event.key === 'ArrowUp') {
            event.preventDefault()
            onMoveIndex(-1)
          } else if (event.key === 'Enter') {
            event.preventDefault()
            onConfirm()
          }
        }}
      />
    </label>
  )
}

/** 渲染当前文件符号快跳面板或跨文件定义候选列表。 */
export function FileSymbolDialog({
  mode,
  symbolName,
  activeFilePath,
  outlineItems,
  definitions,
  onSelectOutline,
  onSelectDefinition,
  onClose,
}: FileSymbolDialogProps) {
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)

  const filteredOutline = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    if (keyword === '') return outlineItems
    return outlineItems.filter(
      item =>
        item.label.toLowerCase().includes(keyword) ||
        OUTLINE_KIND_LABELS[item.kind].includes(keyword),
    )
  }, [outlineItems, query])

  const filteredDefinitions = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    if (keyword === '') return definitions
    return definitions.filter(
      item =>
        item.relativePath.toLowerCase().includes(keyword) ||
        item.preview.toLowerCase().includes(keyword),
    )
  }, [definitions, query])

  const itemCount = mode === 'outline' ? filteredOutline.length : filteredDefinitions.length

  useEffect(() => {
    if (mode === null) return
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
    setQuery('')
    setActiveIndex(0)
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus()
    })
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      onClose()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      window.cancelAnimationFrame(frame)
      document.removeEventListener('keydown', onKeyDown)
      previousFocusRef.current?.focus()
      previousFocusRef.current = null
    }
  }, [mode, onClose])

  useEffect(() => {
    setActiveIndex(0)
  }, [query, mode])

  useEffect(() => {
    const target = document.getElementById(`file-symbol-item-${String(activeIndex)}`)
    if (typeof target?.scrollIntoView === 'function') target.scrollIntoView({ block: 'nearest' })
  }, [activeIndex])

  if (mode === null) return null

  const choose = (index: number) => {
    if (mode === 'outline') {
      const item = filteredOutline[index]
      if (item === undefined) return
      onSelectOutline(item.line)
      onClose()
      return
    }
    const match = filteredDefinitions[index]
    if (match === undefined) return
    onSelectDefinition(match)
    onClose()
  }

  const isOutline = mode === 'outline'
  const title = isOutline ? '跳转到当前文件符号' : `选择「${symbolName ?? '符号'}」的定义位置`
  const description = isOutline
    ? (activeFilePath ?? '筛选当前打开文件中的类、函数、接口与标题。')
    : `共找到 ${String(definitions.length)} 处可能定义，按上下键并回车跳转。`

  return createPortal(
    <div
      className="quick-open-backdrop"
      onClick={event => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        className="quick-open-dialog file-symbol-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="file-symbol-dialog-title"
        aria-describedby="file-symbol-dialog-description"
      >
        <header>
          <div>
            <h2 id="file-symbol-dialog-title">{title}</h2>
            <p id="file-symbol-dialog-description">{description}</p>
          </div>
          <button type="button" aria-label="关闭符号跳转" onClick={onClose}>
            <X size={17} aria-hidden="true" />
          </button>
        </header>
        <SymbolFilterInput
          inputRef={inputRef}
          isOutline={isOutline}
          query={query}
          activeIndex={activeIndex}
          itemCount={itemCount}
          onQueryChange={setQuery}
          onMoveIndex={delta => {
            setActiveIndex(index =>
              Math.min(Math.max(0, index + delta), Math.max(0, itemCount - 1)),
            )
          }}
          onConfirm={() => {
            choose(activeIndex)
          }}
        />
        <p className="quick-open-status" aria-live="polite">
          {isOutline
            ? `${String(filteredOutline.length)} 个符号`
            : `${String(filteredDefinitions.length)} 处定义候选`}
        </p>
        <FileSymbolResultsList
          isOutline={isOutline}
          outlineItems={filteredOutline}
          definitions={filteredDefinitions}
          activeIndex={activeIndex}
          onHover={setActiveIndex}
          onChoose={choose}
        />
        {itemCount === 0 && (
          <p className="quick-open-empty" role="status">
            {emptySymbolMessage({
              isOutline,
              outlineTotal: outlineItems.length,
              query,
            })}
          </p>
        )}
      </div>
    </div>,
    document.body,
  )
}
