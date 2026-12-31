/**
 * ACP 外部代理结构化选择与提问卡片：承接标准 ACP `elicitation/create`（如 Antigravity `ask_question`），
 * 复用宿主原生问答卡片样式，支持单选、多选、推荐徽章、自定义“其他回答”、多题分页及跳过/取消。
 * 运行在 renderer；纯受控交互组件，不持有后台订阅或持久化状态。
 */
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  MessageCircleQuestion,
  X,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { CollapsedQuestionBar } from '../composer/CollapsedQuestionBar.tsx'
import styles from '../composer/PendingInteractionPanel.module.css'
import type {
  AcpInteractionAnswerItem,
  AcpInteractionQuestion,
  AcpUserInteractionRequest,
} from './acp-types.ts'

interface QuestionDraft {
  readonly selected: readonly string[]
  readonly custom: string
  readonly skipped: boolean
}

const LEADING_RECOMMENDED = /^\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*/iu
const TRAILING_RECOMMENDED = /\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*$/iu
const GENERIC_AGENT_COUNT_MESSAGE = /^the\s+agent\s+has\s+(?:a|\d+)\s+questions?\.?$/iu
const EMPTY_DRAFT: QuestionDraft = { selected: [], custom: '', skipped: false }

function hasAnyDraft(drafts: readonly QuestionDraft[]): boolean {
  return drafts.some(
    draft => draft.skipped || draft.selected.length > 0 || draft.custom.trim() !== '',
  )
}

/** 解析选项文案中的前置或后置 `(Recommended)` / `（推荐）` 标记，拆分为展示文案与推荐标志。 */
export function parseRecommendedOptionLabel(label: string): {
  readonly text: string
  readonly recommended: boolean
} {
  if (LEADING_RECOMMENDED.test(label)) {
    const cleaned = label.replace(LEADING_RECOMMENDED, '').trim()
    return { text: cleaned || label, recommended: true }
  }
  if (TRAILING_RECOMMENDED.test(label)) {
    const cleaned = label.replace(TRAILING_RECOMMENDED, '').trim()
    return { text: cleaned || label, recommended: true }
  }
  return { text: label, recommended: false }
}

function createInitialDrafts(questions: readonly AcpInteractionQuestion[]): QuestionDraft[] {
  return questions.map(() => ({ selected: [], custom: '', skipped: false }))
}

function validateQuestionDraft(
  question: AcpInteractionQuestion,
  draft: QuestionDraft,
): string | null {
  if (draft.skipped) {
    return question.required ? '此题为必填项，请回答后再提交。' : null
  }
  const trimmed = draft.custom.trim()
  if (draft.selected.length === 0 && trimmed === '') {
    return question.required ? '此题为必填项，请回答后再提交。' : '请回答或跳过这个问题。'
  }
  if (trimmed !== '' && (question.inputKind === 'number' || question.inputKind === 'integer')) {
    const parsed = Number(trimmed)
    if (!Number.isFinite(parsed)) return '请输入有效的数字。'
    if (question.inputKind === 'integer' && !Number.isInteger(parsed)) return '请输入有效的整数。'
  }
  return null
}

function resolveQuestionContext(
  request: AcpUserInteractionRequest,
  question: AcpInteractionQuestion,
): string | null {
  if (question.header.trim()) return question.header.trim()
  const message = request.message?.trim() ?? ''
  if (!message || message === question.question.trim()) return null
  if (GENERIC_AGENT_COUNT_MESSAGE.test(message)) return null
  return message
}

function renderOptionMarker(multiSelect: boolean, selected: boolean, optionIndex: number) {
  if (multiSelect) {
    return selected ? <Check size={13} aria-hidden="true" /> : null
  }
  return String(optionIndex + 1)
}

