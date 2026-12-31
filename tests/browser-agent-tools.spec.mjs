/**
 * 浏览器 Agent 工具包（@mydsh/browser-automation/tools）集成测试（运行在 Vitest Node 进程）：
 * 在完整 Cordis 容器中验证 12 个浏览器工具的来源放行、确认卡、会话授权撤销、
 * 验证码人工接管、多模态截图附件、子 Agent 拦截与 ACP 桥接调用。
 * 每个用例结束后按后进先出顺序销毁 Cordis 上下文与桥接实例。
 */
import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAcpBridgeAgent } from '../packages/acp/client/lib/bridge-agent.js'
import * as BrowserTools from '../packages/automation/browser/lib/tools.js'
import { ConnectionAccess } from '../packages/connections/access/lib/index.js'
import AgentLoop from '../packages/core/agent-loop/lib/index.js'
import Agents from '../packages/core/agent/lib/index.js'
import SessionStore from '../packages/core/session-store/lib/index.js'
import SystemPrompt from '../packages/core/system-prompt/lib/index.js'
import * as ToolRegistryNative from '../packages/core/tool-registry-native/lib/index.js'
import Tools from '../packages/core/tools/lib/index.js'
import UserQuestions from '../packages/interaction/user-questions/lib/index.js'
import { LlmRuntime } from '../packages/llm/llm/lib/index.js'
import SessionData from '../packages/session/session-data-persisted/lib/index.js'
import Projections from '../packages/session/session-projection/lib/index.js'
import * as Spill from '../packages/spill/spill-policy/lib/index.js'

const ONE_PIXEL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

const EXPECTED_BROWSER_TOOLS = [
  'browser_status',
  'browser_tabs',
  'browser_navigate',
  'browser_snapshot',
  'browser_screenshot',
  'browser_click',
  'browser_type',
  'browser_press_key',
  'browser_scroll',
  'browser_select',
  'browser_wait',
  'browser_diagnostics',
]

const teardownStack = []

afterEach(async () => {
  const pending = teardownStack.splice(0).toReversed()
  await pending.reduce((chain, cleanup) => chain.then(() => cleanup()), Promise.resolve())
})

function readJsonResult(toolResult) {
  const firstBlock = Array.isArray(toolResult.content) ? toolResult.content[0] : null
  return firstBlock?.type === 'text' ? JSON.parse(firstBlock.text) : null
}

function installPluginsSequentially(ctx, entries) {
  return entries.reduce(
    (chain, entry) =>
      chain.then(() =>
        Array.isArray(entry) ? ctx.plugin(entry[0], entry[1]).await() : ctx.plugin(entry).await(),
      ),
    Promise.resolve(),
  )
}

