/**
 * 执行计划识别与摘要解析：将待处理提问中的计划审阅意图、历史 `exit_plan_mode` 工具参数
 * 及 Markdown 计划正文转换为界面可直接消费的结构化对象。
 * 运行在 renderer；纯函数模块，不持有状态或外部依赖。
 */
import type { DesktopPendingInteraction } from '../../../../shared/session-live.ts'
import type { ConversationToolItem } from '../../../../shared/session-projection.ts'

const MAX_PLAN_OPTIONS = 2
const MAX_SUMMARY_LENGTH = 600
const MAX_PLAN_TEXT_LENGTH = 256 * 1024

/** 校验通过后的待审计划描述。 */
export interface PlanReviewDescriptor {
  readonly id: string
  readonly text: string
  readonly approve: string
  readonly documentId: string
}

/** 从计划正文提取的标题与纯文本摘要。 */
export interface PlanDocumentSummary {
  readonly title: string
  readonly summary: string
}

function cleanMarkdownLine(rawLine: string): string {
  return rawLine
    .replace(/^\s*(?:#{1,6}\s+|[-*>]\s+|\d+\.\s+)/u, '')
    .replace(/[*_`~]/gu, '')
    .trim()
}

/**
 * 识别核心发出的计划审阅交互；普通提问或字段不完整的协议返回 `null`，交由通用问答面板处理。
 */
export function planReviewOf(interaction: DesktopPendingInteraction): PlanReviewDescriptor | null {
  if (interaction.kind !== 'question' || interaction.questions.length !== 1) return null
  const question = interaction.questions[0]
  if (question === undefined) return null

  const intent = question.intent
  if (intent?.kind !== 'plan-review') return null
  if (question.detail === undefined || question.detail.trim() === '') return null
  if (question.multiSelect === true) return null

  const options = question.options
  if (options === undefined || options.length === 0 || options.length > MAX_PLAN_OPTIONS) {
    return null
  }
  const hasApproveOption = options.some(option => option.label === intent.approve)
  if (!hasApproveOption) return null

  return {
    id: question.id,
    text: question.detail,
    approve: intent.approve,
    documentId: intent.callId ?? interaction.key,
  }
}

/** 从计划 Markdown 提取首行标题与前若干段纯文本摘要，忽略围栏代码块和链接地址。 */
export function planSummary(markdown: string): PlanDocumentSummary {
  const withoutFences = markdown.replace(/```[\s\S]*?```/gu, '')
  const plainText = withoutFences.replace(/!?\[([^\]]*)\]\([^)]*\)/gu, '$1')
  const lines = plainText
    .split(/\r?\n/u)
    .map(cleanMarkdownLine)
    .filter(line => line.length > 0)

  return {
    title: lines[0] ?? '执行计划',
    summary: lines.slice(1, 5).join(' ').slice(0, MAX_SUMMARY_LENGTH),
  }
}

/**
 * 从会话投影的 `exit_plan_mode` 工具调用参数中提取完整计划正文，
 * 使刷新后仍可重新打开历史计划；超长或损坏的 JSON 返回 `null`。
 */
export function planFromTool(item: ConversationToolItem): string | null {
  if (item.name !== 'exit_plan_mode' || item.argumentsText === null) return null
  try {
    const parsed: unknown = JSON.parse(item.argumentsText)
    if (typeof parsed !== 'object' || parsed === null || !('plan' in parsed)) return null
    const rawPlan = parsed.plan
    if (typeof rawPlan !== 'string') return null
    if (rawPlan.trim() === '' || rawPlan.length > MAX_PLAN_TEXT_LENGTH) return null
    return rawPlan
  } catch {
    return null
  }
}
