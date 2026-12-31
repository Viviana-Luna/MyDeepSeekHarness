/**
 * 数据库写入与 DDL 交互授权卡片：运行在 renderer，展示本次批量 SQL 预览与连接摘要，
 * 支持一键批准本次操作、会话级放行或拒绝。不持有数据库连接或凭据。
 */
import { Check, Database, LoaderCircle, ShieldCheck, X } from 'lucide-react'
import type { DesktopPendingInteraction, DesktopQuestionItem } from '../../platform/contracts.ts'
import {
  decodeBase64UrlUtf8,
  extractConsentQuestion,
  parseBulletMetaLines,
  resolveConsentOptionTone,
  useConsentDecision,
  type ConsentOptionTone,
} from './consent-shared.ts'
import styles from './DatabaseConsentPanel.module.css'

const DATABASE_CONSENT_PREFIX = 'mydsh-database-consent:'
const SQL_PAYLOAD_MARKER = 'MYDSH_DATABASE_SQL_PREVIEW_V1:'
const FENCED_SQL_TAIL = /```sql\r?\n([\s\S]*)```\s*$/u

/** 解析后的数据库变更或提权确认请求结构。 */
export interface DatabaseConsentPrompt {
  readonly id: string
  readonly header: string
  readonly question: string
  readonly meta: readonly string[]
  readonly sql: string
  readonly options: NonNullable<DesktopQuestionItem['options']>
}

function parseDatabaseDetail(detail: string): { meta: string[]; sql: string } {
  const markerPos = detail.lastIndexOf(`\n${SQL_PAYLOAD_MARKER}`)
  let markdownHead = detail
  let sql = ''

  if (markerPos >= 0) {
    markdownHead = detail.slice(0, markerPos)
    try {
      sql = decodeBase64UrlUtf8(detail.slice(markerPos + 1 + SQL_PAYLOAD_MARKER.length).trim())
    } catch {
      sql = ''
    }
  }

  // 当编码载荷缺失或解码失败时，回退至末尾 SQL 代码块以兼容历史格式。
  if (!sql) {
    const fencedMatch = detail.match(FENCED_SQL_TAIL)
    if (fencedMatch) {
      sql = fencedMatch[1]?.trim() ?? ''
      if (fencedMatch.index !== undefined) markdownHead = detail.slice(0, fencedMatch.index)
    }
  }

  return {
    meta: parseBulletMetaLines(markdownHead),
    sql,
  }
}

/** 识别数据库工具发起的变更与提权同意请求；普通问题交还通用问答组件处理。 */
export function databaseConsentOf(
  interaction: DesktopPendingInteraction,
): DatabaseConsentPrompt | null {
  const question = extractConsentQuestion(interaction, DATABASE_CONSENT_PREFIX)
  if (!question) return null
  const { meta, sql } = parseDatabaseDetail(question.detail ?? '')
  return {
    id: question.id,
    header: question.header ?? '数据库变更确认',
    question: question.question,
    meta,
    sql,
    options: question.options ?? [],
  }
}

const BUTTON_CLASS_BY_TONE: Record<ConsentOptionTone, string | undefined> = {
  deny: styles.rejectButton,
  session: styles.secondaryButton,
  once: styles.primaryButton,
}

function renderActionIcon(tone: ConsentOptionTone, isBusy: boolean) {
  if (isBusy && tone === 'once') return <LoaderCircle className="spin" size={14} />
  if (tone === 'deny') return <X size={14} aria-hidden="true" />
  if (tone === 'session') return <ShieldCheck size={14} aria-hidden="true" />
  return <Check size={14} aria-hidden="true" />
}

/** 渲染数据库变更与 DDL 单次授权卡片，展示待执行 SQL 语句与操作按钮。 */
export function DatabaseConsentPanel({
  sessionId,
  requestKey,
  consent,
}: {
  sessionId: string
  requestKey: string
  consent: DatabaseConsentPrompt
}) {
  const { isBusy, error, submitDecision } = useConsentDecision({
    sessionId,
    requestKey,
    questionId: consent.id,
    invalidReasonMessage: '未能提交这次数据库授权决定，请稍后重试。',
    expiredReasonMessage: '这条数据库授权请求已失效。',
  })

  return (
    <section
      className={`composer-card pending-interaction-card ${styles.card}`}
      aria-label={consent.header}
      data-database-consent-key={requestKey}
      aria-busy={isBusy}
    >
      <div className={styles.strip}>
        <Database size={14} aria-hidden="true" />
        <span>{consent.header}</span>
      </div>
      <div className={styles.body}>
        <h2>{consent.question}</h2>
        {consent.meta.length > 0 && (
          <ul className={styles.meta}>
            {consent.meta.map((line, index) => (
              <li key={index}>{line}</li>
            ))}
          </ul>
        )}
        {consent.sql && (
          <pre className={styles.sql} aria-label="待执行 SQL 语句">
            <code>{consent.sql}</code>
          </pre>
        )}
      </div>
      <footer className={styles.footer}>
        <div className={styles.feedback} role="status">
          {error}
        </div>
        <div className={styles.actions}>
          {consent.options.map(option => {
            const tone = resolveConsentOptionTone(option.label)
            return (
              <button
                key={option.label}
                type="button"
                className={BUTTON_CLASS_BY_TONE[tone]}
                title={option.description}
                disabled={isBusy}
                onClick={() => {
                  void submitDecision(option.label)
                }}
              >
                {renderActionIcon(tone, isBusy)}
                {option.label}
              </button>
            )
          })}
        </div>
      </footer>
    </section>
  )
}
