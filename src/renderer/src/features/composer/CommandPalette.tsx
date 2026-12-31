/**
 * 输入区命令与文件引用候选面板：通过 Portal 锚定在输入卡片上方并夹紧至视口内，
 * 支持分组 listbox、键盘导航、搜索筛选与基于 `usePopupMorph` 的液态展开收起动效。
 * 运行在 renderer；持有锚点 ResizeObserver 与窗口 resize/scroll 监听，关闭或卸载时清理。
 */
import { ChevronLeft, Search, X } from 'lucide-react'
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import { usePopupMorph } from '../../shared/ui/usePopupMorph.ts'
import styles from './CommandPalette.module.css'
import { getCommandPaletteKeyAction } from './command-palette.ts'

/** 面板中的单个候选项定义。 */
export interface CommandPaletteItem {
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly group?: string
  readonly keywords?: readonly string[]
  readonly shortcut?: string
  readonly disabled?: boolean
}

/** 命令与文件引用面板组件属性。 */
export interface CommandPaletteProps {
  /** 是否处于展开态；传入 `false` 时配合 `morphAnchor` 执行收回形变后卸载。 */
  readonly open?: boolean
  /** 触发面板的按钮引用；存在时启用液态展开与回吸动效。 */
  readonly morphAnchor?: HTMLElement | null
  /** 收回形变完全结束并准备卸载后的回调。 */
  readonly onExited?: () => void
  /** Composer 的实际锚点；为空时不渲染尚未定位的面板。 */
  readonly anchor: HTMLElement | null
  /** 已由外层根据输入内容筛选并排序的候选项。 */
  readonly items: readonly CommandPaletteItem[]
  /** 不包含开头斜杠的当前查询，用于展示输入上下文。 */
  readonly query: string
  readonly activeIndex: number
  readonly loading?: boolean
  readonly error?: string | null
  readonly emptyText?: string
  readonly ariaLabel?: string
  readonly mode?: 'command' | 'file-reference'
  readonly title?: string
  readonly focusSearch?: boolean
  readonly onQueryChange?: (query: string) => void
  readonly onBack?: () => void
  readonly onSelect: (item: CommandPaletteItem) => void
  readonly onActiveIndexChange: (index: number) => void
  readonly onDismiss: () => void
}

type PaletteMode = 'command' | 'file-reference'

interface IndexedEntry {
  readonly item: CommandPaletteItem
  readonly index: number
}

interface PaletteGroup {
  readonly name: string
  readonly entries: readonly IndexedEntry[]
}

interface PaletteRect {
  readonly left: number
  readonly bottom: number
  readonly width: number
  readonly maxHeight: number
}

const VIEWPORT_PADDING_PX = 12
const ANCHOR_OFFSET_PX = 8
const MAX_PALETTE_WIDTH_PX = 420
const MIN_PALETTE_WIDTH_PX = 320
const MAX_PALETTE_HEIGHT_PX = 360

/** 斜杠命令候选 listbox 的固定 DOM ID，供输入框 `aria-controls` 关联。 */
export const COMMAND_PALETTE_LISTBOX_ID = 'composer-command-listbox'

/** 文件与会话引用候选 listbox 的固定 DOM ID，供输入框 `aria-controls` 关联。 */
export const FILE_REFERENCE_LISTBOX_ID = 'composer-file-reference-listbox'

/** 生成候选行元素的稳定 DOM ID，供 `aria-activedescendant` 指向当前激活项。 */
export function commandPaletteOptionId(
  item: CommandPaletteItem,
  mode: PaletteMode = 'command',
): string {
  const prefix = mode === 'command' ? '命令' : '文件引用'
  return `${prefix}候选-${item.id}`
}

function buildItemGroups(items: readonly CommandPaletteItem[]): PaletteGroup[] {
  const buckets = new Map<string, IndexedEntry[]>()
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!
    const groupName = item.group?.trim() || '可用命令'
    const list = buckets.get(groupName) ?? []
    list.push({ item, index })
    buckets.set(groupName, list)
  }
  return [...buckets.entries()].map(([name, entries]) => ({ name, entries }))
}

