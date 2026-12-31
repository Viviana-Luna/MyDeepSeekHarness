/**
 * 浏览器控制与桌面操控交互授权卡片：运行在 renderer，解析可信编码载荷并渲染风险提示、
 * 操作预览与人工接管引导。通过共享提交流程回传决定，不持有浏览器或系统控制句柄。
 */
import {
  AlertTriangle,
  Check,
  Globe,
  LoaderCircle,
  Monitor,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react'
import type { DesktopPendingInteraction, DesktopQuestionItem } from '../../platform/contracts.ts'
import {
  decodeBase64UrlUtf8,
  extractConsentQuestion,
  parseBulletMetaLines,
  resolveConsentOptionTone,
  useConsentDecision,
  type ConsentOptionTone,
} from './consent-shared.ts'
import styles from './AutomationConsentPanel.module.css'

const AUTOMATION_CONSENT_PREFIX = 'mydsh-automation-consent:'
const AUTOMATION_PAYLOAD_MARKER = 'MYDSH_AUTOMATION_PREVIEW_V1:'
const FENCED_BLOCK_TAIL = /```[a-z]*\r?\n([\s\S]*)```\s*$/u

type AutomationKind = 'embedded-browser' | 'external-browser' | 'computer-use' | 'handoff'

/** 解析后的浏览器与桌面自动化确认请求结构。 */
export interface AutomationConsentPrompt {
  readonly id: string
  readonly kind: AutomationKind
  readonly header: string
  readonly question: string
  readonly meta: readonly string[]
  readonly previewTitle: string
  readonly previewContent: string
  readonly risks: readonly string[]
  readonly options: NonNullable<DesktopQuestionItem['options']>
}

interface DecodedAutomationPayload {
  readonly kind: AutomationKind
  readonly title: string
  readonly content: string
  readonly risks: string[]
  readonly meta: string[] | null
}

function normalizeAutomationKind(raw: unknown): AutomationKind {
  if (raw === 'external-browser' || raw === 'computer-use' || raw === 'handoff') return raw
  return 'embedded-browser'
}

function extractNonEmptyStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0)
}

function decodeAutomationPayload(encoded: string): DecodedAutomationPayload | null {
  try {
    const parsed = JSON.parse(decodeBase64UrlUtf8(encoded)) as Record<string, unknown>
    const title =
      typeof parsed.title === 'string' && parsed.title.length > 0 ? parsed.title : '操作详情'
    const content = typeof parsed.content === 'string' ? parsed.content : ''
    const meta = Array.isArray(parsed.meta) ? extractNonEmptyStrings(parsed.meta) : null
    return {
      kind: normalizeAutomationKind(parsed.kind),
      title,
      content,
      risks: extractNonEmptyStrings(parsed.risks),
      meta,
    }
  } catch {
    return null
  }
}

function parseAutomationDetail(detail: string): {
  readonly kind: AutomationKind
  readonly meta: string[]
  readonly previewTitle: string
  readonly previewContent: string
  readonly risks: string[]
} | null {
  const markerPos = detail.lastIndexOf(`\n${AUTOMATION_PAYLOAD_MARKER}`)
  // 必须存在可信编码载荷，防止外部网页或窗口标题在普通 Markdown 中伪造授权卡片。
  if (markerPos < 0) return null
  const encoded = detail.slice(markerPos + 1 + AUTOMATION_PAYLOAD_MARKER.length).trim()
  const payload = decodeAutomationPayload(encoded)
  if (!payload) return null

  let markdownHead = detail.slice(0, markerPos)
  const fencedMatch = markdownHead.match(FENCED_BLOCK_TAIL)
  if (fencedMatch && fencedMatch.index !== undefined) {
    markdownHead = markdownHead.slice(0, fencedMatch.index)
  }

  // 优先采用载荷内的结构化元信息，避免被外部可控文本注入虚假列表项。
  const meta = payload.meta ?? parseBulletMetaLines(markdownHead, ['风险提示：'])
  return {
    kind: payload.kind,
    meta,
    previewTitle: payload.title,
    previewContent: payload.content,
    risks: payload.risks,
  }
}

/** 识别浏览器控制与桌面 Computer Use 发起的交互授权请求。 */
export function automationConsentOf(
  interaction: DesktopPendingInteraction,
): AutomationConsentPrompt | null {
  const question = extractConsentQuestion(interaction, AUTOMATION_CONSENT_PREFIX)
  if (!question) return null
  const detail = parseAutomationDetail(question.detail ?? '')
  if (!detail) return null
  return {
    id: question.id,
    kind: detail.kind,
    header: question.header ?? '自动化操作确认',
    question: question.question,
    meta: detail.meta,
    previewTitle: detail.previewTitle,
    previewContent: detail.previewContent,
    risks: detail.risks,
    options: question.options ?? [],
  }
}

const BUTTON_CLASS_BY_TONE: Record<ConsentOptionTone, string | undefined> = {
  deny: styles.rejectButton,
  session: styles.secondaryButton,
  once: styles.primaryButton,
}

function renderHeaderIcon(kind: AutomationKind) {
  if (kind === 'computer-use') return <Monitor size={14} aria-hidden="true" />
  if (kind === 'handoff') return <ShieldAlert size={14} aria-hidden="true" />
  return <Globe size={14} aria-hidden="true" />
}

function renderActionIcon(tone: ConsentOptionTone, isActivePending: boolean) {
  if (isActivePending) return <LoaderCircle className="spin" size={14} aria-hidden="true" />
  if (tone === 'deny') return <X size={14} aria-hidden="true" />
  if (tone === 'session') return <ShieldCheck size={14} aria-hidden="true" />
  return <Check size={14} aria-hidden="true" />
}

/** 渲染浏览器与桌面操控确认卡片或人工接管引导卡片。 */
export function AutomationConsentPanel({
  sessionId,
  requestKey,
  consent,
}: {
  sessionId: string
  requestKey: string
  consent: AutomationConsentPrompt
}) {
  const { pendingLabel, isBusy, error, submitDecision } = useConsentDecision({
    sessionId,
    requestKey,
    questionId: consent.id,
    invalidReasonMessage: '未能提交这次自动化授权决定，请稍后重试。',
    expiredReasonMessage: '这条自动化授权请求已失效。',
  })

  return (
    <section
      className={`composer-card pending-interaction-card ${styles.card}`}
      aria-label={consent.header}
      data-automation-consent-key={requestKey}
      data-automation-kind={consent.kind}
      aria-busy={isBusy}
    >
      <div className={styles.strip}>
        {renderHeaderIcon(consent.kind)}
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
        {consent.risks.length > 0 && (
          <div className={styles.risks} role="note" aria-label="安全提示">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>{consent.risks.join('；')}</span>
          </div>
        )}
        {consent.previewContent && (
          <pre className={styles.preview} aria-label={consent.previewTitle}>
            <code>{consent.previewContent}</code>
          </pre>
        )}
      </div>
      <footer className={styles.footer}>
        <div className={styles.feedback} role="status">
          {error}
        </div>
        <div className={styles.actions}>
          {consent.options.map(option => {
            const tone = resolveConsentOptionTone(option.label, true)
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
                {renderActionIcon(tone, pendingLabel === option.label)}
                {option.label}
              </button>
            )
          })}
        </div>
      </footer>
    </section>
  )
}
