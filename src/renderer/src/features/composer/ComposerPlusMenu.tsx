/**
 * 输入区统一 `+` 快捷添加菜单：将图片/文件附件、项目文件引用、命令与 Skill 收口为单一入口，
 * 供原生 `Composer` 与 `AcpComposer` 共用，复用 `AnchoredMenu` 定位、键盘导航与液态展开动效。
 * 运行在 renderer；仅维护弹出菜单的受控交互，不持有持久资源。
 */
import { LoaderCircle, Plus } from 'lucide-react'
import { Fragment, useCallback, type ReactNode, type RefObject } from 'react'
import { AnchoredMenu } from '../../shared/ui/AnchoredMenu.tsx'
import { ElasticPress } from '../../shared/ui/ElasticPress.tsx'
import styles from './ComposerPlusMenu.module.css'

/** `+` 菜单中的单个操作项描述。 */
export interface ComposerPlusMenuItem {
  readonly id: string
  readonly label: string
  readonly icon: ReactNode
  readonly shortcut?: string
  readonly title?: string
  readonly disabled?: boolean
  readonly dividerBefore?: boolean
  readonly onSelect: () => void
}

/** 输入区左下角统一 `+` 触发器及其悬浮菜单属性。 */
export interface ComposerPlusMenuProps {
  readonly open: boolean
  readonly disabled: boolean
  readonly busy?: boolean
  readonly buttonRef: RefObject<HTMLButtonElement | null>
  readonly ariaLabel?: string
  readonly title?: string
  readonly menuLabel?: string
  readonly heading?: string
  readonly items: readonly ComposerPlusMenuItem[]
  readonly onOpenChange: (open: boolean) => void
}

/** 渲染输入区左下角的 `+` 按钮及其向上展开的快捷添加菜单。 */
export function ComposerPlusMenu({
  open,
  disabled,
  busy = false,
  buttonRef,
  ariaLabel = '添加内容或命令',
  title = '添加附件、引用、命令或 Skill',
  menuLabel = '添加内容',
  heading = '添加内容',
  items,
  onOpenChange,
}: ComposerPlusMenuProps) {
  const dismiss = useCallback(() => {
    onOpenChange(false)
  }, [onOpenChange])

  return (
    <>
      <ElasticPress>
        <button
          ref={buttonRef}
          className="composer-plus-button"
          type="button"
          disabled={disabled}
          aria-label={ariaLabel}
          title={title}
          aria-haspopup="menu"
          aria-expanded={open && !disabled}
          aria-busy={busy || undefined}
          onClick={() => {
            onOpenChange(!open)
          }}
        >
          {busy ? (
            <LoaderCircle className="spin" size={16} aria-hidden="true" />
          ) : (
            <Plus size={16} aria-hidden="true" />
          )}
        </button>
      </ElasticPress>
      <AnchoredMenu
        open={open && !disabled}
        anchorRef={buttonRef}
        align="start"
        side="top"
        motion="morph"
        className={styles.menu ?? ''}
        label={menuLabel}
        onDismiss={dismiss}
      >
        {heading !== '' && <div className={styles.heading}>{heading}</div>}
        {items.map(item => (
          <Fragment key={item.id}>
            {item.dividerBefore === true && <hr className={styles.divider} />}
            <button
              type="button"
              role="menuitem"
              className={styles.item}
              data-plus-item={item.id}
              disabled={item.disabled}
              title={item.title ?? item.label}
              onClick={() => {
                onOpenChange(false)
                item.onSelect()
              }}
            >
              <span className={styles.icon} aria-hidden="true">
                {item.icon}
              </span>
              <span className={styles.label}>{item.label}</span>
              {item.shortcut !== undefined && <kbd className={styles.hint}>{item.shortcut}</kbd>}
            </button>
          </Fragment>
        ))}
      </AnchoredMenu>
    </>
  )
}