function measurePaletteRect(anchor: HTMLElement): PaletteRect {
  const rect = anchor.getBoundingClientRect()
  const maxAvailableWidth = Math.max(0, window.innerWidth - VIEWPORT_PADDING_PX * 2)
  const clampedWidth = Math.max(MIN_PALETTE_WIDTH_PX, Math.min(MAX_PALETTE_WIDTH_PX, rect.width))
  const width = Math.min(maxAvailableWidth, clampedWidth)
  const maxLeft = Math.max(VIEWPORT_PADDING_PX, window.innerWidth - VIEWPORT_PADDING_PX - width)
  const left = Math.min(Math.max(VIEWPORT_PADDING_PX, rect.left), maxLeft)

  return {
    left,
    bottom: Math.max(VIEWPORT_PADDING_PX, window.innerHeight - rect.top + ANCHOR_OFFSET_PX),
    width,
    maxHeight: Math.max(
      0,
      Math.min(MAX_PALETTE_HEIGHT_PX, rect.top - ANCHOR_OFFSET_PX - VIEWPORT_PADDING_PX),
    ),
  }
}

function isSameRect(left: PaletteRect | null, right: PaletteRect): boolean {
  if (left === null) return false
  return (
    left.left === right.left &&
    left.bottom === right.bottom &&
    left.width === right.width &&
    left.maxHeight === right.maxHeight
  )
}

function resolveSearchPlaceholder(title: string): string {
  if (title === 'Skill') return '搜索 Skill 名称或用途'
  if (title === '命令') return '搜索命令'
  return '搜索命令或 Skill'
}

function resolveMotionState(morphEnabled: boolean, open: boolean): 'open' | 'closing' | undefined {
  if (!morphEnabled) return undefined
  return open ? 'open' : 'closing'
}

function resolveSectionRole(open: boolean, isFileReference: boolean): 'dialog' | undefined {
  if (!open || isFileReference) return undefined
  return 'dialog'
}

function resolveSectionLabel(open: boolean, isFileReference: boolean): string | undefined {
  if (!open) return undefined
  return isFileReference ? '文件引用面板' : '命令与 Skill'
}

function useAnchoredPaletteRect(
  anchor: HTMLElement | null,
  open: boolean,
  present: boolean,
): { readonly rect: PaletteRect | null; readonly readyForOpen: boolean } {
  const [rect, setRect] = useState<PaletteRect | null>(null)
  const [readyForOpen, setReadyForOpen] = useState(false)

  useLayoutEffect(() => {
    if (!present || anchor === null) {
      setRect(null)
      setReadyForOpen(false)
      return
    }
    if (!open) {
      setReadyForOpen(false)
      return
    }

    const syncRect = () => {
      const next = measurePaletteRect(anchor)
      setRect(previous => (isSameRect(previous, next) ? previous : next))
      setReadyForOpen(true)
    }

    syncRect()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(syncRect) : null
    observer?.observe(anchor)
    window.addEventListener('resize', syncRect)
    window.addEventListener('scroll', syncRect, true)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', syncRect)
      window.removeEventListener('scroll', syncRect, true)
    }
  }, [anchor, open, present])

  return { rect, readyForOpen }
}

interface PaletteBodyProps {
  readonly listRef: RefObject<HTMLDivElement | null>
  readonly mode: PaletteMode
  readonly items: readonly CommandPaletteItem[]
  readonly activeIndex: number
  readonly activeDescendant: string | undefined
  readonly loading: boolean
  readonly error: string | null
  readonly emptyText: string
  readonly ariaLabel: string
  readonly onActiveIndexChange: (index: number) => void
  readonly onSelectIndex: (index: number) => void
}

