/**
 * Computer Use Agent 工具包（@mydsh/computer-use/tools）集成测试（运行在 Vitest Node 进程）：
 * 在完整 Cordis 容器中验证 8 个桌面操控工具的按应用会话授权、每步确认模式、
 * 跨应用 capture_id 校验、高危快捷键二次确认、急停撤销、纯文本模型拦截、子 Agent 阻断与 ACP 桥接。
 * 每个用例结束后在 afterEach 中逆序清理 Cordis 容器与 ACP 桥接。
 */
import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAcpBridgeAgent } from '../packages/acp/client/lib/bridge-agent.js'
import * as ComputerTools from '../packages/automation/computer-use/lib/tools.js'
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

const EXPECTED_TOOL_NAMES = [
  'computer_status',
  'computer_screenshot',
  'computer_focus_window',
  'computer_click',
  'computer_drag',
  'computer_scroll',
  'computer_type',
  'computer_key',
]

const teardownStack = []

afterEach(async () => {
  const pending = teardownStack.splice(0).toReversed()
  await pending.reduce((chain, cleanup) => chain.then(() => cleanup()), Promise.resolve())
})

function extractJsonText(result) {
  const first = Array.isArray(result.content) ? result.content[0] : null
  return first?.type === 'text' ? JSON.parse(first.text) : null
}

function registerPluginsSequentially(ctx, entries) {
  return entries.reduce(
    (chain, entry) =>
      chain.then(() =>
        Array.isArray(entry) ? ctx.plugin(entry[0], entry[1]).await() : ctx.plugin(entry).await(),
      ),
    Promise.resolve(),
  )
}

function buildDesktopStatusPayload(options) {
  return {
    permissions: {
      platform: 'darwin',
      supported: true,
      nativeLoaded: true,
      accessibility: true,
      screenRecording: true,
    },
    scope: options.scope ?? 'window',
    confirmEveryAction: options.confirmEveryAction ?? false,
    maxImageLongEdge: 1280,
    displays: [
      {
        id: 1,
        label: '内置显示器',
        bounds: { x: 0, y: 0, width: 1440, height: 900 },
        scaleFactor: 2,
        primary: true,
      },
    ],
    windows: [
      {
        windowId: 10,
        pid: 1000,
        appName: 'Notes',
        bundleId: 'com.apple.Notes',
        title: '备忘录',
        bounds: { x: 100, y: 100, width: 600, height: 400 },
        isFrontmost: true,
      },
      {
        windowId: 20,
        pid: 2000,
        appName: 'Calculator',
        bundleId: 'com.apple.calculator',
        title: '计算器',
        bounds: { x: 200, y: 120, width: 320, height: 460 },
        isFrontmost: false,
      },
    ],
  }
}

function selectQuestionLabel(question, mode) {
  if (mode === 'deny') return '拒绝'
  if (mode === 'session') {
    const sessionOpt = question.options.find(item => item.label.includes('本次会话'))
    return (sessionOpt ?? question.options[0]).label
  }
  return question.options[0].label
}

