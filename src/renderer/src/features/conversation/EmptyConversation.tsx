/** renderer 空会话引导：直接透出底层画布背景，前景居中呈现标题说明与可选预设滑块，不持有会话资源。 */
import type { ReactNode } from 'react'
import styles from './EmptyConversation.module.css'

/** 展示空会话引导区（标题说明与预设滑块），不再叠加像素装饰画布。 */
export function EmptyConversation({
  title,
  description,
  preset,
}: {
  readonly title: string
  readonly description: string
  readonly preset?: ReactNode
}) {
  return (
    <section className={`workspace-view ${styles.stage}`} aria-label="空会话">
      <div className={styles.content}>
        <h2>{title}</h2>
        <p>{description}</p>
        {preset}
      </div>
    </section>
  )
}
