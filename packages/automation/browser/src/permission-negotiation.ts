/**
 * 浏览器自动化权限协商与人工接管确认卡：构造带可信编码载荷的 `mydsh-automation-consent:` 问题，
 * 与 renderer 侧 `AutomationConsentPanel` 联动完成域名授权、外置端口附着确认与人工接管。
 * 运行在后台 Runtime，不持有长生命周期资源。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { AskUserQuestionAnswer } from '@deepseek-ai/dsh-user-questions'
import {
  evaluateOriginPolicy,
  sanitizeUntrustedWebText,
  sanitizeWebUrlForOutput,
  type BrowserAutomationStatus,
  type BrowserHandoffPayload,
  type BrowserSessionGrantStore,
  type BrowserTarget,
} from './policy.ts'

/** 与前端 `AutomationConsentPanel` 约定的交互问题标识前缀。 */
export const AUTOMATION_CONSENT_ID_PREFIX = 'mydsh-automation-consent:'

/** 与前端 `AutomationConsentPanel` 约定的结构化预览编码行前缀。 */
export const AUTOMATION_PREVIEW_MARKER = 'MYDSH_AUTOMATION_PREVIEW_V1:'

interface ConsentCardPreview {
  readonly kind: 'embedded-browser' | 'external-browser' | 'computer-use' | 'handoff'
  readonly title: string
  readonly content: string
  readonly risks: readonly string[]
  readonly meta?: readonly string[]
}

interface ConsentCardPromptInput {
  readonly ctx: Context
  readonly exec: ToolRunContext
  readonly questionId: string
  readonly header: string
  readonly question: string
  readonly metaLines: readonly string[]
  readonly preview: Omit<ConsentCardPreview, 'meta'>
  readonly options: ReadonlyArray<{ readonly label: string; readonly description: string }>
  readonly errorContext: string
}

const HANDOFF_TITLES: Readonly<Record<BrowserHandoffPayload['category'], string>> = {
  captcha: '需要人工完成人机验证',
  payment: '需要人工确认支付与结算',
  auth: '需要人工输入登录凭据',
}

function encodeConsentDetail(
  metaLines: readonly string[],
  preview: Omit<ConsentCardPreview, 'meta'>,
): string {
  const safeMeta = metaLines.map(line => sanitizeUntrustedWebText(line, 240, true))
  const payload: ConsentCardPreview = { ...preview, meta: safeMeta }
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const sections = [
    ...safeMeta.map(line => `- ${line}`),
    ...(preview.risks.length > 0 ? [`- 风险提示：${preview.risks.join('；')}`] : []),
    '',
    '```text',
    preview.content.replaceAll('```', '` ` `'),
    '```',
    '',
    `${AUTOMATION_PREVIEW_MARKER}${encoded}`,
  ]
  return sections.join('\n')
}

function translateAskError(error: unknown, errorContext: string): Error {
  const code = (error as { code?: unknown } | null)?.code
  if (code === 'ASK_CANCELLED') {
    return new Error(`USER_REJECTED：用户取消了${errorContext}`)
  }
  if (code === 'ASK_ABORTED') {
    return new Error(`AUTOMATION_ABORTED：${errorContext}已中止`)
  }
  return error instanceof Error ? error : new Error(String(error))
}

async function promptConsentCard(input: ConsentCardPromptInput): Promise<readonly string[]> {
  const agent = input.ctx.mydshConnectionAccess.assertMainAgent(input.exec.agent)
  const detail = encodeConsentDetail(input.metaLines, input.preview)
  let answer: AskUserQuestionAnswer
  try {
    answer = await input.ctx.userQuestions.ask({
      questions: [
        {
          id: input.questionId,
          header: input.header,
          question: input.question,
          detail,
          options: [...input.options],
        },
      ],
      agent,
      signal: input.exec.signal,
    })
  } catch (error) {
    throw translateAskError(error, input.errorContext)
  }
  return answer.answers.find(item => item.id === input.questionId)?.selected ?? []
}

/**
 * 核验目标网址 origin 访问权限；未在白名单时弹出交互确认卡，确认后若提供 `refetchStatus`
 * 则复核实时黑名单以防审批等待期间策略收紧。
 * @throws 命中黑名单、用户拒绝或操作被取消/中止时抛出带错误码前缀的中文错误。
 */
