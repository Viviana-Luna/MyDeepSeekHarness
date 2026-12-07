/**
 * ACP 双通道审批与确认卡片组件：
 * - `AcpPermissionCard`：呈现外部 ACP 引擎发出的 `session/request_permission`；
 * - `AcpInteractionCard`：呈现由 MyDSH 数据库、SSH、浏览器与 Computer Use 转发的确认/提权卡。
 * 运行在 renderer；纯交互展示组件，无后台订阅。
 */
import { ShieldAlert, ShieldCheck } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import {
  localizePermissionOptionName,
  type AcpInteractionAnswerItem,
  type AcpPermissionRequest,
  type AcpUserInteractionRequest,
} from './acp-types.ts'

const SQL_PREVIEW_MARKER = 'MYDSH_DATABASE_SQL_PREVIEW_V1:'

interface ParsedSqlPreview {
  readonly summary?: string
  readonly sql?: string
  readonly risks?: readonly string[]
}

function tryParseSqlPreview(detail: string | null): ParsedSqlPreview | null {
  if (!detail || !detail.startsWith(SQL_PREVIEW_MARKER)) return null
  try {
    const parsed = JSON.parse(detail.slice(SQL_PREVIEW_MARKER.length)) as ParsedSqlPreview
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/** 渲染单条外部 ACP 引擎权限审批卡片。 */
export function AcpPermissionCard({
  request,
  onRespond,
}: {
  readonly request: AcpPermissionRequest
  readonly onRespond: (optionId: string | null) => void | Promise<void>
}) {
  const [submitting, setSubmitting] = useState(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    setSubmitting(false)
  }, [request.requestId])

  const respond = (optionId: string | null): void => {
    if (submitting) return
    setSubmitting(true)
    void Promise.resolve(onRespond(optionId)).finally(() => {
      if (mountedRef.current) setSubmitting(false)
    })
  }

  return (
    <section
      className="acp-approval-card"
      role="region"
      aria-label={`ACP 权限审批：${request.title}`}
    >
      <header className="acp-approval-card__head">
        <ShieldAlert size={15} aria-hidden="true" />
        <strong>ACP 权限确认</strong>
        <span className="acp-approval-card__badge">{request.toolKind ?? '工具执行'}</span>
      </header>
      <p className="acp-approval-card__title">{request.title}</p>
      {request.inputPreview && (
        <pre className="acp-approval-card__code">{request.inputPreview}</pre>
      )}
      <div className="acp-approval-card__actions">
        {request.options.map(option => {
          const isDeny = option.kind.includes('reject')
          return (
            <button
              key={option.optionId}
              type="button"
              className={isDeny ? 'acp-btn acp-btn--danger' : 'acp-btn acp-btn--primary'}
              disabled={submitting}
              onClick={() => respond(option.optionId)}
            >
              {localizePermissionOptionName(option)}
            </button>
          )
        })}
        <button
          type="button"
          className="acp-btn"
          disabled={submitting}
          onClick={() => respond(null)}
        >
          取消
        </button>
      </div>
    </section>
  )
}

function interactionOptionClass(label: string, active: boolean, singleSimple: boolean): string {
  if (/拒绝|取消/u.test(label)) return 'acp-btn acp-btn--danger'
  if (active || singleSimple) return 'acp-btn acp-btn--primary'
  return 'acp-btn'
}

/** 渲染由 MyDSH 数据库、SSH、浏览器或 Computer Use 转发而来的确认/提权卡片。 */
export function AcpInteractionCard({
  request,
  onSubmit,
}: {
  readonly request: AcpUserInteractionRequest
  readonly onSubmit: (
    cancelled: boolean,
    answers: readonly AcpInteractionAnswerItem[],
  ) => void | Promise<void>
}) {
  const [selectedMap, setSelectedMap] = useState<Record<string, string[]>>({})
  const [submitting, setSubmitting] = useState(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    setSelectedMap({})
    setSubmitting(false)
  }, [request.interactionId])

  const firstQuestion = request.questions[0]
  const isSingleSimple =
    request.questions.length === 1 && firstQuestion !== undefined && !firstQuestion.multiSelect

  const toggleOption = (questionId: string, label: string, multiSelect: boolean): void => {
    setSelectedMap(prev => {
      const current = prev[questionId] ?? []
      if (!multiSelect) return { ...prev, [questionId]: [label] }
      const exists = current.includes(label)
      return {
        ...prev,
        [questionId]: exists ? current.filter(item => item !== label) : [...current, label],
      }
    })
  }

  const dispatchSubmit = (
    cancelled: boolean,
    answers: readonly AcpInteractionAnswerItem[],
  ): void => {
    if (submitting) return
    setSubmitting(true)
    void Promise.resolve(onSubmit(cancelled, answers)).finally(() => {
      if (mountedRef.current) setSubmitting(false)
    })
  }

  const submitAll = (): void => {
    const answers: AcpInteractionAnswerItem[] = request.questions.map(question => ({
      id: question.id,
      selected: selectedMap[question.id] ?? [],
      customText: null,
    }))
    dispatchSubmit(false, answers)
  }

  return (
    <section
      className="acp-approval-card acp-approval-card--mydsh"
      role="region"
      aria-label="MyDSH 工具安全确认"
    >
      <header className="acp-approval-card__head">
        <ShieldCheck size={15} aria-hidden="true" />
        <strong>MyDSH 工具确认</strong>
        {firstQuestion && <span className="acp-approval-card__badge">{firstQuestion.header}</span>}
      </header>
      {request.questions.map(question => {
        const sqlPreview = tryParseSqlPreview(question.detail)
        const chosen = selectedMap[question.id] ?? []
        return (
          <div key={question.id} className="acp-approval-card__question">
            <p className="acp-approval-card__title">{question.question}</p>
            {sqlPreview?.summary && <p className="acp-approval-card__meta">{sqlPreview.summary}</p>}
            {sqlPreview?.sql && <pre className="acp-approval-card__code">{sqlPreview.sql}</pre>}
            {sqlPreview?.risks && sqlPreview.risks.length > 0 && (
              <ul className="acp-approval-card__risks">
                {sqlPreview.risks.map(risk => (
                  <li key={risk}>{risk}</li>
                ))}
              </ul>
            )}
            {!sqlPreview && question.detail && (
              <pre className="acp-approval-card__code">{question.detail}</pre>
            )}
            <div className="acp-approval-card__actions">
              {question.options.map(option => {
                const active = chosen.includes(option.label)
                const buttonClass = interactionOptionClass(option.label, active, isSingleSimple)
                return (
                  <button
                    key={option.label}
                    type="button"
                    className={buttonClass}
                    title={option.description ?? undefined}
                    disabled={submitting}
                    onClick={() => {
                      if (isSingleSimple) {
                        dispatchSubmit(false, [
                          { id: question.id, selected: [option.label], customText: null },
                        ])
                      } else {
                        toggleOption(question.id, option.label, question.multiSelect)
                      }
                    }}
                  >
                    {option.label}
                  </button>
                )
              })}
            </div>
          </div>
        )
      })}
      <div className="acp-approval-card__footer">
        {!isSingleSimple && (
          <button
            type="button"
            className="acp-btn acp-btn--primary"
            disabled={submitting}
            onClick={submitAll}
          >
            提交确认
          </button>
        )}
        <button
          type="button"
          className="acp-btn"
          disabled={submitting}
          onClick={() => dispatchSubmit(true, [])}
        >
          取消操作
        </button>
      </div>
    </section>
  )
}