function PaletteBody({
  listRef,
  mode,
  items,
  activeIndex,
  activeDescendant,
  loading,
  error,
  emptyText,
  ariaLabel,
  onActiveIndexChange,
  onSelectIndex,
}: PaletteBodyProps) {
  const isFileReference = mode === 'file-reference'
  if (error !== null) {
    const prefix = isFileReference ? '文件候选暂时不可用：' : '命令列表暂时不可用：'
    return (
      <p className={styles.state} role="alert">
        {prefix}
        {error}
      </p>
    )
  }
  if (loading) {
    return (
      <p className={styles.state} role="status" aria-live="polite">
        {isFileReference ? '正在查找项目文件…' : '正在加载命令…'}
      </p>
    )
  }
  if (items.length === 0) {
    return <p className={styles.state}>{emptyText}</p>
  }

  const groups = buildItemGroups(items)
  const listboxId = isFileReference ? FILE_REFERENCE_LISTBOX_ID : COMMAND_PALETTE_LISTBOX_ID

  return (
    <div
      ref={listRef}
      className={styles.list}
      role="listbox"
      id={listboxId}
      aria-label={ariaLabel}
      aria-activedescendant={activeDescendant}
    >
      {groups.map(group => (
        <section className={styles.group} role="group" aria-label={group.name} key={group.name}>
          {groups.length > 1 && <h2>{group.name}</h2>}
          {group.entries.map(({ item, index }) => {
            const isCommandItem = item.id.startsWith('command:')
            return (
              <button
                className={styles.option}
                data-kind={isCommandItem ? 'command' : undefined}
                type="button"
                role="option"
                id={commandPaletteOptionId(item, mode)}
                key={item.id}
                aria-selected={index === activeIndex}
                aria-disabled={item.disabled === true}
                disabled={item.disabled}
                onMouseDown={event => {
                  event.preventDefault()
                }}
                onPointerMove={() => {
                  if (!item.disabled) onActiveIndexChange(index)
                }}
                onClick={() => {
                  onSelectIndex(index)
                }}
              >
                {!isCommandItem && <span className={styles.track} aria-hidden="true" />}
                <span className={styles.optionCopy}>
                  <strong>{item.label}</strong>
                  {item.description !== undefined && <small>{item.description}</small>}
                </span>
                {item.shortcut !== undefined && <kbd>{item.shortcut}</kbd>}
              </button>
            )
          })}
        </section>
      ))}
    </div>
  )
}

function PaletteHeader({
  isFileReference,
  query,
  title,
  onBack,
  onDismiss,
  searchRef,
}: {
  readonly isFileReference: boolean
  readonly query: string
  readonly title: string
  readonly onBack: (() => void) | undefined
  readonly onDismiss: () => void
  readonly searchRef: RefObject<HTMLInputElement | null>
}) {
  return (
    <header className={styles.header}>
      {onBack !== undefined && (
        <button
          type="button"
          className={styles.iconButton}
          aria-label="返回分类"
          onClick={() => {
            onBack()
            searchRef.current?.focus()
          }}
        >
          <ChevronLeft size={16} />
        </button>
      )}
      <strong className={styles.query}>
        {isFileReference ? `@${query || '查找文件'}` : title}
      </strong>
      <button
        type="button"
        className={styles.iconButton}
        aria-label="关闭候选面板"
        onClick={onDismiss}
      >
        <X size={15} />
      </button>
    </header>
  )
}

function PaletteSearchInput({
  searchRef,
  query,
  title,
  canNavigateList,
  activeDescendant,
  loading,
  error,
  onQueryChange,
}: {
  readonly searchRef: RefObject<HTMLInputElement | null>
  readonly query: string
  readonly title: string
  readonly canNavigateList: boolean
  readonly activeDescendant: string | undefined
  readonly loading: boolean
  readonly error: string | null
  readonly onQueryChange: (query: string) => void
}) {
  return (
    <label className={styles.search}>
      <Search size={15} aria-hidden="true" />
      <input
        ref={searchRef}
        type="text"
        role="combobox"
        aria-label="搜索命令与 Skill"
        aria-autocomplete="list"
        aria-expanded={canNavigateList}
        aria-controls={canNavigateList ? COMMAND_PALETTE_LISTBOX_ID : undefined}
        aria-activedescendant={!loading && error === null ? activeDescendant : undefined}
        placeholder={resolveSearchPlaceholder(title)}
        value={query}
        onChange={event => {
          onQueryChange(event.currentTarget.value)
        }}
      />
    </label>
  )
}

function useActiveOptionScrollSync(
  listRef: RefObject<HTMLDivElement | null>,
  activeDescendant: string | undefined,
  rect: PaletteRect | null,
): void {
  useLayoutEffect(() => {
    const list = listRef.current
    const option = activeDescendant === undefined ? null : document.getElementById(activeDescendant)
    if (list === null || option === null) return
    const bounds = list.getBoundingClientRect()
    const row = option.getBoundingClientRect()
    if (row.top < bounds.top) list.scrollTop -= bounds.top - row.top
    else if (row.bottom > bounds.bottom) list.scrollTop += row.bottom - bounds.bottom
  }, [activeDescendant, listRef, rect])
}

