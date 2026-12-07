/**
 * 右侧浮岛轻折叠分区原语：统一呈现无卡片边框的细分隔线区块、悬停折叠箭头与收起单行摘要。
 * 运行在 renderer；纯展示与折叠态容器，无外部副作用。
 */
import { ChevronRight } from 'lucide-react'
import { useId, useState, type ReactNode } from 'react'
import styles from './RailSection.module.css'

/** 右侧轻折叠分区属性。 */
export interface RailSectionProps {
  readonly id?: string | undefined
  readonly title: string
  readonly summary?: string | undefined
  readonly trailing?: ReactNode | undefined
  readonly defaultOpen?: boolean | undefined
  readonly className?: string | undefined
  readonly children: ReactNode
}

/** 渲染右侧浮岛内的轻量化可折叠分区，收起时自动在标题右端展示摘要文字。 */
export function RailSection({
  id,
  title,
  summary,
  trailing,
  defaultOpen = true,
  className,
  children,
}: RailSectionProps) {
  const [open, setOpen] = useState(defaultOpen)
  const bodyId = useId()

  return (
    <section
      className={className ? `${styles.section} ${className}` : styles.section}
      data-rail-section={id}
      data-rail-open={open ? 'true' : 'false'}
    >
      <div className={styles.header}>
        <button
          type="button"
          className={styles.toggle}
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={() => {
            setOpen(previous => !previous)
          }}
        >
          <span className={styles.title}>{title}</span>
          <ChevronRight size={13} className={styles.chevron} aria-hidden="true" />
          {!open && summary !== undefined && summary !== '' && (
            <span className={styles.summary} title={summary}>
              {summary}
            </span>
          )}
        </button>
        {trailing !== undefined && <div className={styles.trailing}>{trailing}</div>}
      </div>
      {open && (
        <div id={bodyId} className={styles.body}>
          {children}
        </div>
      )}
    </section>
  )
}