function createAutomationBackend(options) {
  const status = {
    embedded: {
      enabled: options.embeddedEnabled ?? true,
      allowLocalhostWithoutConfirm: true,
      allowedOrigins: [],
      blockedOrigins: ['https://blocked.example.com'],
    },
    external: {
      enabled: options.externalEnabled ?? false,
      mode: options.externalMode ?? 'managed',
      executablePath: null,
      attachPort: options.attachPort ?? 9222,
      allowedOrigins: [],
      connected: false,
      targetLabel: null,
    },
    takeover: { active: false, kind: null, stepCount: 0 },
  }

  let snapshotSeq = 0
  let queuedFailure = null
  const callHistory = []

  const call = vi.fn(async (method, payload) => {
    callHistory.push({ method, payload })
    if (method === 'automation.browser.status') return status
    if (queuedFailure) {
      const error = queuedFailure
      queuedFailure = null
      throw error
    }
    if (method.endsWith('.navigate')) {
      return {
        tabId: payload.tabId ?? 'default',
        url: payload.url,
        title: '测试页',
        loading: false,
      }
    }
    if (method.endsWith('.snapshot')) {
      snapshotSeq += 1
      if (options.captchaOnFirstSnapshot && snapshotSeq === 1) {
        return {
          tabId: 'default',
          snapshotId: 'snap_1',
          url: 'https://example.com/verify',
          title: '安全验证',
          viewport: { width: 1280, height: 800 },
          elementsCount: 0,
          truncated: false,
          tree: 'URL: https://example.com/verify',
          handoff: {
            required: true,
            category: 'captcha',
            reason: '页面包含人机验证',
            url: 'https://example.com/verify',
          },
        }
      }
      return {
        tabId: 'default',
        snapshotId: `snap_${snapshotSeq}`,
        url: 'http://127.0.0.1:4173/',
        title: '本地开发页',
        viewport: { width: 1280, height: 800 },
        elementsCount: 1,
        truncated: false,
        tree: 'URL: http://127.0.0.1:4173/\n@e1 [button] "提交" (x=100, y=50)',
      }
    }
    if (method.endsWith('.screenshot')) {
      return {
        tabId: 'default',
        base64: ONE_PIXEL_PNG_BASE64,
        mediaType: 'image/png',
        width: 1,
        height: 1,
        viewportWidth: 1280,
        viewportHeight: 800,
        url: 'http://127.0.0.1:4173/',
        title: '本地开发页',
      }
    }
    return { tabId: 'default', ok: true }
  })

  return {
    status,
    callHistory,
    service: { call },
    injectNextError(error) {
      queuedFailure = error
    },
  }
}

function chooseAnswerOption(question, mode) {
  if (mode === 'deny') {
    const denyOption = question.options.find(
      opt => opt.label === '拒绝' || opt.label.includes('取消'),
    )
    return denyOption.label
  }
  if (mode === 'session') {
    const sessionOption = question.options.find(opt => opt.label.includes('本次会话'))
    return (sessionOption ?? question.options[0]).label
  }
  return question.options[0].label
}

async function createBrowserToolsHarness(options = {}) {
  const ctx = new Context()
  await installPluginsSequentially(ctx, [
    LlmRuntime,
    SessionData,
    SessionStore,
    Projections,
    SystemPrompt,
    Tools,
    ToolRegistryNative,
    Agents,
    UserQuestions,
    [AgentLoop, { agents: [] }],
  ])

  ctx.provide('spillStore', { saveText: vi.fn(async () => ({ id: 's1', uri: 'spill://s1' })) })
  await ctx.plugin(Spill, { maxInlineBytes: 50_000 }).await()

  ctx.provide('workspaceRegistry', { archivedSessionIds: [] })
  ctx.provide('sessionController', {
    inspect: async id => {
      const meta = ctx.sessions.get(id)?.header
      if (!meta) throw new Error('会话不存在')
      return { meta, events: [], inheritedEventCount: 0 }
    },
  })

  const backend = createAutomationBackend(options)
  ctx.provide('mydshAutomationSystem', backend.service)

  const storedImages = []
  ctx.provide('attachments', {
    saveImage: vi.fn(async input => {
      const ref = {
        attachmentId: `att_${storedImages.length + 1}`,
        mediaType: input.mediaType,
        bytes: input.data.byteLength,
        width: 1,
        height: 1,
        name: input.name,
      }
      storedImages.push(ref)
      return ref
    }),
  })

  const modalities = options.visionModel === false ? ['text'] : ['text', 'image']
  ctx.llm.resolveModelInfo = vi.fn(async () => ({ inputModalities: modalities }))

  await ctx.plugin(ConnectionAccess).await()

  const questionPrompts = []
  let answerMode = 'once'
  ctx.on('user-questions/request', async request => {
    questionPrompts.push(request)
    const primary = request.questions[0]
    return { answers: [{ id: primary.id, selected: [chooseAnswerOption(primary, answerMode)] }] }
  })

  const spawnAgent = (sessionId = `browser-session-${randomUUID()}`, meta = {}) =>
    ctx.agentLoop.createAgent(ctx, {
      sessionId,
      meta: { cwd: process.cwd(), ...meta },
      agentOptions: { provider: 'mock', model: 'mock-vision' },
      setup: async agentCtx => {
        await agentCtx.plugin(BrowserTools).await()
      },
    })

  const primaryHandle = await spawnAgent()
  teardownStack.push(() => ctx.fiber.dispose())

  const callTool = async (name, args = {}, caller = primaryHandle.agent) => {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: randomUUID(), name, arguments: JSON.stringify(args) }],
      agent: caller,
      signal: AbortSignal.timeout(5000),
    })
    return batch.results[0].result
  }

  return {
    ctx,
    primaryHandle,
    spawnAgent,
    questionPrompts,
    storedImages,
    setAnswerMode(nextMode) {
      answerMode = nextMode
    },
    injectNextError: backend.injectNextError,
    callTool,
  }
}