/** 渲染锚定于输入卡片上方的命令、Skill 与文件引用候选浮层。 */
export function CommandPalette({
  open = true,
  morphAnchor,
  onExited,
  anchor,
  items,
  query,
  activeIndex,
  loading = false,
  error = null,
  emptyText = '没有匹配的命令',
  ariaLabel = '命令候选',
  mode = 'command',
  title = '命令与 Skill',
  focusSearch = false,
  onQueryChange,
  onBack,
  onSelect,
  onActiveIndexChange,
  onDismiss,
}: CommandPaletteProps) {
  const morphEnabled = morphAnchor !== undefined && morphAnchor !== null
  const [morphPresent, setMorphPresent] = useState(open)
  const present = morphEnabled ? open || morphPresent : open
  const paletteRef = useRef<HTMLElement>(null)
  const surfaceRef = useRef<SVGSVGElement>(null)
  const pathRef = useRef<SVGPathElement>(null)
  const morphAnchorRef = useRef<HTMLElement | null>(null)
  morphAnchorRef.current = morphAnchor ?? null
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const { rect, readyForOpen } = useAnchoredPaletteRect(anchor, open, present)
  const activeItem = items[activeIndex]
  const activeDescendant =
    activeItem === undefined ? undefined : commandPaletteOptionId(activeItem, mode)
  const isFileReference = mode === 'file-reference'
  const canNavigateList = !loading && error === null && items.length > 0

  const handleMorphDismissDone = useCallback(() => {
    setMorphPresent(false)
    onExited?.()
  }, [onExited])

  useLayoutEffect(() => {
    if (!morphEnabled) {
      setMorphPresent(false)
      return
    }
    if (open) setMorphPresent(true)
  }, [morphEnabled, open])

  usePopupMorph({
    enabled: morphEnabled,
    open,
    ready: open && present && rect !== null && readyForOpen,
    anchorRef: morphAnchorRef,
    menuRef: paletteRef,
    surfaceRef,
    pathRef,
    onDismissComplete: handleMorphDismissDone,
  })

  useLayoutEffect(() => {
    if (open && focusSearch && rect !== null) searchRef.current?.focus()
  }, [focusSearch, open, rect])

  useActiveOptionScrollSync(listRef, activeDescendant, rect)

  const selectByIndex = (index: number) => {
    const target = items[index]
    if (target === undefined || target.disabled) return
    onSelect(target)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing) return
    if (event.target === searchRef.current && ['Home', 'End', 'Tab'].includes(event.key)) return
    if (
      event.target instanceof HTMLButtonElement &&
      event.target.getAttribute('role') !== 'option' &&
      event.key !== 'Escape'
    ) {
      return
    }
    const action = getCommandPaletteKeyAction(event.key, items, activeIndex)
    if (action === null) return
    event.preventDefault()
    if (action.kind === 'active') onActiveIndexChange(action.index)
    else if (action.kind === 'select') selectByIndex(action.index)
    else onDismiss()
  }

  if (!present || anchor === null || typeof document === 'undefined') return null

  const inlineStyle =
    rect === null
      ? { visibility: 'hidden' as const }
      : { left: rect.left, bottom: rect.bottom, width: rect.width, maxHeight: rect.maxHeight }

  return createPortal(
    <>
      {morphEnabled && (
        <svg ref={surfaceRef} className="anchored-menu-morph-svg" aria-hidden="true">
          <path ref={pathRef} />
        </svg>
      )}
      <section
        ref={paletteRef}
        className={styles.palette}
        data-composer-palette="true"
        data-menu-motion={resolveMotionState(morphEnabled, open)}
        data-menu-motion-mode={morphEnabled ? 'morph' : undefined}
        inert={open ? undefined : true}
        role={resolveSectionRole(open, isFileReference)}
        aria-label={resolveSectionLabel(open, isFileReference)}
        onKeyDown={handleKeyDown}
        style={inlineStyle}
      >
        <PaletteHeader
          isFileReference={isFileReference}
          query={query}
          title={title}
          onBack={onBack}
          onDismiss={onDismiss}
          searchRef={searchRef}
        />
        {onQueryChange !== undefined && (
          <PaletteSearchInput
            searchRef={searchRef}
            query={query}
            title={title}
            canNavigateList={canNavigateList}
            activeDescendant={activeDescendant}
            loading={loading}
            error={error}
            onQueryChange={onQueryChange}
          />
        )}
        <PaletteBody
          listRef={listRef}
          mode={mode}
          items={items}
          activeIndex={activeIndex}
          activeDescendant={activeDescendant}
          loading={loading}
          error={error}
          emptyText={emptyText}
          ariaLabel={ariaLabel}
          onActiveIndexChange={onActiveIndexChange}
          onSelectIndex={selectByIndex}
        />
      </section>
    </>,
    document.body,
  )
}
