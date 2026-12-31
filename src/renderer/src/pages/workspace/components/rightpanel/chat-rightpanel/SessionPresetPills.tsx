/**
 * 空会话预设胶囊与溢出菜单：在 renderer 中渲染最多四个常驻预设胶囊以及「更多」溢出菜单，
 * 选中状态由会话宿主管理，液态玻璃透镜提供按压蓄力与横向拖拽切换反馈。
 */
import { Check, ChevronDown } from 'lucide-react'
import { useCallback, useId, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import type { AgentPresetRoster } from '../../../../../features/settings/settings-model.ts'

type PresetRosterItem = AgentPresetRoster['presets'][number]
import { AnchoredMenu } from '../../../../../shared/ui/AnchoredMenu.tsx'
import styles from './SessionPresetPicker.module.css'
import { usePresetGlass } from './usePresetGlass.ts'

/** 空会话预设分段胶囊参数。 */
export interface SessionPresetPillsProps {
  readonly roster: AgentPresetRoster
  readonly selected: string | undefined
  readonly disabled: boolean
  readonly saving: boolean
  readonly menuSide?: 'top' | 'bottom'
  readonly onSelect: (id: string) => void
}

const MAX_INLINE_SLOTS = 5

function partitionPresets(presets: readonly PresetRosterItem[]): {
  readonly visible: readonly PresetRosterItem[]
  readonly overflow: readonly PresetRosterItem[]
  readonly hasOverflow: boolean
} {
  const hasOverflow = presets.length > MAX_INLINE_SLOTS
  if (!hasOverflow) {
    return { visible: presets, overflow: [], hasOverflow: false }
  }
  return {
    visible: presets.slice(0, MAX_INLINE_SLOTS - 1),
    overflow: presets.slice(MAX_INLINE_SLOTS - 1),
    hasOverflow: true,
  }
}

function focusAdjacentPreset(event: KeyboardEvent<HTMLButtonElement>): void {
  const key = event.key
  if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'Home' && key !== 'End') return
  const enabledButtons = Array.from(
    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>(
      'button:not(:disabled)',
    ) ?? [],
  )
  const currentIndex = enabledButtons.indexOf(event.currentTarget)
  if (currentIndex < 0) return

  let targetIndex = currentIndex
  if (key === 'Home') {
    targetIndex = 0
  } else if (key === 'End') {
    targetIndex = enabledButtons.length - 1
  } else if (key === 'ArrowLeft') {
    targetIndex = (currentIndex - 1 + enabledButtons.length) % enabledButtons.length
  } else {
    targetIndex = (currentIndex + 1) % enabledButtons.length
  }

  event.preventDefault()
  enabledButtons[targetIndex]?.focus()
}

function PresetOverflowMenu({
  menuId,
  open,
  moreRef,
  menuSide,
  overflow,
  selected,
  onDismiss,
  onSelect,
}: {
  readonly menuId: string
  readonly open: boolean
  readonly moreRef: RefObject<HTMLButtonElement | null>
  readonly menuSide: 'top' | 'bottom'
  readonly overflow: readonly PresetRosterItem[]
  readonly selected: string | undefined
  readonly onDismiss: () => void
  readonly onSelect: (id: string) => void
}) {
  return (
    <AnchoredMenu
      id={menuId}
      open={open}
      anchorRef={moreRef}
      align="end"
      side={menuSide}
      motion="morph"
      className={styles.menu!}
      label="更多预设"
      onDismiss={onDismiss}
    >
      {overflow.map(preset => (
        <button
          key={preset.id}
          type="button"
          role="menuitemradio"
          aria-checked={preset.id === selected}
          disabled={preset.broken !== undefined}
          title={preset.broken ?? preset.description}
          onClick={() => {
            onDismiss()
            moreRef.current?.focus()
            onSelect(preset.id)
          }}
        >
          <span>{preset.name ?? preset.id}</span>
          {preset.id === selected && <Check size={14} aria-hidden="true" />}
        </button>
      ))}
    </AnchoredMenu>
  )
}

/** 渲染空会话预设分段胶囊；超出五项时保留前四项并将余项收纳入「更多预设」菜单。 */
export function SessionPresetPills({
  roster,
  selected,
  disabled,
  saving,
  menuSide = 'bottom',
  onSelect,
}: SessionPresetPillsProps) {
  const [menuOpen, setMenuOpen] = useState(false)
  const moreRef = useRef<HTMLButtonElement>(null)
  const menuId = useId()
  const closeMenu = useCallback(() => {
    setMenuOpen(false)
  }, [])

  const { visible, overflow, hasOverflow } = partitionPresets(roster.presets)
  const overflowSelection = overflow.find(preset => preset.id === selected)
  const interactive = !disabled && !saving

  const handleSelect = useCallback(
    (id: string) => {
      if (!disabled && !saving) onSelect(id)
    },
    [disabled, onSelect, saving],
  )

  const glass = usePresetGlass(selected, roster.presets, {
    interactive,
    onSelect: handleSelect,
  })
  const showMenu = menuOpen && hasOverflow && interactive
  const moreButtonTitle = overflowSelection
    ? `当前预设：${overflowSelection.name ?? overflowSelection.id}`
    : '更多预设'

  return (
    <>
      <div className={styles.track} role="group" aria-label="Agent 预设" aria-busy={saving}>
        <div className={styles.options} ref={glass.root}>
          <div
            className={styles.material}
            data-preset-material=""
            ref={glass.material}
            aria-hidden="true"
          />
          <div className={styles.defs} ref={glass.defs} aria-hidden="true" />
          <div
            className={`tab-glass-lens ${styles.lens}`}
            ref={glass.lens}
            data-preset-lens=""
            aria-hidden="true"
            hidden
          />
          {visible.map(preset => (
            <button
              key={preset.id}
              type="button"
              className={styles.pill}
              data-preset-id={preset.id}
              aria-pressed={preset.id === selected}
              aria-disabled={saving || undefined}
              disabled={disabled || preset.broken !== undefined}
              title={preset.broken ?? preset.description ?? preset.name ?? preset.id}
              onClick={() => {
                handleSelect(preset.id)
              }}
              onKeyDown={focusAdjacentPreset}
            >
              {preset.name ?? preset.id}
            </button>
          ))}
          {hasOverflow && (
            <button
              ref={moreRef}
              type="button"
              className={`${styles.pill} ${styles.more}`}
              aria-label="更多预设"
              aria-haspopup="menu"
              aria-expanded={showMenu}
              aria-controls={showMenu ? menuId : undefined}
              aria-pressed={overflowSelection !== undefined}
              aria-disabled={saving || undefined}
              disabled={disabled}
              title={moreButtonTitle}
              onClick={() => {
                if (!saving) setMenuOpen(value => !value)
              }}
              onKeyDown={focusAdjacentPreset}
            >
              更多 <ChevronDown size={12} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
      <PresetOverflowMenu
        menuId={menuId}
        open={showMenu}
        moreRef={moreRef}
        menuSide={menuSide}
        overflow={overflow}
        selected={selected}
        onDismiss={closeMenu}
        onSelect={handleSelect}
      />
    </>
  )
}