async function createComputerToolsHarness(options = {}) {
  const ctx = new Context()
  await registerPluginsSequentially(ctx, [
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

  const statusPayload = buildDesktopStatusPayload(options)
  let pendingError = null

  ctx.provide('mydshAutomationSystem', {
    call: vi.fn(async (method, payload) => {
      if (method === 'automation.computer.status') return statusPayload
      if (pendingError) {
        const err = pendingError
        pendingError = null
        throw err
      }
      if (method === 'automation.computer.screenshot') {
        const win =
          statusPayload.windows.find(item => item.windowId === payload.windowId) ??
          statusPayload.windows[0]
        return {
          captureId: `cap_${win.windowId}`,
          base64: ONE_PIXEL_PNG_BASE64,
          mediaType: 'image/png',
          width: 600,
          height: 400,
          displayId: 1,
          scope: 'window',
          logicalOrigin: { x: 100, y: 100 },
          logicalSize: { width: 600, height: 400 },
          window: {
            windowId: win.windowId,
            pid: win.pid,
            appName: win.appName,
            title: win.title,
          },
        }
      }
      if (method === 'automation.computer.focus_window') {
        const win = statusPayload.windows.find(
          item => item.windowId === payload.windowId || item.pid === payload.pid,
        )
        return { ok: true, window: win }
      }
      return { ok: true }
    }),
  })

  const savedImages = []
  ctx.provide('attachments', {
    saveImage: vi.fn(async input => {
      const ref = {
        attachmentId: `cu_att_${savedImages.length + 1}`,
        mediaType: input.mediaType,
        bytes: input.data.byteLength,
        width: 600,
        height: 400,
        name: input.name,
      }
      savedImages.push(ref)
      return ref
    }),
  })

  const modalities = options.visionModel === false ? ['text'] : ['text', 'image']
  ctx.llm.resolveModelInfo = vi.fn(async () => ({ inputModalities: modalities }))

  await ctx.plugin(ConnectionAccess).await()

  const promptLog = []
  let answerMode = 'session'
  ctx.on('user-questions/request', async request => {
    promptLog.push(request)
    const primary = request.questions[0]
    return { answers: [{ id: primary.id, selected: [selectQuestionLabel(primary, answerMode)] }] }
  })

  const spawnAgent = (sessionId = `cu-session-${randomUUID()}`, meta = {}) =>
    ctx.agentLoop.createAgent(ctx, {
      sessionId,
      meta: { cwd: process.cwd(), ...meta },
      agentOptions: { provider: 'mock', model: 'mock-vision' },
      setup: async agentCtx => {
        await agentCtx.plugin(ComputerTools).await()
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
    promptLog,
    savedImages,
    setAnswerMode(nextMode) {
      answerMode = nextMode
    },
    injectNextError(error) {
      pendingError = error
    },
    callTool,
  }
}

describe('@mydsh/computer-use/tools 集成测试', () => {
  it('暴露 8 个工具，支持按应用会话授权、切换应用重新弹窗与每步确认模式', async () => {
    const harness = await createComputerToolsHarness({ confirmEveryAction: false })
    const toolNames = harness.ctx.tools.getAll(harness.primaryHandle.agent).map(tool => tool.name)
    for (const expected of EXPECTED_TOOL_NAMES) {
      expect(toolNames).toContain(expected)
    }

    harness.setAnswerMode('session')
    const shot = await harness.callTool('computer_screenshot', { window_id: 10 })
    expect(shot.isError).toBeFalsy()
    expect(harness.promptLog).toHaveLength(1)
    expect(shot.content).toHaveLength(2)
    expect(shot.content[1].type).toBe('image')
    expect(shot.content[1].attachment.attachmentId).toBe('cu_att_1')

    const reusedClick = await harness.callTool('computer_click', {
      capture_id: 'cap_10',
      x: 50,
      y: 40,
    })
    expect(reusedClick.isError).toBeFalsy()
    expect(extractJsonText(reusedClick).authorization).toBe('session-reused')
    expect(harness.promptLog).toHaveLength(1)

    const switchedFocus = await harness.callTool('computer_focus_window', { window_id: 20 })
    expect(switchedFocus.isError).toBeFalsy()
    expect(harness.promptLog).toHaveLength(2)

    const perStepHarness = await createComputerToolsHarness({ confirmEveryAction: true })
    perStepHarness.setAnswerMode('once')
    await perStepHarness.callTool('computer_type', { text: '你好世界' })
    await perStepHarness.callTool('computer_key', { key: 'Enter' })
    expect(perStepHarness.promptLog).toHaveLength(2)
    expect(perStepHarness.promptLog[0].questions[0].options).toHaveLength(2)
  })

  it('纯文本模型拒绝截图并提示 MODEL_NO_VISION，同时拦截子 Agent 调用', async () => {
    const harness = await createComputerToolsHarness({ visionModel: false })
    const rejectedShot = await harness.callTool('computer_screenshot', { window_id: 10 })
    expect(rejectedShot.isError).toBe(true)
    expect(rejectedShot.content[0].text).toContain('MODEL_NO_VISION')

    const child = await harness.spawnAgent(`cu-sub-${randomUUID()}`, {
      parentSession: harness.primaryHandle.agent.id,
      origin: 'subagent',
    })
    const denied = await harness.callTool('computer_status', {}, child.agent)
    expect(denied.isError).toBe(true)
    expect(denied.content[0].text).toContain('NOT_AUTHORIZED')
  })

  it('拦截跨应用 capture_id、window_id/pid 冲突、高危组合键与未知参数，急停后撤销授权', async () => {
    const harness = await createComputerToolsHarness({ confirmEveryAction: false })
    harness.setAnswerMode('once')
    const calcShot = await harness.callTool('computer_screenshot', { window_id: 20 })
    expect(calcShot.isError).toBeFalsy()
    expect(harness.promptLog).toHaveLength(1)

    harness.setAnswerMode('session')
    await harness.callTool('computer_focus_window', { window_id: 10 })
    expect(harness.promptLog).toHaveLength(2)

    harness.setAnswerMode('deny')
    const crossAppClick = await harness.callTool('computer_click', {
      capture_id: 'cap_20',
      x: 50,
      y: 40,
    })
    expect(crossAppClick.isError).toBe(true)
    expect(crossAppClick.content[0].text).toContain('USER_REJECTED')
    expect(harness.promptLog).toHaveLength(3)

    const conflictRes = await harness.callTool('computer_focus_window', {
      window_id: 10,
      pid: 2000,
    })
    expect(conflictRes.isError).toBe(true)
    expect(conflictRes.content[0].text).toContain('参数冲突')

    harness.setAnswerMode('once')
    const quitCombo = await harness.callTool('computer_key', { key: 'Q', modifiers: ['Command'] })
    expect(quitCombo.isError).toBeFalsy()
    const comboQuestion = harness.promptLog.at(-1).questions[0]
    expect(comboQuestion.detail).toContain('Command+Q')
    expect(comboQuestion.options).toHaveLength(2)

    harness.injectNextError(new Error('AUTOMATION_STOPPED：急停触发'))
    await harness.callTool('computer_type', { text: 'abc' })
    const promptsBeforeRetry = harness.promptLog.length

    harness.setAnswerMode('once')
    await harness.callTool('computer_type', { text: 'after-stop' })
    expect(harness.promptLog.length).toBe(promptsBeforeRetry + 1)

    const unknownField = await harness.callTool('computer_status', { bad_field: 1 })
    expect(unknownField.isError).toBe(true)
    expect(unknownField.content[0].text).toContain('不支持未知参数')
  })

  it('外部 ACP 桥接 Agent 可通过交互回调授权并连续执行截图与点击', async () => {
    const harness = await createComputerToolsHarness({
      visionModel: false,
      confirmEveryAction: false,
    })
    let observedInteractionId = null
    const bridge = createAcpBridgeAgent({
      ctx: harness.ctx,
      sessionId: `acp-cu-${randomUUID()}`,
      cwd: process.cwd(),
      onInteractionAdded: interaction => {
        observedInteractionId = interaction.interactionId
        const question = interaction.questions[0]
        const sessionChoice = question.options.find(opt => opt.label.includes('本次会话'))
        bridge.respondInteraction(interaction.interactionId, false, [
          { id: question.id, selected: [sessionChoice.label], customText: null },
        ])
      },
      onInteractionResolved: () => undefined,
    })
    teardownStack.push(() => bridge.dispose())
    await bridge.agent.ctx.plugin(ComputerTools).await()

    const shot = await harness.callTool('computer_screenshot', { window_id: 10 }, bridge.agent)
    expect(observedInteractionId).not.toBeNull()
    expect(shot.isError).toBeFalsy()
    expect(shot.content).toHaveLength(2)
    expect(shot.content[1].type).toBe('image')
    expect(shot.content[1].attachment.attachmentId).toBe('cu_att_1')

    const followUpClick = await harness.callTool(
      'computer_click',
      { capture_id: 'cap_10', x: 50, y: 40 },
      bridge.agent,
    )
    expect(followUpClick.isError).toBeFalsy()
    expect(extractJsonText(followUpClick).authorization).toBe('session-reused')
  })
})
