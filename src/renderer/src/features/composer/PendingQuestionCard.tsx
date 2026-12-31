/**
 * 宿主原生结构化问答卡片：承接桌面待处理 `question` 交互，支持单选、多选、推荐徽章、
 * 自定义回答、多题翻页、跳过/取消，以及收起为单行紧凑条以便查阅上方对话并保留草稿。
 * 运行在 renderer；仅维护当前交互的草稿、题号索引与提交态，不持有持久外部资源。
 */
import { Check, ChevronDown, ChevronLeft, ChevronRight, LoaderCircle, X } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import type { DesktopPendingInteraction, DesktopQuestionItem } from '../../platform/contracts.ts'
import { CollapsedQuestionBar } from './CollapsedQuestionBar.tsx'
import styles from './PendingInteractionPanel.module.css'

interface QuestionDraft {
  readonly selected: readonly string[]
  readonly custom: string
  readonly skipped: boolean
}

const RECOMMENDED_SUFFIX_PATTERN = /\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*$/iu
const MAX_CUSTOM_ANSWER_LENGTH = 16_000

function parseRecommendedOption(label: string): {
  readonly displayText: string
  readonly isRecommended: boolean
} {
  if (!RECOMMENDED_SUFFIX_PATTERN.test(label)) {
    return { displayText: label, isRecommended: false }
  }
  return { displayText: label.replace(RECOMMENDED_SUFFIX_PATTERN, ''), isRecommended: true }
}

function isDraftComplete(draft: QuestionDraft): boolean {
  return draft.skipped || draft.selected.length > 0 || draft.custom.trim() !== ''
}

function renderOptionMarker(
  isMultiSelect: boolean,
  isSelected: boolean,
  optionIndex: number,
): ReactNode {
  if (!isMultiSelect) return String(optionIndex + 1)
  return isSelected ? <Check size={13} /> : null
}

function toggleOptionInDraft(
  current: QuestionDraft,
  label: string,
  isMultiSelect: boolean,
): QuestionDraft {
  if (!isMultiSelect) {
    return { selected: [label], custom: '', skipped: false }
  }
  const exists = current.selected.includes(label)
  const nextSelected = exists
    ? current.selected.filter(entry => entry !== label)
    : [...current.selected, label]
  return { ...current, selected: nextSelected, skipped: false }
}

function buildQuestionAnswers(
  questions: readonly DesktopQuestionItem[],
  drafts: readonly QuestionDraft[],
) {
  return questions.map((item, position) => {
    const draft = drafts[position]!
    const trimmedCustom = draft.custom.trim()
    if (draft.skipped || trimmedCustom === '') {
      return { id: item.id, selected: draft.skipped ? [] : draft.selected }
    }
    return { id: item.id, selected: draft.selected, custom: trimmedCustom }
  })
}

function QuestionOptionsList({
  question,
  draft,
  busy,
  onChoose,
}: {
  readonly question: DesktopQuestionItem
  readonly draft: QuestionDraft
  readonly busy: boolean
  readonly onChoose: (label: string) => void
}) {
  const options = question.options
  if (options === undefined || options.length === 0) return null

  const isMultiSelect = question.multiSelect === true
  const groupRole = isMultiSelect ? 'group' : 'radiogroup'
  const optionRole = isMultiSelect ? 'checkbox' : 'radio'

  return (
    <div className={styles.options} role={groupRole} aria-label="可选回答">
      {options.map((option, optionIndex) => {
        const isSelected = draft.selected.includes(option.label)
        const { displayText, isRecommended } = parseRecommendedOption(option.label)
        const optionClass = isSelected ? `${styles.option} ${styles.optionSelected}` : styles.option
        return (
          <button
            aria-checked={isSelected}
            className={optionClass}
            disabled={busy}
            key={`${option.label}:${String(optionIndex)}`}
            role={optionRole}
            type="button"
            onClick={() => {
              onChoose(option.label)
            }}
          >
            <span className={styles.optionMarker}>
              {renderOptionMarker(isMultiSelect, isSelected, optionIndex)}
            </span>
            <span>
              <strong>{displayText}</strong>
              {isRecommended && <small className={styles.badge}>推荐</small>}
              {option.description !== undefined && <em>{option.description}</em>}
            </span>
          </button>
        )
      })}
    </div>
  )
}

