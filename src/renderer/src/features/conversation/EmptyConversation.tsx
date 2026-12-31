/**
 * 空会话引导舞台：透出底层画布背景，居中展示标题、说明与可选的预设选择器。
 * 运行在 renderer；纯展示组件，不持有任何订阅或可变资源。
 */
import type { ReactNode } from 'react'
import styles from './EmptyConversation.module.css'

/** 空会话引导组件属性。 */
interface EmptyConversationProps {
  readonly title: string
  readonly description: string
  readonly preset?: ReactNode
}

/** 渲染精简的空会话舞台（标题、说明与预设槽），不叠加装饰画布或建议卡片。 */
export function EmptyConversation({ title, description, preset }: EmptyConversationProps) {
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