describe('@mydsh/browser-automation/tools 集成测试', () => {
  it('暴露 12 个浏览器工具，本机来源免弹窗、黑名单直拒、公网域名走确认卡并支持会话授权', async () => {
    const harness = await createBrowserToolsHarness()
    const registeredNames = harness.ctx.tools.getAll(harness.primaryHandle.agent).map(t => t.name)
    for (const expectedName of EXPECTED_BROWSER_TOOLS) {
      expect(registeredNames).toContain(expectedName)
    }

    const loopbackResult = await harness.callTool('browser_navigate', {
      url: 'http://127.0.0.1:4173/app',
    })
    expect(loopbackResult.isError).toBeFalsy()
    expect(readJsonResult(loopbackResult).authorization).toBe('auto-allowed')
    expect(harness.questionPrompts).toHaveLength(0)

    const blockedResult = await harness.callTool('browser_navigate', {
      url: 'https://blocked.example.com/secret',
    })
    expect(blockedResult.isError).toBe(true)
    expect(blockedResult.content[0].text).toContain('PERMISSION_DENIED')

    harness.setAnswerMode('session')
    const firstPublic = await harness.callTool('browser_navigate', {
      url: 'https://docs.example.org/a',
    })
    expect(firstPublic.isError).toBeFalsy()
    expect(readJsonResult(firstPublic).authorization).toBe('approved-session')
    expect(harness.questionPrompts).toHaveLength(1)
    expect(harness.questionPrompts[0].questions[0].id).toMatch(/^mydsh-automation-consent:/u)

    const secondPublic = await harness.callTool('browser_navigate', {
      url: 'https://docs.example.org/b',
    })
    expect(secondPublic.isError).toBeFalsy()
    expect(readJsonResult(secondPublic).authorization).toBe('auto-allowed')
    expect(harness.questionPrompts).toHaveLength(1)

    harness.setAnswerMode('deny')
    const rejected = await harness.callTool('browser_navigate', {
      url: 'https://other.example.net/',
    })
    expect(rejected.isError).toBe(true)
    expect(rejected.content[0].text).toContain('USER_REJECTED')
  })

  it('视觉模型返回附件图像块，纯文本模型显式报错 MODEL_NO_VISION', async () => {
    const visionHarness = await createBrowserToolsHarness({ visionModel: true })
    const imageShot = await visionHarness.callTool('browser_screenshot')
    expect(imageShot.isError).toBeFalsy()
    expect(visionHarness.storedImages).toHaveLength(1)
    expect(imageShot.content).toHaveLength(2)
    expect(imageShot.content[0].type).toBe('text')
    expect(imageShot.content[1].type).toBe('image')
    expect(imageShot.content[1].attachment.attachmentId).toBe('att_1')

    const textOnlyHarness = await createBrowserToolsHarness({ visionModel: false })
    const rejectedShot = await textOnlyHarness.callTool('browser_screenshot')
    expect(rejectedShot.isError).toBe(true)
    expect(rejectedShot.content[0].text).toContain('MODEL_NO_VISION')
  })

  it('验证码触发人工接管确认后自动重拍快照，并拒绝子 Agent 越权访问', async () => {
    const harness = await createBrowserToolsHarness({ captchaOnFirstSnapshot: true })
    harness.setAnswerMode('once')

    const snapshotResult = await harness.callTool('browser_snapshot')
    expect(snapshotResult.isError).toBeFalsy()
    expect(harness.questionPrompts).toHaveLength(1)
    expect(harness.questionPrompts[0].questions[0].header).toBe('人工接管提示')

    const parsed = readJsonResult(snapshotResult)
    expect(parsed.handoff_required).toBe(false)
    expect(parsed.snapshot_id).toBe('snap_2')

    const childAgent = await harness.spawnAgent(`sub-session-${randomUUID()}`, {
      parentSession: harness.primaryHandle.agent.id,
      origin: 'subagent',
    })
    const denied = await harness.callTool('browser_status', {}, childAgent.agent)
    expect(denied.isError).toBe(true)
    expect(denied.content[0].text).toContain('NOT_AUTHORIZED')
  })

  it('取消人工接管时不泄露原页信息，急停清空会话域名授权，并拦截未知字段', async () => {
    const harness = await createBrowserToolsHarness({ captchaOnFirstSnapshot: true })
    harness.setAnswerMode('deny')

    const canceled = await harness.callTool('browser_snapshot')
    expect(canceled.isError).toBe(true)
    expect(canceled.content[0].text).toContain('USER_REJECTED')
    expect(canceled.content[0].text).not.toContain('https://example.com/verify')

    const normalSnap = await harness.callTool('browser_snapshot')
    expect(normalSnap.isError).toBeFalsy()
    expect(readJsonResult(normalSnap).tree).toContain('<<<UNTRUSTED_WEB_PAGE>>>')

    harness.setAnswerMode('session')
    const granted = await harness.callTool('browser_navigate', {
      url: 'https://revoke.example.org/',
    })
    expect(granted.isError).toBeFalsy()
    const promptsBeforeStop = harness.questionPrompts.length

    harness.injectNextError(new Error('AUTOMATION_STOPPED：用户按下急停'))
    const aborted = await harness.callTool('browser_navigate', {
      url: 'https://revoke.example.org/step2',
    })
    expect(aborted.isError).toBe(true)
    expect(aborted.content[0].text).toContain('AUTOMATION_STOPPED')

    const reauthorized = await harness.callTool('browser_navigate', {
      url: 'https://revoke.example.org/step3',
    })
    expect(reauthorized.isError).toBeFalsy()
    expect(harness.questionPrompts.length).toBe(promptsBeforeStop + 1)

    const invalidInput = await harness.callTool('browser_status', { unexpected_flag: true })
    expect(invalidInput.isError).toBe(true)
    expect(invalidInput.content[0].text).toContain('不支持未知参数')
  })

  it('外部 ACP 桥接 Agent 截图跳过宿主视觉模型限制并输出图像附件', async () => {
    const harness = await createBrowserToolsHarness({ visionModel: false })
    const acpBridge = createAcpBridgeAgent({
      ctx: harness.ctx,
      sessionId: `acp-browser-${randomUUID()}`,
      cwd: process.cwd(),
      onInteractionAdded: () => undefined,
      onInteractionResolved: () => undefined,
    })
    teardownStack.push(() => acpBridge.dispose())
    await acpBridge.agent.ctx.plugin(BrowserTools).await()

    const shot = await harness.callTool('browser_screenshot', {}, acpBridge.agent)
    expect(shot.isError).toBeFalsy()
    expect(shot.content).toHaveLength(2)
    expect(shot.content[1].type).toBe('image')
    expect(shot.content[1].attachment.attachmentId).toBe('att_1')
  })
})
