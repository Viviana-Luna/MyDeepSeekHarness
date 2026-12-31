/**
 * 对话消息围栏代码块容器：提供语言标签、自动换行切换与剪贴板复制反馈。
 * 运行在 renderer；持有复制状态复位的短时定时器，在状态变化或组件卸载时清理。
 */
import { Check, Copy, WrapText } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { writeClipboard } from './clipboard.ts'
import styles from './MessageCodeBlock.module.css'

type CopyFeedbackState = 'idle' | 'copied' | 'failed'

const COPY_FEEDBACK_RESET_MS = 1_800

function readCodeText(preElement: HTMLPreElement | null): string | null {
  const raw = preElement?.textContent
  if (raw === undefined || raw === null) return null
  // Markdown 渲染器会在围栏代码末尾附带单个换行符，复制时仅剥离这一行尾。
  return raw.replace(/\n$/u, '')
}

function copyStatusAnnouncement(state: CopyFeedbackState): string {
  if (state === 'copied') return '已复制代码'
  if (state === 'failed') return '复制失败，请重试'
  return ''
}

/** 渲染带工具栏的围栏代码块，支持显示层自动换行切换与原文一键复制。 */
export function MessageCodeBlock({
  language,
  children,
}: {
  language: string | undefined
  children: ReactNode
}) {
  const preRef = useRef<HTMLPreElement>(null)
  const [isWrapped, setIsWrapped] = useState(false)
  const [copyFeedback, setCopyFeedback] = useState<CopyFeedbackState>('idle')

  useEffect(() => {
    if (copyFeedback === 'idle') return
    const timerId = window.setTimeout(() => {
      setCopyFeedback('idle')
    }, COPY_FEEDBACK_RESET_MS)
    return () => {
      window.clearTimeout(timerId)
    }
  }, [copyFeedback])

  const handleCopy = async () => {
    const codeText = readCodeText(preRef.current)
    if (codeText === null) return
    const succeeded = await writeClipboard(codeText)
    if (preRef.current !== null) {
      setCopyFeedback(succeeded ? 'copied' : 'failed')
    }
  }

  return (
    <div className={styles.block} data-code-block="true" data-wrap={isWrapped}>
      <div className={styles.toolbar}>
        <span className={styles.language}>{language || '代码块'}</span>
        <button
          type="button"
          aria-label="自动换行"
          title="自动换行"
          aria-pressed={isWrapped}
          onClick={() => {
            setIsWrapped(current => !current)
          }}
        >
          <WrapText size={15} aria-hidden="true" />
        </button>
        <button
          type="button"
          aria-label="复制代码"
          title="复制代码"
          onClick={() => {
            void handleCopy()
          }}
        >
          {copyFeedback === 'copied' ? (
            <Check size={15} aria-hidden="true" />
          ) : (
            <Copy size={15} aria-hidden="true" />
          )}
        </button>
        <span className="visually-hidden" role="status">
          {copyStatusAnnouncement(copyFeedback)}
        </span>
      </div>
      <pre ref={preRef}>{children}</pre>
    </div>
  )
}
