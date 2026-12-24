/**
 * 通用设置「外观配色」三格可视化选择卡（浅色 / 深色 / 跟随系统）：运行在 renderer。
 * 跟随系统采用双层对角 `clip-path` 叠加完整明暗微缩图，保证斜切边缘与文字线条像素对齐。
 */
import { Monitor, Moon, Sun } from 'lucide-react'
import { useRef, type KeyboardEvent } from 'react'
import type { DesktopColorScheme } from '../../../../shared/appearance.ts'

const COLOR_SCHEMES: readonly {
  readonly id: DesktopColorScheme
  readonly label: string
  readonly icon: typeof Sun
}[] = [
  { id: 'light', label: '浅色', icon: Sun },
  { id: 'dark', label: '深色', icon: Moon },
  { id: 'system', label: '跟随系统', icon: Monitor },
]

function SchemeMiniature({ scheme }: { readonly scheme: 'light' | 'dark' }) {
  return (
    <span className="gp-scheme-preview__layer" data-scheme={scheme}>
      <span className="gp-scheme-preview__sidebar" />
      <span className="gp-scheme-preview__canvas">
        <span className="gp-scheme-preview__bar" />
        <span className="gp-scheme-preview__line" />
        <span className="gp-scheme-preview__line gp-scheme-preview__line--short" />
      </span>
    </span>
  )
}

/** 渲染外观配色单选卡组（浅色、深色、跟随系统），支持方向键循环切换与漫游焦点。 */
export function ColorSchemeSelector({
  current,
  onSelect,
}: {
  readonly current: DesktopColorScheme | undefined
  onSelect(scheme: DesktopColorScheme): void
}) {
  const buttonRefs = useRef<(HTMLButtonElement | null)[]>([])
  const activeIndex = COLOR_SCHEMES.findIndex(item => item.id === current)
  const tabbableIndex = activeIndex >= 0 ? activeIndex : 0

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex = -1
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIndex = (index + 1) % COLOR_SCHEMES.length
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIndex = (index - 1 + COLOR_SCHEMES.length) % COLOR_SCHEMES.length
    } else if (event.key === 'Home') {
      nextIndex = 0
    } else if (event.key === 'End') {
      nextIndex = COLOR_SCHEMES.length - 1
    }
    if (nextIndex < 0) return
    event.preventDefault()
    const nextScheme = COLOR_SCHEMES[nextIndex]
    if (nextScheme === undefined) return
    onSelect(nextScheme.id)
    buttonRefs.current[nextIndex]?.focus()
  }

  return (
    <div
      className="color-scheme-options gp-color-scheme-options"
      role="radiogroup"
      aria-label="外观配色"
    >
      {COLOR_SCHEMES.map(({ id, label, icon: Icon }, index) => {
        const selected = current === id
        const cardClassName = selected ? 'gp-scheme-card is-selected' : 'gp-scheme-card'
        return (
          <button
            key={id}
            ref={node => {
              buttonRefs.current[index] = node
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            tabIndex={index === tabbableIndex ? 0 : -1}
            className={cardClassName}
            onClick={() => {
              onSelect(id)
            }}
            onKeyDown={event => {
              handleKeyDown(event, index)
            }}
          >
            <span className="gp-scheme-preview" data-scheme={id} aria-hidden="true">
              {id === 'system' ? (
                <>
                  <SchemeMiniature scheme="light" />
                  <span className="gp-scheme-preview__split-dark">
                    <SchemeMiniature scheme="dark" />
                  </span>
                </>
              ) : (
                <SchemeMiniature scheme={id} />
              )}
            </span>
            <span className="gp-scheme-card__label">
              <Icon size={14} aria-hidden="true" />
              <span>{label}</span>
            </span>
          </button>
        )
      })}
    </div>
  )
}
