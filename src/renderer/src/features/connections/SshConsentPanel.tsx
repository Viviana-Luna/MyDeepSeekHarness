/**
 * SSH 命令与远程文件修改交互授权卡片：运行在 renderer，渲染 Shell 命令预览或 SFTP
 * Unified Diff 差异高亮及风险警告。通过共享提交流程回传决定，不持有 SSH 连接。
 */
import {
  AlertTriangle,
  Check,
  FileDiff,
  LoaderCircle,
  ShieldCheck,
  Terminal,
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
import styles from './SshConsentPanel.module.css'

const SSH_CONSENT_PREFIX = 'mydsh-ssh-consent:'
const SSH_PAYLOAD_MARKER = 'MYDSH_SSH_PREVIEW_V1:'
const FENCED_SSH_TAIL = /```(diff|sh)\r?\n([\s\S]*)```\s*$/u

type SshPreviewKind = 'command' | 'diff'

/** 解析后的 SSH 命令执行或远程文件修改授权结构。 */
export interface SshConsentPrompt {
  readonly id: string
  readonly header: string
  readonly question: string
  readonly meta: readonly string[]
  readonly previewKind: SshPreviewKind
  readonly previewTitle: string
  readonly previewContent: string
  readonly risks: readonly string[]
  readonly options: NonNullable<DesktopQuestionItem['options']>
}

interface DecodedSshPayload {
  readonly kind: SshPreviewKind
  readonly title: string
  readonly content: string
  readonly risks: string[]
}

function defaultPreviewTitle(kind: SshPreviewKind): string {
  return kind === 'diff' ? '远程文件变更预览' : '待执行 SSH 命令'
}

function decodeSshPayload(encoded: string): DecodedSshPayload | null {
  try {
    const parsed = JSON.parse(decodeBase64UrlUtf8(encoded)) as Record<string, unknown>
    const kind: SshPreviewKind = parsed.kind === 'diff' ? 'diff' : 'command'
    const title =
      typeof parsed.title === 'string' && parsed.title.length > 0
        ? parsed.title
        : defaultPreviewTitle(kind)
    const content = typeof parsed.content === 'string' ? parsed.content : ''
    const risks = Array.isArray(parsed.risks)
      ? parsed.risks.filter((item): item is string => typeof item === 'string' && item.length > 0)
      : []
    return { kind, title, content, risks }
  } catch {
    return null
  }
}

function parseSshDetail(detail: string): {
  readonly meta: string[]
  readonly previewKind: SshPreviewKind
  readonly previewTitle: string
  readonly previewContent: string
  readonly risks: string[]
} {
  const markerPos = detail.lastIndexOf(`\n${SSH_PAYLOAD_MARKER}`)
  let markdownHead = detail
  let payload: DecodedSshPayload | null = null

  if (markerPos >= 0) {
    markdownHead = detail.slice(0, markerPos)
    const encoded = detail.slice(markerPos + 1 + SSH_PAYLOAD_MARKER.length).trim()
    payload = decodeSshPayload(encoded)
  }

  const fencedMatch = markdownHead.match(FENCED_SSH_TAIL)
  if (fencedMatch && fencedMatch.index !== undefined) {
    markdownHead = markdownHead.slice(0, fencedMatch.index)
  }

  const fallbackKind: SshPreviewKind = fencedMatch?.[1] === 'diff' ? 'diff' : 'command'
  return {
    meta: parseBulletMetaLines(markdownHead, ['风险提示：']),
    previewKind: payload?.kind ?? fallbackKind,
    previewTitle: payload?.title ?? defaultPreviewTitle(fallbackKind),
    previewContent: payload?.content ?? fencedMatch?.[2]?.trim() ?? '',
    risks: payload?.risks ?? [],
  }
}

/** 识别 SSH Agent 工具发起的交互确认请求；非 SSH 授权请求仍由其他面板处理。 */
export function sshConsentOf(interaction: DesktopPendingInteraction): SshConsentPrompt | null {
  const question = extractConsentQuestion(interaction, SSH_CONSENT_PREFIX)
  if (!question) return null
  const parsed = parseSshDetail(question.detail ?? '')
  return {
    id: question.id,
    header: question.header ?? 'SSH 操作确认',
    question: question.question,
    meta: parsed.meta,
    previewKind: parsed.previewKind,
    previewTitle: parsed.previewTitle,
    previewContent: parsed.previewContent,
    risks: parsed.risks,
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

function resolveDiffLineClass(line: string): string | undefined {
  if (line.startsWith('+++') || line.startsWith('---')) return styles.diffFile
  if (line.startsWith('@@')) return styles.diffHunk
  if (line.startsWith('+')) return styles.diffAdd
  if (line.startsWith('-')) return styles.diffRemove
  return undefined
}

function SshPreviewRegion({
  kind,
  title,
  content,
}: {
  kind: SshPreviewKind
  title: string
  content: string
}) {
  if (!content) return null
  if (kind === 'command') {
    return (
      <pre className={styles.preview} aria-label={title}>
        <code>{content}</code>
      </pre>
    )
  }

  const lines = content.split('\n')
  return (
    <pre className={styles.preview} aria-label={title}>
      <code className={styles.diffCode}>
        {lines.map((line, index) => (
          <span key={index} className={resolveDiffLineClass(line)}>
            {line}
            {index + 1 < lines.length ? '\n' : ''}
          </span>
        ))}
      </code>
    </pre>
  )
}

/** 渲染 SSH 命令执行与 SFTP 远端文件修改交互授权卡片。 */
export function SshConsentPanel({
  sessionId,
  requestKey,
  consent,
}: {
  sessionId: string
  requestKey: string
  consent: SshConsentPrompt
}) {
  const { isBusy, error, submitDecision } = useConsentDecision({
    sessionId,
    requestKey,
    questionId: consent.id,
    invalidReasonMessage: '未能提交这次 SSH 授权决定，请稍后重试。',
    expiredReasonMessage: '这条 SSH 授权请求已失效。',
  })

  return (
    <section
      className={`composer-card pending-interaction-card ${styles.card}`}
      aria-label={consent.header}
      data-ssh-consent-key={requestKey}
      aria-busy={isBusy}
    >
      <div className={styles.strip}>
        {consent.previewKind === 'diff' ? (
          <FileDiff size={14} aria-hidden="true" />
        ) : (
          <Terminal size={14} aria-hidden="true" />
        )}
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
          <div className={styles.risks} role="note" aria-label="风险提示">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>{consent.risks.join('；')}</span>
          </div>
        )}
        <SshPreviewRegion
          kind={consent.previewKind}
          title={consent.previewTitle}
          content={consent.previewContent}
        />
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