function QuestionCardBody({
  question,
  draft,
  submitting,
  onChoose,
  onCustomChange,
}: {
  readonly question: DesktopQuestionItem
  readonly draft: QuestionDraft
  readonly submitting: boolean
  readonly onChoose: (label: string) => void
  readonly onCustomChange: (value: string) => void
}) {
  return (
    <div className={styles.body}>
      {question.detail !== undefined && <p className={styles.detail}>{question.detail}</p>}
      <QuestionOptionsList
        question={question}
        draft={draft}
        busy={submitting}
        onChoose={onChoose}
      />
      <label className={styles.customAnswer}>
        <span>其他回答</span>
        <textarea
          autoFocus={(question.options?.length ?? 0) === 0}
          disabled={submitting}
          maxLength={MAX_CUSTOM_ANSWER_LENGTH}
          placeholder="输入你的回答"
          rows={2}
          value={draft.custom}
          onChange={event => onCustomChange(event.currentTarget.value)}
        />
      </label>
    </div>
  )
}

function QuestionCardFooter({
  activeIndex,
  totalCount,
  submitting,
  errorMessage,
  onPrev,
  onNext,
  onSkip,
  onSubmit,
}: {
  readonly activeIndex: number
  readonly totalCount: number
  readonly submitting: boolean
  readonly errorMessage: string | null
  readonly onPrev: () => void
  readonly onNext: () => void
  readonly onSkip: () => void
  readonly onSubmit: () => void
}) {
  return (
    <footer className={styles.footer}>
      <div className={styles.pager}>
        <button
          aria-label="上一个问题"
          className={styles.iconButton}
          disabled={submitting || activeIndex === 0}
          type="button"
          onClick={onPrev}
        >
          <ChevronLeft size={16} />
        </button>
        <span>
          {activeIndex + 1} / {totalCount}
        </span>
        <button
          aria-label="下一个问题"
          className={styles.iconButton}
          disabled={submitting || activeIndex === totalCount - 1}
          type="button"
          onClick={onNext}
        >
          <ChevronRight size={16} />
        </button>
      </div>
      <div className={styles.feedback} role="status">
        {errorMessage}
      </div>
      <div className={styles.actions}>
        <button
          className={styles.secondaryButton}
          disabled={submitting}
          type="button"
          onClick={onSkip}
        >
          跳过此题
        </button>
        <button
          className={styles.primaryButton}
          disabled={submitting}
          type="button"
          onClick={onSubmit}
        >
          {submitting && <LoaderCircle className="spin" size={14} />}
          提交回答
        </button>
      </div>
    </footer>
  )
}

