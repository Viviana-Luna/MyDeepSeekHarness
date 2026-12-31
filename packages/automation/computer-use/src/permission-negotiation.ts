/**
 * 桌面 Computer Use 交互确认卡协商：构造带可信结构化预览的 `mydsh-automation-consent:` 授权问题，
 * 支持「按目标应用/区域会话授权」与「每步强制确认」两种安全模式并明示全局急停快捷键。
 * 运行在后台 Runtime，不持有持久化授权状态。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { AskUserQuestionAnswer } from '@deepseek-ai/dsh-user-questions'
import {
  sanitizeUntrustedText,
  type ComputerSessionGrantStore,
  type ComputerUseStatusPayload,
} from './policy.ts'

const CONSENT_ID_PREFIX = 'mydsh-automation-consent:'
const PREVIEW_MARKER = 'MYDSH_AUTOMATION_PREVIEW_V1:'
const EMERGENCY_STOP_HINT = '全局急停：macOS ⌘⇧Esc / Windows Ctrl+Shift+F12'
const COMPUTER_RISK_TEXT =
  '系统级桌面操控会真实驱动键鼠；操作中可随时按急停快捷键或直接移动鼠标中止。'
const ALLOW_ONCE_LABEL = '允许本次操作'
const ALLOW_SESSION_LABEL = '本次会话允许操控该目标'

function encodeComputerConsentDetail(input: {
  readonly metaLines: readonly string[]
  readonly title: string
  readonly content: string
  readonly risks: readonly string[]
}): string {
  const safeMeta = input.metaLines.map(line => sanitizeUntrustedText(line, 240, true))
  const encoded = Buffer.from(
    JSON.stringify({
      kind: 'computer-use',
      title: input.title,
      content: input.content,
      risks: input.risks,
      meta: safeMeta,
    }),
    'utf8',
  ).toString('base64url')
  return [
    ...safeMeta.map(line => `- ${line}`),
    ...(input.risks.length > 0 ? [`- 风险提示：${input.risks.join('；')}`] : []),
    '',
    '```text',
    input.content.replaceAll('```', '` ` `'),
    '```',
    '',
    `${PREVIEW_MARKER}${encoded}`,
  ].join('\n')
}

function buildConsentOptions(mustPromptEachTime: boolean) {
  const denyOption = { label: '拒绝', description: '不执行本次操作并通知 AI 停止。' }
  const onceOption = { label: ALLOW_ONCE_LABEL, description: '仅放行本次桌面操控步骤。' }
  if (mustPromptEachTime) return [onceOption, denyOption]
  return [
    onceOption,
    {
      label: ALLOW_SESSION_LABEL,
      description: '本会话内允许操控该目标应用/区域；关闭会话自动撤销。',
    },
    denyOption,
  ]
}

function mapQuestionFailure(error: unknown, safeTarget: string): Error {
  const code = (error as { code?: unknown } | null)?.code
  if (code === 'ASK_CANCELLED') {
    return new Error(`USER_REJECTED：用户取消了在「${safeTarget}」执行桌面操控的授权确认`)
  }
  if (code === 'ASK_ABORTED') {
    return new Error(`AUTOMATION_ABORTED：桌面操控授权确认已中止（目标：${safeTarget}）`)
  }
  return error instanceof Error ? error : new Error(String(error))
}

/**
 * 在执行桌面操控前校验并协商用户授权。
 * 当配置开启每步确认、动作标记为高危（`forcePerCall`）或本会话尚未授权该目标作用域时弹出确认卡。
 * @throws 用户拒绝、取消或中止授权时抛出带错误码前缀的中文错误。
 */
export async function ensureComputerActionConsent(
  ctx: Context,
  exec: ToolRunContext,
  grants: ComputerSessionGrantStore,
  input: {
    status: ComputerUseStatusPayload
    scopeKey: string
    targetLabel: string
    actionSummary: string
    forcePerCall?: boolean
  },
): Promise<'session-reused' | 'approved-once' | 'approved-session'> {
  const agent = ctx.mydshConnectionAccess.assertMainAgent(exec.agent)
  const safeTarget = sanitizeUntrustedText(input.targetLabel, 140, true)
  const mustPromptEachTime = input.status.confirmEveryAction || input.forcePerCall === true
  if (!mustPromptEachTime && grants.hasTargetGrant(agent.id, input.scopeKey)) {
    return 'session-reused'
  }

  const questionId = `${CONSENT_ID_PREFIX}computer:${encodeURIComponent(input.scopeKey)}`
  const scopeDesc = input.status.scope === 'window' ? '仅已授权单窗口' : '显示器区域'
  const detail = encodeComputerConsentDetail({
    metaLines: [`操控目标：${safeTarget}`, `操控范围：${scopeDesc}`, EMERGENCY_STOP_HINT],
    title: '即将执行的桌面操作',
    content: input.actionSummary,
    risks: [COMPUTER_RISK_TEXT],
  })

  let answer: AskUserQuestionAnswer
  try {
    answer = await ctx.userQuestions.ask({
      questions: [
        {
          id: questionId,
          header: '桌面操控授权确认',
          question: `允许 AI 在「${safeTarget}」执行：${sanitizeUntrustedText(input.actionSummary, 160, true)}？`,
          detail,
          options: buildConsentOptions(mustPromptEachTime),
        },
      ],
      agent,
      signal: exec.signal,
    })
  } catch (error) {
    throw mapQuestionFailure(error, safeTarget)
  }

  const picked = answer.answers.find(item => item.id === questionId)?.selected ?? []
  if (!mustPromptEachTime && picked.includes(ALLOW_SESSION_LABEL)) {
    grants.grantTarget(agent.id, input.scopeKey)
    return 'approved-session'
  }
  if (picked.includes(ALLOW_ONCE_LABEL)) return 'approved-once'
  throw new Error(`USER_REJECTED：用户拒绝在「${safeTarget}」执行桌面操控`)
}