function AcpQuestionHeader(props: {
  readonly kindLabel: string
  readonly questionText: string
  readonly contextText: string | null
  readonly submitting: boolean
  readonly onCollapse: () => void
  readonly onCancel: () => void
}) {
  const { kindLabel, questionText, contextText, submitting, onCollapse, onCancel } = props
  return (
    <header className={styles.header}>
      <div>
        <div className={styles.kindLabel}>
          <MessageCircleQuestion size={13} aria-hidden="true" />
          <span>{kindLabel}</span>
        </div>
        <h2>{questionText}</h2>
        {contextText && <p className={styles.questionContext}>{contextText}</p>}
      </div>
      <div className={styles.headerActions}>
        <button
          aria-label="收起问题面板"
          aria-expanded={true}
          title="收起面板以查看上方对话（保留已填内容）"
          className={styles.iconButton}
          disabled={submitting}
          type="button"
          onClick={onCollapse}
        >
          <ChevronDown size={16} aria-hidden="true" />
        </button>
        <button
          aria-label="关闭问题"
          title="关闭并取消此问题"
          className={styles.iconButton}
          disabled={submitting}
          type="button"
          onClick={onCancel}
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>
    </header>
  )
}

function AcpQuestionOptions(props: {
  readonly question: AcpInteractionQuestion
  readonly draft: QuestionDraft
  readonly submitting: boolean
  readonly onChoose: (optionValue: string) => void
  readonly onCustomChange: (value: string) => void
  readonly onSubmitAll: () => void
}) {
  const { question, draft, submitting, onChoose, onCustomChange, onSubmitAll } = props
  const showCustomInput = question.allowCustomText === true || question.options.length === 0
  return (
    <div className={styles.body}>
      {question.detail && <p className={styles.detail}>{question.detail}</p>}
      {question.options.length > 0 && (
        <div
          className={styles.options}
          role={question.multiSelect ? 'group' : 'radiogroup'}
          aria-label="可选回答"
        >
          {question.options.map((option, optionIndex) => {
            const optionValue = option.value ?? option.label
            const selected = draft.selected.includes(optionValue)
            const display = parseRecommendedOptionLabel(option.label)
            return (
              <button
                key={`${optionValue}:${String(optionIndex)}`}
                aria-checked={selected}
                className={`${styles.option}${selected ? ` ${styles.optionSelected}` : ''}`}
                disabled={submitting}
                role={question.multiSelect ? 'checkbox' : 'radio'}
                type="button"
                onClick={() => onChoose(optionValue)}
              >
                <span className={styles.optionMarker}>
                  {renderOptionMarker(question.multiSelect, selected, optionIndex)}
                </span>
                <span>
                  <strong>{display.text}</strong>
                  {display.recommended && <small className={styles.badge}>推荐</small>}
                  {option.description && <em>{option.description}</em>}
                </span>
              </button>
            )
          })}
        </div>
      )}
      {showCustomInput && (
        <label className={styles.customAnswer}>
          <span>{question.options.length > 0 ? '其他回答' : '回答内容'}</span>
          <textarea
            autoFocus={question.options.length === 0}
            disabled={submitting}
            maxLength={4096}
            placeholder={question.customPlaceholder ?? '输入你的回答'}
            rows={2}
            value={draft.custom}
            onChange={event => onCustomChange(event.currentTarget.value)}
            onKeyDown={event => {
              if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                event.preventDefault()
                onSubmitAll()
              }
            }}
          />
        </label>
      )}
    </div>
  )
}