function QuestionCardHeader({
  question,
  submitting,
  onCollapse,
  onCancel,
}: {
  readonly question: DesktopQuestionItem
  readonly submitting: boolean
  readonly onCollapse: () => void
  readonly onCancel: () => void
}) {
  return (
    <header className={styles.header}>
      <div>
        <h2>{question.question}</h2>
        {question.header && <p className={styles.questionContext}>{question.header}</p>}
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

function ExpandedQuestionContent({
  question,
  draft,
  activeIndex,
  totalCount,
  submitting,
  errorMessage,
  onCollapse,
  onCancel,
  onChoose,
  onCustomChange,
  onPrev,
  onNext,
  onSkip,
  onSubmit,
}: {
  readonly question: DesktopQuestionItem
  readonly draft: QuestionDraft
  readonly activeIndex: number
  readonly totalCount: number
  readonly submitting: boolean
  readonly errorMessage: string | null
  readonly onCollapse: () => void
  readonly onCancel: () => void
  readonly onChoose: (label: string) => void
  readonly onCustomChange: (value: string) => void
  readonly onPrev: () => void
  readonly onNext: () => void
  readonly onSkip: () => void
  readonly onSubmit: () => void
}) {
  return (
    <>
      <QuestionCardHeader
        question={question}
        submitting={submitting}
        onCollapse={onCollapse}
        onCancel={onCancel}
      />
      <QuestionCardBody
        question={question}
        draft={draft}
        submitting={submitting}
        onChoose={onChoose}
        onCustomChange={onCustomChange}
      />
      <QuestionCardFooter
        activeIndex={activeIndex}
        totalCount={totalCount}
        submitting={submitting}
        errorMessage={errorMessage}
        onPrev={onPrev}
        onNext={onNext}
        onSkip={onSkip}
        onSubmit={onSubmit}
      />
    </>
  )
}

async function dispatchQuestionResponse(input: {
  readonly action: () => Promise<{ readonly accepted: boolean; readonly reason?: string }>
  readonly badResponseMessage: string
  readonly fallbackError: string
  readonly onBusy: (busy: boolean) => void
  readonly onError: (message: string | null) => void
  readonly onExpandOnFailure?: (() => void) | undefined
}): Promise<void> {
  input.onBusy(true)
  input.onError(null)
  try {
    const receipt = await input.action()
    if (!receipt.accepted && receipt.reason === 'bad-response') {
      input.onBusy(false)
      input.onExpandOnFailure?.()
      input.onError(input.badResponseMessage)
    }
  } catch (error) {
    input.onBusy(false)
    input.onExpandOnFailure?.()
    input.onError(error instanceof Error ? error.message : input.fallbackError)
  }
}

/** 渲染宿主原生多题问答交互卡片，支持折叠收起并在展开后无损恢复草稿。 */
export function PendingQuestionCard({
  sessionId,
  interaction,
  collapsed,
  onCollapsedChange,
}: {
  readonly sessionId: string
  readonly interaction: Extract<DesktopPendingInteraction, { kind: 'question' }>
  readonly collapsed: boolean
  readonly onCollapsedChange: (collapsed: boolean) => void
}) {
  const store = useWorkspaceStore()
  const questions = interaction.questions
  const [activeIndex, setActiveIndex] = useState(0)
  const [drafts, setDrafts] = useState<QuestionDraft[]>(() =>
    questions.map(() => ({ selected: [], custom: '', skipped: false })),
  )
  const [submitting, setSubmitting] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const currentQuestion = questions[activeIndex]!
  const currentDraft = drafts[activeIndex]!

  const patchCurrentDraft = (updater: (draft: QuestionDraft) => QuestionDraft) => {
    setDrafts(list => list.map((item, idx) => (idx === activeIndex ? updater(item) : item)))
    setErrorMessage(null)
  }

  const handleChooseOption = (label: string) => {
    const isMultiSelect = currentQuestion.multiSelect === true
    patchCurrentDraft(draft => toggleOptionInDraft(draft, label, isMultiSelect))
    if (!isMultiSelect && activeIndex < questions.length - 1) {
      setActiveIndex(current => current + 1)
    }
  }

  const handleSkipQuestion = () => {
    patchCurrentDraft(() => ({ selected: [], custom: '', skipped: true }))
    if (activeIndex < questions.length - 1) {
      setActiveIndex(current => current + 1)
    }
  }

  const handleSubmitAnswers = () => {
    const missingIndex = drafts.findIndex(draft => !isDraftComplete(draft))
    if (missingIndex >= 0) {
      setActiveIndex(missingIndex)
      setErrorMessage('请回答或跳过这个问题。')
      return
    }
    void dispatchQuestionResponse({
      action: () =>
        store.respondPendingInteraction({
          kind: 'question',
          sessionId,
          key: interaction.key,
          answers: buildQuestionAnswers(questions, drafts),
        }),
      badResponseMessage: '未能提交这份回答，请检查后重试。',
      fallbackError: '回答提交失败',
      onBusy: setSubmitting,
      onError: setErrorMessage,
    })
  }

  const handleCancelQuestion = () => {
    void dispatchQuestionResponse({
      action: () =>
        store.respondPendingInteraction({
          kind: 'question-cancel',
          sessionId,
          key: interaction.key,
        }),
      badResponseMessage: '未能取消请求，请稍后重试。',
      fallbackError: '取消问题失败',
      onBusy: setSubmitting,
      onError: setErrorMessage,
      onExpandOnFailure: () => onCollapsedChange(false),
    })
  }

  const collapsedLabel =
    questions.length > 1
      ? `第 ${String(activeIndex + 1)} / ${String(questions.length)} 题`
      : '等待回答'
  const cardClassName = collapsed ? `${styles.card} ${styles.cardCollapsed}` : styles.card

  return (
    <section
      className={cardClassName}
      aria-label={currentQuestion.question}
      data-question-key={interaction.key}
      data-collapsed={collapsed ? 'true' : 'false'}
    >
      {collapsed ? (
        <CollapsedQuestionBar
          kindLabel={collapsedLabel}
          questionText={currentQuestion.question}
          hasDraft={drafts.some(isDraftComplete)}
          submitting={submitting}
          onExpand={() => onCollapsedChange(false)}
          onCancel={handleCancelQuestion}
        />
      ) : (
        <ExpandedQuestionContent
          question={currentQuestion}
          draft={currentDraft}
          activeIndex={activeIndex}
          totalCount={questions.length}
          submitting={submitting}
          errorMessage={errorMessage}
          onCollapse={() => onCollapsedChange(true)}
          onCancel={handleCancelQuestion}
          onChoose={handleChooseOption}
          onCustomChange={nextCustom => {
            patchCurrentDraft(draft => ({
              selected: currentQuestion.multiSelect === true ? draft.selected : [],
              custom: nextCustom,
              skipped: false,
            }))
          }}
          onPrev={() => {
            setActiveIndex(current => current - 1)
            setErrorMessage(null)
          }}
          onNext={() => {
            setActiveIndex(current => current + 1)
            setErrorMessage(null)
          }}
          onSkip={handleSkipQuestion}
          onSubmit={handleSubmitAnswers}
        />
      )}
    </section>
  )
}