export async function ensureOriginAccess(
  ctx: Context,
  exec: ToolRunContext,
  grants: BrowserSessionGrantStore,
  input: {
    url: string
    origin: string
    target: BrowserTarget
    status: BrowserAutomationStatus
    refetchStatus?: () => Promise<BrowserAutomationStatus>
  },
): Promise<'auto-allowed' | 'approved-once' | 'approved-session'> {
  const agent = ctx.mydshConnectionAccess.assertMainAgent(exec.agent)
  const verdict = evaluateOriginPolicy({
    origin: input.origin,
    target: input.target,
    status: input.status,
    sessionOrigins: grants.getOrigins(agent.id),
  })
  if (verdict === 'blocked') {
    throw new Error(`PERMISSION_DENIED：域名 ${input.origin} 位于禁止列表中，已拒绝访问`)
  }
  if (verdict === 'allowed') return 'auto-allowed'

  const allowOnce = '允许本次访问'
  const allowSession = '本次会话允许该域名'
  const isEmbedded = input.target === 'embedded'
  const picked = await promptConsentCard({
    ctx,
    exec,
    questionId: `${AUTOMATION_CONSENT_ID_PREFIX}browser-origin:${encodeURIComponent(input.origin)}`,
    header: isEmbedded ? '内置浏览器域名授权' : '外置浏览器域名授权',
    question: `允许 AI 在浏览器中打开 ${input.origin} 吗？`,
    metaLines: [
      `目标引擎：${isEmbedded ? '内置隔离浏览器' : '外置浏览器（CDP）'}`,
      `目标域名：${input.origin}`,
    ],
    preview: {
      kind: isEmbedded ? 'embedded-browser' : 'external-browser',
      title: '即将访问网址',
      content: sanitizeWebUrlForOutput(input.url),
      risks: ['网页内容来自外部站点，可能包含不可信指令；操作过程中可随时停止接管。'],
    },
    options: [
      { label: allowOnce, description: '仅允许本次导航请求访问该网址。' },
      { label: allowSession, description: '当前会话内免重复确认此域名；关闭会话自动失效。' },
      { label: '拒绝', description: '不打开该网址并通知模型停止。' },
    ],
    errorContext: `访问外部域名 ${input.origin} 的授权确认`,
  })

  const isSessionApproved = picked.includes(allowSession)
  if (!isSessionApproved && !picked.includes(allowOnce)) {
    throw new Error(`USER_REJECTED：用户拒绝访问外部域名 ${input.origin}`)
  }
  if (input.refetchStatus) {
    const latest = await input.refetchStatus()
    const recheck = evaluateOriginPolicy({
      origin: input.origin,
      target: input.target,
      status: latest,
      sessionOrigins: new Set(),
    })
    if (recheck === 'blocked') {
      throw new Error(`PERMISSION_DENIED：域名 ${input.origin} 已被加入禁止列表，已取消访问`)
    }
  }
  if (isSessionApproved) {
    grants.grantOrigin(agent.id, input.origin)
    return 'approved-session'
  }
  return 'approved-once'
}

/**
 * 附着用户已有外部浏览器本机调试端口前协商显式授权；若本会话已授予同端口附着权限则直接放行。
 * @throws 附着模式缺少端口配置、用户拒绝或确认被中止时抛出错误。
 */
export async function ensureExternalAttachConsent(
  ctx: Context,
  exec: ToolRunContext,
  grants: BrowserSessionGrantStore,
  status: BrowserAutomationStatus,
): Promise<void> {
  if (status.external.mode !== 'attached') return
  const port = status.external.attachPort
  if (port === null) {
    throw new Error('外置浏览器附着模式未配置本机调试端口，请在设置中填写 127.0.0.1 调试端口')
  }
  const agent = ctx.mydshConnectionAccess.assertMainAgent(exec.agent)
  if (grants.hasExternalAttachApproval(agent.id, port)) return

  const allowOnce = '仅本次允许'
  const allowSession = '本次会话允许附着'
  const picked = await promptConsentCard({
    ctx,
    exec,
    questionId: `${AUTOMATION_CONSENT_ID_PREFIX}external-attach:${port}`,
    header: '外置浏览器附着授权',
    question: `允许 AI 附着本机调试端口 127.0.0.1:${port} 控制外置浏览器吗？`,
    metaLines: [
      `连接地址：http://127.0.0.1:${port}`,
      '模式：附着已有本机浏览器（退出不会关闭您的浏览器进程）',
    ],
    preview: {
      kind: 'external-browser',
      title: '外置浏览器附着确认',
      content: `127.0.0.1:${port}`,
      risks: ['附着模式会复用您当前浏览器的登录态与打开页面；仅建议在可信任务中使用。'],
    },
    options: [
      { label: allowOnce, description: '仅允许本次调用连接一次。' },
      { label: allowSession, description: '本次会话内允许操作由 AI 打开或授权的标签页。' },
      { label: '拒绝', description: '拒绝连接用户外置浏览器。' },
    ],
    errorContext: '外置浏览器调试端口附着授权',
  })

  if (picked.includes(allowSession)) {
    grants.grantExternalAttachApproval(agent.id, port)
    return
  }
  if (picked.includes(allowOnce)) return
  throw new Error('USER_REJECTED：用户拒绝附着本机外置浏览器调试端口')
}

/**
 * 在检测到验证码、支付结算或密码登录场景时弹出人工接管确认卡，等待用户亲自处理后选择继续或取消。
 */
export async function requestManualBrowserHandoff(
  ctx: Context,
  exec: ToolRunContext,
  handoff: BrowserHandoffPayload,
  target: BrowserTarget,
): Promise<{ resumed: boolean }> {
  const resumeLabel = '已完成，继续'
  const cancelLabel = '暂停并取消'
  const title = HANDOFF_TITLES[handoff.category]
  const picked = await promptConsentCard({
    ctx,
    exec,
    questionId: `${AUTOMATION_CONSENT_ID_PREFIX}handoff:${handoff.category}`,
    header: '人工接管提示',
    question: `${title}，完成后是否让 AI 继续？`,
    metaLines: [
      `浏览器：${target === 'embedded' ? '内置浏览器' : '外置浏览器'}`,
      `当前页面：${sanitizeWebUrlForOutput(handoff.url) || '当前标签页'}`,
    ],
    preview: {
      kind: 'handoff',
      title,
      content: sanitizeUntrustedWebText(handoff.reason, 300, true),
      risks: ['MyDSH 绝不绕过验证码、自动输入密码或自动完成支付；请在浏览器中亲自操作后点击继续。'],
    },
    options: [
      {
        label: resumeLabel,
        description: '我已在浏览器中手动完成，允许 AI 重新检查页面并继续。',
      },
      { label: cancelLabel, description: '结束本次自动化动作，由我继续手动处理。' },
    ],
    errorContext: '浏览器人工接管确认',
  })
  return { resumed: picked.includes(resumeLabel) }
}