function AcpQuestionFooter(props: {
  readonly index: number
  readonly total: number
  readonly required: boolean
  readonly skipped: boolean
  readonly error: string | null
  readonly submitting: boolean
  readonly onStep: (nextIndex: number) => void
  readonly onSkip: () => void
  readonly onSubmitAll: () => void
}) {
  const { index, total, required, skipped, error, submitting, onStep, onSkip, onSubmitAll } = props
  return (
    <footer className={styles.footer}>
      {total > 1 ? (
        <div className={styles.pager}>
          <button
            aria-label="上一个问题"
            className={styles.iconButton}
            disabled={submitting || index === 0}
            type="button"
            onClick={() => onStep(index - 1)}
          >
            <ChevronLeft size={16} aria-hidden="true" />
          </button>
          <span>
            {String(index + 1)} / {String(total)}
          </span>
          <button
            aria-label="下一个问题"
            className={styles.iconButton}
            disabled={submitting || index === total - 1}
            type="button"
            onClick={() => onStep(index + 1)}
          >
            <ChevronRight size={16} aria-hidden="true" />
          </button>
        </div>
      ) : null}
      <div className={styles.feedback} role="status">
        {error ?? (skipped ? '已跳过此题' : null)}
      </div>
      <div className={styles.actions}>
        {!required && (
          <button
            className={styles.secondaryButton}
            disabled={submitting}
            type="button"
            onClick={onSkip}
          >
            跳过此题
          </button>
        )}
        <button
          className={styles.primaryButton}
          disabled={submitting}
          type="button"
          onClick={onSubmitAll}
        >
          提交回答
        </button>
      </div>
    </footer>
  )
}

function buildSubmittedAnswers(
  questions: readonly AcpInteractionQuestion[],
  drafts: readonly QuestionDraft[],
):
  | { readonly ok: true; readonly answers: AcpInteractionAnswerItem[] }
  | { readonly ok: false; readonly invalidIndex: number; readonly message: string } {
  for (let itemIndex = 0; itemIndex < questions.length; itemIndex += 1) {
    const target = questions[itemIndex]!
    const targetDraft = drafts[itemIndex] ?? EMPTY_DRAFT
    const message = validateQuestionDraft(target, targetDraft)
    if (message !== null) return { ok: false, invalidIndex: itemIndex, message }
  }
  const answers: AcpInteractionAnswerItem[] = questions.map((item, itemIndex) => {
    const value = drafts[itemIndex] ?? EMPTY_DRAFT
    if (value.skipped) return { id: item.id, selected: [], customText: null }
    const trimmed = value.custom.trim()
    return {
      id: item.id,
      selected: [...value.selected],
      customText: trimmed === '' ? null : trimmed,
    }
  })
  return { ok: true, answers }
}

function AcpExpandedQuestionContent(props: {
  readonly kindLabel: string
  readonly contextText: string | null
  readonly question: AcpInteractionQuestion
  readonly draft: QuestionDraft
  readonly index: number
  readonly total: number
  readonly error: string | null
  readonly submitting: boolean
  readonly onCollapse: () => void
  readonly onCancel: () => void
  readonly onChoose: (optionValue: string) => void
  readonly onCustomChange: (value: string) => void
  readonly onStep: (nextIndex: number) => void
  readonly onSkip: () => void
  readonly onSubmitAll: () => void
}) {
  return (
    <>
      <AcpQuestionHeader
        kindLabel={props.kindLabel}
        questionText={props.question.question}
        contextText={props.contextText}
        submitting={props.submitting}
        onCollapse={props.onCollapse}
        onCancel={props.onCancel}
      />
      <AcpQuestionOptions
        question={props.question}
        draft={props.draft}
        submitting={props.submitting}
        onChoose={props.onChoose}
        onCustomChange={props.onCustomChange}
        onSubmitAll={props.onSubmitAll}
      />
      <AcpQuestionFooter
        index={props.index}
        total={props.total}
        required={props.question.required === true}
        skipped={props.draft.skipped}
        error={props.error}
        submitting={props.submitting}
        onStep={props.onStep}
        onSkip={props.onSkip}
        onSubmitAll={props.onSubmitAll}
      />
    </>
  )
}

