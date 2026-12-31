/**
 * Agent 排队消息取消与接续验收模块：使用真实 Cordis/DSH Agent 驱动和可控合成模型流，
 * 覆盖停止当前回复后的清理等待、顺序接续、重复停止、取消信号隔离及退出清理，不访问网络。
 * 可被单元测试直接导入，也会被核心验收脚本复制到临时插件目录独立运行。
 */
/* oxlint-disable no-await-in-loop -- 每个验收场景需要独立初始化服务并串行等待完全释放。 */

const SCENARIOS = [
  '接续队列',
  '无排队',
  '重复停止',
  '清理期间移除队列',
  '退出时不接续',
  '保留但不自动接续',
]

function assertInvariant(condition, message) {
  if (!condition) throw new Error(message)
}

async function loadVerificationModules(load) {
  const [
    { Context },
    { default: LlmRuntime, LlmAdapter, createUserMessage },
    { SessionId },
    { default: SessionStore },
    { default: SessionData },
    { default: Projections },
    { default: SystemPrompt },
    { default: Tools },
    ToolRegistryNative,
    { default: Agents },
    { default: AgentLoop },
    { SessionCommandController },
  ] = await Promise.all([
    load('cordis'),
    load('dsh-llm'),
    load('dsh-session'),
    load('dsh-session-store'),
    load('dsh-session-data-persisted'),
    load('dsh-session-projection'),
    load('dsh-system-prompt'),
    load('dsh-tools'),
    load('dsh-tool-registry-native'),
    load('dsh-agent'),
    load('dsh-agent-loop'),
    load('dsh-api-session-controller', 'commands.js'),
  ])
  return {
    Context,
    LlmRuntime,
    LlmAdapter,
    createUserMessage,
    SessionId,
    SessionStore,
    SessionData,
    Projections,
    SystemPrompt,
    Tools,
    ToolRegistryNative,
    Agents,
    AgentLoop,
    SessionCommandController,
  }
}

function createControlledAdapter({
  LlmAdapter,
  scenario,
  started,
  cleanup,
  signals,
  settledTurns,
}) {
  return new (class extends LlmAdapter {
    async resolveModel(provider, model) {
      return { provider, id: model, name: model }
    }
    async *stream(options) {
      assertInvariant(
        settledTurns.length === signals.length,
        `${scenario}：上一轮清理通知结束前启动了模型`,
      )
      signals.push(options.signal)
      if (signals.length === 1) {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: '当前回复' }
        started.resolve()
        await new Promise(resolve => {
          if (options.signal.aborted) resolve()
          else options.signal.addEventListener('abort', resolve, { once: true })
        })
        await cleanup.promise
        throw new Error('当前回复已取消')
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: '队列已接续' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '队列已接续' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  })()
}

function applyScenarioCancellation({ scenario, agent, commands, send, firstSignal }) {
  if (scenario !== '无排队') {
    send('排队消息一')
    send('排队消息二')
  }
  if (scenario === '保留但不自动接续') {
    agent.cancel({ kind: 'user' }, { keepInbox: true })
  } else {
    commands.cancel({ sessionId: agent.id })
  }
  assertInvariant(firstSignal.aborted, `${scenario}：当前回复未立即收到取消`)
  if (scenario === '重复停止') commands.cancel({ sessionId: agent.id })
  if (scenario === '清理期间移除队列') agent.inbox.clear()
  if (scenario === '退出时不接续') {
    agent.cancel({ kind: 'disposed' }, { keepInbox: true })
    send('退出期间迟到的消息')
  }
}

function assertScenarioOutcome({ scenario, agent, signals, settledTurns }) {
  const resumed = scenario === '接续队列' || scenario === '重复停止'
  const expectedCalls = resumed ? 3 : 1
  assertInvariant(
    signals.length === expectedCalls,
    `${scenario}：模型调用数量异常 ${signals.length}`,
  )
  const snapshot = agent.session.snapshotEvents()
  const endings = snapshot
    .filter(event => event.type === 'turn/end')
    .map(event => event.data.reason.kind)
  assertInvariant(
    settledTurns.length === endings.length,
    `${scenario}：取消或完成时遗漏轮次清理通知`,
  )
  assertInvariant(
    endings.join(',') === (resumed ? 'aborted,completed,completed' : 'aborted'),
    `${scenario}：取消影响了后续轮次`,
  )
  if (resumed) {
    const isolatedSignals =
      signals[1] !== signals[0] && signals.slice(1).every(signal => !signal.aborted)
    assertInvariant(isolatedSignals, '后续回复复用了取消信号')
    const texts = snapshot
      .filter(event => event.type === 'user/message')
      .flatMap(event => event.data.content)
      .filter(block => block.type === 'text')
      .map(block => block.text)
    assertInvariant(texts.join(',') === '当前消息,排队消息一,排队消息二', '排队消息顺序变化或丢失')
    assertInvariant(agent.inbox.nextTurn.length === 0, '完成后队列没有清空')
  }
  if (scenario === '保留但不自动接续') {
    assertInvariant(agent.inbox.nextTurn.length === 2, '保留队列的原有语义改变')
  }
}

async function runSingleScenario(mods, scenario) {
  const ctx = new mods.Context()
  const started = Promise.withResolvers()
  const cleanup = Promise.withResolvers()
  const signals = []
  const settledTurns = []
  const basePlugins = [
    mods.LlmRuntime,
    mods.SessionData,
    mods.SessionStore,
    mods.Projections,
    mods.SystemPrompt,
    mods.Tools,
    mods.ToolRegistryNative,
    mods.Agents,
  ]
  try {
    for (const plugin of basePlugins) await ctx.plugin(plugin)
    await ctx.plugin(mods.AgentLoop, { agents: [] })
    ctx.on('agent/turn-settled', async ({ turn }) => {
      await new Promise(resolve => setTimeout(resolve, 5))
      settledTurns.push(turn)
    })
    ctx.llm.registerAdapter(
      ['mydsh-queue-check'],
      createControlledAdapter({
        LlmAdapter: mods.LlmAdapter,
        scenario,
        started,
        cleanup,
        signals,
        settledTurns,
      }),
    )
    const agent = await ctx.agentLoop.create(mods.SessionId(`队列验收-${scenario}`), {
      provider: 'mydsh-queue-check',
      model: 'local',
    })
    const commands = new mods.SessionCommandController(ctx, undefined, '')
    const send = text =>
      agent.followup(
        mods.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }),
      )
    send('当前消息')
    await started.promise
    applyScenarioCancellation({
      scenario,
      agent,
      commands,
      send,
      firstSignal: signals[0],
    })
    await Promise.resolve()
    assertInvariant(signals.length === 1, `${scenario}：旧回复完成清理前启动了新回复`)
    cleanup.resolve()
    await agent.whenIdle()
    assertScenarioOutcome({ scenario, agent, signals, settledTurns })
  } finally {
    cleanup.resolve()
    await ctx.fiber.dispose()
  }
}

/**
 * 使用真实 Agent 驱动和可控模型流执行 6 项取消与排队接续场景验收，不访问网络或用户数据。
 * @param {(name: string, file?: string) => Promise<any>} load 运行时模块加载器，支持源码或归档路径解析。
 * @returns {Promise<string[]>} 已通过的全部场景名称列表。
 */
export async function verifyQueuedCancellation(load) {
  const mods = await loadVerificationModules(load)
  for (const scenario of SCENARIOS) {
    await runSingleScenario(mods, scenario)
  }
  return [...SCENARIOS]
}