/** 渲染由外部 ACP 引擎通过 `elicitation/create` 发起的多题选择/表单卡片。 */
export function AcpQuestionCard({
  request,
  onSubmit,
}: {
  readonly request: AcpUserInteractionRequest
  readonly onSubmit: (
    cancelled: boolean,
    answers: readonly AcpInteractionAnswerItem[],
  ) => void | Promise<void>
}) {
  const questions = request.questions
  const questionsRef = useRef(questions)
  questionsRef.current = questions
  const [index, setIndex] = useState(0)
  const [drafts, setDrafts] = useState<QuestionDraft[]>(() => createInitialDrafts(questions))
  const [collapsed, setCollapsed] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    setIndex(0)
    setDrafts(createInitialDrafts(questionsRef.current))
    setCollapsed(false)
    setSubmitting(false)
    setError(null)
  }, [request.interactionId])

  const safeIndex = Math.min(index, Math.max(0, questions.length - 1))
  const question = questions[safeIndex]
  const draft = drafts[safeIndex] ?? EMPTY_DRAFT
  if (!question) return null

  const updateCurrentDraft = (updater: (current: QuestionDraft) => QuestionDraft): void => {
    setDrafts(current =>
      current.map((item, itemIndex) => (itemIndex === safeIndex ? updater(item) : item)),
    )
    setError(null)
  }

  const chooseOption = (optionValue: string): void => {
    updateCurrentDraft(current => {
      if (question.multiSelect) {
        const exists = current.selected.includes(optionValue)
        const nextSelected = exists
          ? current.selected.filter(item => item !== optionValue)
          : [...current.selected, optionValue]
        return { ...current, selected: nextSelected, skipped: false }
      }
      return { selected: [optionValue], custom: '', skipped: false }
    })
    if (!question.multiSelect && safeIndex < questions.length - 1) {
      setIndex(safeIndex + 1)
    }
  }

  const dispatchSubmit = (
    cancelled: boolean,
    answers: readonly AcpInteractionAnswerItem[],
  ): void => {
    if (submitting) return
    setSubmitting(true)
    setError(null)
    void Promise.resolve(onSubmit(cancelled, answers)).finally(() => {
      if (mountedRef.current) setSubmitting(false)
    })
  }

  const submitAll = (): void => {
    const result = buildSubmittedAnswers(questions, drafts)
    if (!result.ok) {
      setIndex(result.invalidIndex)
      setError(result.message)
      return
    }
    dispatchSubmit(false, result.answers)
  }

  const handleCustomChange = (custom: string): void => {
    updateCurrentDraft(current => ({
      selected: question.multiSelect ? current.selected : [],
      custom,
      skipped: false,
    }))
  }

  const handleSkip = (): void => {
    if (question.required) return
    updateCurrentDraft(() => ({ selected: [], custom: '', skipped: true }))
    if (safeIndex < questions.length - 1) setIndex(safeIndex + 1)
  }

  const contextText = resolveQuestionContext(request, question)
  const stepLabel = `第 ${String(safeIndex + 1)} / ${String(questions.length)} 题`
  const kindLabel = questions.length > 1 ? `需要你确认 · ${stepLabel}` : '需要你确认'
  const cardClassName = collapsed
    ? `${styles.card} ${styles.cardCollapsed} acp-question-card`
    : `${styles.card} acp-question-card`

  return (
    <section
      className={cardClassName}
      role="region"
      aria-label={question.question}
      data-acp-question-card="true"
      data-collapsed={collapsed ? 'true' : 'false'}
      data-interaction-id={request.interactionId}
    >
      {collapsed ? (
        <CollapsedQuestionBar
          kindLabel={questions.length > 1 ? stepLabel : '需要你确认'}
          questionText={question.question}
          hasDraft={hasAnyDraft(drafts)}
          submitting={submitting}
          onExpand={() => setCollapsed(false)}
          onCancel={() => dispatchSubmit(true, [])}
        />
      ) : (
        <AcpExpandedQuestionContent
          kindLabel={kindLabel}
          contextText={contextText}
          question={question}
          draft={draft}
          index={safeIndex}
          total={questions.length}
          error={error}
          submitting={submitting}
          onCollapse={() => setCollapsed(true)}
          onCancel={() => dispatchSubmit(true, [])}
          onChoose={chooseOption}
          onCustomChange={handleCustomChange}
          onStep={nextIndex => {
            setIndex(nextIndex)
            setError(null)
          }}
          onSkip={handleSkip}
          onSubmitAll={submitAll}
        />
      )}
    </section>
  )
}
