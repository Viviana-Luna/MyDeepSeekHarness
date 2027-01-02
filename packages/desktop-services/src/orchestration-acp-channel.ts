/**
 * 双向编排通道 B（ACP 主代理 → 原生子代理）：
 * 复用 `@mydsh/cli-bridge` + `mcp-bridge` 的 `subagents` 受控能力域，
 * 向外部 ACP 引擎开放只读选项查询、原生子代理派生、状态/等待结果、追问发消息与中止能力，
 * 并通过深度/并发/超时护栏与父会话销毁级联回收防止循环套娃和孤儿会话。
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { OrchestrationSettings } from '../../../src/shared/multi-agent.ts'
import type {
  ActiveOrchestratedRunHandle,
  OrchestrationRunTracker,
  OrchestrationSettingsStore,
} from './orchestration-store.ts'

interface RuntimeAgentLike {
  readonly id: unknown
  readonly session: {
    readonly header: { readonly id: unknown; readonly cwd?: string | undefined }
    readonly events?: readonly { readonly type?: string; readonly data?: unknown }[]
    snapshotEvents?(): readonly { readonly type?: string; readonly data?: unknown }[]
    ownEvents?(): readonly { readonly type?: string; readonly data?: unknown }[]
  }
  send(input: string): void
  followup(input: string): void
  cancel(cause?: { readonly kind: 'user' | 'parent' | 'disposed' }): void
  whenIdle(): Promise<void>
}

interface RuntimeAgentHandleLike {
  readonly agent: RuntimeAgentLike
  dispose(): Promise<void>
}

interface LiveNativeChildEntry {
  readonly runId: string
  readonly parentSessionId: string
  readonly handle: RuntimeAgentHandleLike
  readonly runHandle: ActiveOrchestratedRunHandle
  readonly settled: Promise<void>
  outputBuffer: string
}

/** 通道 B 依赖集合。 */
export interface AcpToNativeChannelDeps {
  readonly ctx: Context
  readonly settingsStore: OrchestrationSettingsStore
  readonly tracker: OrchestrationRunTracker
}

interface PresetInfoView {
  readonly id: string
  readonly name?: string | undefined
  readonly description?: string | undefined
}

interface LlmRuntimeView {
  listProviders(): ReadonlyArray<{ readonly id: string; readonly name?: string }>
  listModels(
    providerId: string,
  ): Promise<ReadonlyArray<{ readonly id: string; readonly name?: string }>>
}

interface CliBridgeToolRegistrar {
  registerTool(tool: unknown): () => void
}

interface ChildAgentOptionsLike {
  readonly provider?: string | undefined
  readonly model?: string | undefined
  readonly subagentDepth: number
}

interface McpToolExecContext {
  readonly agent: RuntimeAgentLike
}

async function listNativeOptions(ctx: Context): Promise<{
  readonly presets: readonly PresetInfoView[]
  readonly models: ReadonlyArray<{ readonly provider: string; readonly model: string }>
}> {
  const presetsSvc = ctx.get('agentPresets' as never) as
    { list?: () => readonly PresetInfoView[] } | undefined
  const presets = typeof presetsSvc?.list === 'function' ? [...presetsSvc.list()] : []
  const llm = ctx.get('llm' as never) as LlmRuntimeView | undefined
  const models: Array<{ readonly provider: string; readonly model: string }> = []
  if (llm && typeof llm.listProviders === 'function') {
    for (const provider of llm.listProviders().slice(0, 12)) {
      // oxlint-disable-next-line no-await-in-loop -- 串行读取避免瞬时并发探测多个模型提供方。
      const listed = await llm.listModels(provider.id).catch(() => [])
      for (const model of listed.slice(0, 16)) {
        models.push({ provider: provider.id, model: model.id })
      }
    }
  }
  return { presets, models }
}

function buildChildAgentOptions(
  ctx: Context,
  settings: OrchestrationSettings,
  requested: { provider?: string; model?: string },
  depth: number,
): ChildAgentOptionsLike {
  const defaults = ctx.get('agentDefaultModel' as never) as
    { currentSelection?: () => { provider?: string; model?: string } } | undefined
  const fallback = defaults?.currentSelection?.() ?? {}
  const provider = requested.provider?.trim() || settings.defaultNativeProvider || fallback.provider
  const model = requested.model?.trim() || settings.defaultNativeModel || fallback.model
  return {
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    subagentDepth: depth,
  }
}

function readAgentSessionEvents(
  agent: RuntimeAgentLike,
): readonly { readonly type?: string; readonly data?: unknown }[] {
  if (typeof agent.session.snapshotEvents === 'function') {
    try {
      return agent.session.snapshotEvents()
    } catch {
      // 回退到其他读取途径。
    }
  }
  if (typeof agent.session.ownEvents === 'function') {
    try {
      return agent.session.ownEvents()
    } catch {
      // 回退到静态数组。
    }
  }
  return agent.session.events ?? []
}

function collectAssistantText(agent: RuntimeAgentLike): string {
  const chunks: string[] = []
  for (const event of readAgentSessionEvents(agent)) {
    const data = event.data as
      { role?: string; content?: unknown; message?: { content?: unknown } } | undefined
    let content: unknown
    if (event.type === 'assistant/message') {
      content = data?.message?.content ?? data?.content
    } else if (event.type === 'message' && data?.role === 'assistant') {
      content = data.content
    } else {
      continue
    }
    if (typeof content === 'string') chunks.push(content)
    else if (Array.isArray(content)) {
      for (const block of content as Array<{ type?: string; text?: string }>) {
        if (block?.type === 'text' && typeof block.text === 'string') chunks.push(block.text)
      }
    }
  }
  return chunks.join('\n\n').trim()
}

function stringifyToolArguments(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw.slice(0, 240)
  if (raw === undefined) return undefined
  return JSON.stringify(raw).slice(0, 240)
}

function forwardAssistantContentBlocks(
  content: unknown,
  runHandle: ActiveOrchestratedRunHandle,
): void {
  const chunks: string[] = []
  if (typeof content === 'string') {
    chunks.push(content)
  } else if (Array.isArray(content)) {
    for (const block of content as Array<{
      type?: string
      text?: string
      thinking?: string
      reasoning?: string
    }>) {
      const thought =
        block?.type === 'thinking' || block?.type === 'reasoning'
          ? (block.thinking ?? block.reasoning ?? block.text)
          : undefined
      if (typeof thought === 'string' && thought.trim()) {
        runHandle.appendStep({
          kind: 'thought',
          title: '思考过程',
          detail: thought.trim().slice(0, 400),
        })
      } else if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        chunks.push(block.text.trim())
      }
    }
  }
  const joined = chunks.join('\n').trim()
  if (joined) {
    runHandle.appendStep({ kind: 'assistant', title: '阶段汇报', detail: joined.slice(0, 500) })
  }
}

function forwardNativeChildEvents(
  events: readonly { readonly type?: string; readonly data?: unknown }[],
  fromIndex: number,
  runHandle: ActiveOrchestratedRunHandle,
): number {
  for (let index = fromIndex; index < events.length; index += 1) {
    const event = events[index]
    if (!event || typeof event.data !== 'object' || event.data === null) continue
    const data = event.data as Record<string, unknown>
    if (event.type === 'tool/call') {
      const name = typeof data.name === 'string' ? data.name : '工具'
      const rawArgs = stringifyToolArguments(data.arguments)
      runHandle.appendStep({
        kind: 'tool',
        title: `调用工具：${name}`,
        ...(rawArgs ? { detail: rawArgs } : {}),
      })
    } else if (event.type === 'tool/result') {
      const name = typeof data.name === 'string' ? data.name : '工具'
      const isError = data.isError === true
      const rawResult = typeof data.content === 'string' ? data.content.slice(0, 320) : undefined
      runHandle.appendStep({
        kind: isError ? 'error' : 'tool',
        title: `${name} ${isError ? '执行失败' : '已完成'}`,
        ...(rawResult ? { detail: rawResult } : {}),
      })
    } else if (event.type === 'assistant/message') {
      const nested =
        typeof data.message === 'object' && data.message !== null
          ? (data.message as Record<string, unknown>).content
          : data.content
      forwardAssistantContentBlocks(nested, runHandle)
    } else if (event.type === 'message' && data.role === 'assistant') {
      forwardAssistantContentBlocks(data.content, runHandle)
    }
  }
  return events.length
}

function driveNativeChildExecution(input: {
  readonly entry: LiveNativeChildEntry
  readonly prompt: string
  readonly liveChildren: Map<string, LiveNativeChildEntry>
}): Promise<void> {
  const { entry, prompt, liveChildren } = input
  const { handle: agentHandle, runHandle } = entry
  return (async () => {
    let seenEventIndex = readAgentSessionEvents(agentHandle.agent).length
    const pollTimer = setInterval(() => {
      const events = readAgentSessionEvents(agentHandle.agent)
      if (events.length > seenEventIndex) {
        seenEventIndex = forwardNativeChildEvents(events, seenEventIndex, runHandle)
      }
    }, 350)
    pollTimer.unref?.()
    try {
      runHandle.appendStep({ kind: 'status', title: '开始执行原生子代理轮次…' })
      agentHandle.agent.send(prompt)
      await agentHandle.agent.whenIdle()
      const events = readAgentSessionEvents(agentHandle.agent)
      if (events.length > seenEventIndex) {
        seenEventIndex = forwardNativeChildEvents(events, seenEventIndex, runHandle)
      }
      const output = collectAssistantText(agentHandle.agent) || entry.outputBuffer
      entry.outputBuffer = output
      if (runHandle.signal.aborted) {
        runHandle.finish({
          status: runHandle.timedOut() ? 'timeout' : 'aborted',
          outputText: output,
          diagnostic: runHandle.timedOut() ? '原生子代理执行超时' : '原生子代理已中止',
        })
      } else {
        runHandle.finish({ status: 'completed', outputText: output })
      }
    } catch (caught) {
      const diagnostic = caught instanceof Error ? caught.message : String(caught)
      runHandle.finish({ status: 'error', outputText: entry.outputBuffer, diagnostic })
    } finally {
      clearInterval(pollTimer)
      await agentHandle.dispose().catch(() => undefined)
      liveChildren.delete(runHandle.runId)
    }
  })()
}

interface AgentsRegistryLike {
  create(options: {
    readonly sessionId: SessionId
    readonly agentOptions: ChildAgentOptionsLike
    readonly meta: Record<string, unknown>
  }): Promise<RuntimeAgentHandleLike>
}

interface NativeSpawnRequestArgs {
  readonly label?: string
  readonly prompt: string
  readonly agentPreset?: string
  readonly provider?: string
  readonly model?: string
  readonly wait?: boolean
}

interface SpawnNativeChildInput {
  readonly deps: AcpToNativeChannelDeps
  readonly liveChildren: Map<string, LiveNativeChildEntry>
  readonly parentAgent: RuntimeAgentLike
  readonly args: NativeSpawnRequestArgs
}

async function spawnNativeChildRun(input: SpawnNativeChildInput): Promise<LiveNativeChildEntry> {
  const { deps, liveChildren, parentAgent, args } = input
  const settings = await deps.settingsStore.read()
  if (!settings.allowAcpToNative) {
    throw new Error('已在设置中关闭「允许 ACP 主代理调用原生子代理」')
  }
  const agentsSvc = deps.ctx.get('agents' as never) as AgentsRegistryLike | undefined
  if (!agentsSvc) throw new Error('原生 Agent 运行时服务尚未就绪')

  const parentSessionId = String(parentAgent.id)
  const parentDepth = deps.tracker.depthOf(parentSessionId)
  const presetId = args.agentPreset?.trim() || settings.defaultNativePreset || undefined
  const childOptions = buildChildAgentOptions(deps.ctx, settings, args, parentDepth + 1)
  const modelLabel =
    childOptions.provider && childOptions.model
      ? `${childOptions.provider}/${childOptions.model}`
      : (childOptions.model ?? '默认模型')
  const targetLabel = presetId ? `${presetId} · ${modelLabel}` : `原生子代理 · ${modelLabel}`
  const runHandle = deps.tracker.beginRun(
    {
      parentSessionId,
      parentEngine: 'acp',
      direction: 'acp-to-native',
      targetEngine: 'native',
      targetLabel,
      presetId,
      modelLabel,
      label: args.label?.trim() || '原生子代理任务',
      prompt: args.prompt,
      parentDepth,
    },
    settings,
  )
  const childSessionId = SessionId(`native-subagent-${randomUUID()}`)
  let agentHandle: RuntimeAgentHandleLike
  try {
    agentHandle = await agentsSvc.create({
      sessionId: childSessionId,
      agentOptions: childOptions,
      meta: {
        cwd: parentAgent.session.header.cwd ?? process.cwd(),
        ...(presetId ? { agentPreset: presetId } : {}),
        parentSession: parentAgent.session.header.id,
        origin: 'subagent',
        delegationDepth: runHandle.depth,
      },
    })
  } catch (caught) {
    const diagnostic = caught instanceof Error ? caught.message : String(caught)
    runHandle.finish({ status: 'error', diagnostic })
    throw new Error(`创建原生子代理失败：${diagnostic}`, { cause: caught })
  }
  runHandle.setChildSessionId(String(childSessionId))
  const entry: LiveNativeChildEntry = {
    runId: runHandle.runId,
    parentSessionId,
    handle: agentHandle,
    runHandle,
    outputBuffer: '',
    settled: Promise.resolve(),
  }
  runHandle.setDisposer(async () => {
    agentHandle.agent.cancel()
    await agentHandle.dispose().catch(() => undefined)
    liveChildren.delete(runHandle.runId)
  })
  liveChildren.set(runHandle.runId, entry)
  return {
    ...entry,
    settled: driveNativeChildExecution({ entry, prompt: args.prompt, liveChildren }),
  }
}

const JSON_TOOL_OUTPUT = {
  schema: {},
  render(_args: unknown, value: unknown) {
    return [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }]
  },
}

function createNativeListOptionsTool(deps: AcpToNativeChannelDeps) {
  return {
    name: 'native_subagent_list_options',
    description: '只读列出可用的原生 Agent 预设、已配置模型及当前嵌套深度与并发配额。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: JSON_TOOL_OUTPUT,
    async execute(_args: unknown, exec: McpToolExecContext) {
      const settings = await deps.settingsStore.read()
      const options = await listNativeOptions(deps.ctx)
      const parentId = String(exec.agent.id)
      return {
        allowAcpToNative: settings.allowAcpToNative,
        defaultNativePreset: settings.defaultNativePreset,
        defaultNativeProvider: settings.defaultNativeProvider,
        defaultNativeModel: settings.defaultNativeModel,
        maxNestingDepth: settings.maxNestingDepth,
        currentDepth: deps.tracker.depthOf(parentId),
        remainingConcurrency: Math.max(
          0,
          settings.maxConcurrentPerSession - deps.tracker.activeCountForParent(parentId),
        ),
        presets: options.presets,
        models: options.models,
      }
    },
  }
}

function createNativeSpawnTool(
  deps: AcpToNativeChannelDeps,
  liveChildren: Map<string, LiveNativeChildEntry>,
) {
  return {
    name: 'native_subagent_spawn',
    description:
      '派生一个受控原生子代理执行独立子任务；可通过 agentPreset/provider/model 指定目标，缺省时沿用设置页默认兜底目标。',
    parameters: {
      type: 'object',
      properties: {
        label: { type: 'string', description: '简短子任务标题' },
        prompt: { type: 'string', description: '完整自包含的子任务说明' },
        agentPreset: { type: 'string', description: '可选：原生 Agent 预设 ID' },
        provider: { type: 'string', description: '可选：模型提供方 ID' },
        model: { type: 'string', description: '可选：模型 ID' },
        wait: { type: 'boolean', description: '是否同步等待子代理完成并返回结果（默认 true）' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    output: JSON_TOOL_OUTPUT,
    async execute(rawArgs: unknown, exec: McpToolExecContext) {
      const args = rawArgs as {
        label?: string
        prompt: string
        agentPreset?: string
        provider?: string
        model?: string
        wait?: boolean
      }
      const entry = await spawnNativeChildRun({ deps, liveChildren, parentAgent: exec.agent, args })
      if (args.wait !== false) await entry.settled
      const snapshot = deps.tracker.getRun(entry.runId)
      return {
        runId: entry.runId,
        status: snapshot?.status ?? 'running',
        targetLabel: snapshot?.targetLabel ?? '',
        output: snapshot?.fullOutput ?? '',
        ...(snapshot?.diagnostic ? { diagnostic: snapshot.diagnostic } : {}),
      }
    },
  }
}

function createNativeStatusTool(
  deps: AcpToNativeChannelDeps,
  liveChildren: Map<string, LiveNativeChildEntry>,
) {
  return {
    name: 'native_subagent_status',
    description: '查看由当前 ACP 会话派生的原生子代理运行状态、步骤与结果，可选等待其结束。',
    parameters: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: '子代理运行 ID' },
        wait: { type: 'boolean', description: '是否等待任务结束再返回' },
        timeoutMs: { type: 'number', description: '等待超时毫秒数（默认 60000）' },
      },
      required: ['runId'],
      additionalProperties: false,
    },
    output: JSON_TOOL_OUTPUT,
    async execute(rawArgs: unknown, exec: McpToolExecContext) {
      const { runId, wait, timeoutMs } = rawArgs as {
        runId: string
        wait?: boolean
        timeoutMs?: number
      }
      const run = deps.tracker.getRun(runId)
      if (!run || run.parentSessionId !== String(exec.agent.id)) {
        throw new Error('未找到属于当前会话的原生子代理任务')
      }
      if (wait) {
        const live = liveChildren.get(runId)
        if (live) {
          const cap = Math.min(Math.max(1_000, timeoutMs ?? 60_000), 300_000)
          await Promise.race([live.settled, new Promise<void>(resolve => setTimeout(resolve, cap))])
        }
      }
      const latest = deps.tracker.getRun(runId) ?? run
      return {
        runId: latest.runId,
        status: latest.status,
        targetLabel: latest.targetLabel,
        elapsedMs: (latest.endedAt ?? Date.now()) - latest.startedAt,
        resultSummary: latest.resultSummary ?? '',
        output: latest.fullOutput ?? '',
        steps: latest.transcript.slice(-12),
        ...(latest.diagnostic ? { diagnostic: latest.diagnostic } : {}),
      }
    },
  }
}

function createNativeMessageTool(liveChildren: Map<string, LiveNativeChildEntry>) {
  return {
    name: 'native_subagent_message',
    description: '向仍在运行中的原生子代理发送一条补充指令。',
    parameters: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: '子代理运行 ID' },
        message: { type: 'string', description: '补充消息内容' },
      },
      required: ['runId', 'message'],
      additionalProperties: false,
    },
    output: JSON_TOOL_OUTPUT,
    async execute(rawArgs: unknown, exec: McpToolExecContext) {
      const { runId, message } = rawArgs as { runId: string; message: string }
      const live = liveChildren.get(runId)
      if (!live || live.parentSessionId !== String(exec.agent.id)) {
        throw new Error('目标原生子代理已结束或不属于当前会话')
      }
      live.runHandle.appendStep({
        kind: 'status',
        title: '收到主代理补充指令',
        detail: message.slice(0, 180),
      })
      live.handle.agent.followup(message)
      return { delivered: true, runId }
    },
  }
}

function createNativeCancelTool(tracker: OrchestrationRunTracker) {
  return {
    name: 'native_subagent_cancel',
    description: '立即中止由当前 ACP 会话派生的指定原生子代理并释放资源。',
    parameters: {
      type: 'object',
      properties: { runId: { type: 'string', description: '要中止的子代理运行 ID' } },
      required: ['runId'],
      additionalProperties: false,
    },
    output: JSON_TOOL_OUTPUT,
    async execute(rawArgs: unknown, exec: McpToolExecContext) {
      const { runId } = rawArgs as { runId: string }
      const run = tracker.getRun(runId)
      if (!run || run.parentSessionId !== String(exec.agent.id)) {
        return { cancelled: false, message: '未找到属于当前会话的原生子代理任务' }
      }
      const cancelled = await tracker.cancelRun(runId, 'ACP 主代理请求中止原生子代理')
      return { cancelled }
    },
  }
}

/** 向 `@mydsh/cli-bridge` 注册 ACP 侧 `subagents` MCP 能力域工具集合。 */
export function registerAcpToNativeChannel(deps: AcpToNativeChannelDeps): () => void {
  const cliBridge = deps.ctx.get('mydshCliBridge' as never) as CliBridgeToolRegistrar | undefined
  if (!cliBridge || typeof cliBridge.registerTool !== 'function') return () => undefined
  const liveChildren = new Map<string, LiveNativeChildEntry>()

  const disposers = [
    cliBridge.registerTool(createNativeListOptionsTool(deps)),
    cliBridge.registerTool(createNativeSpawnTool(deps, liveChildren)),
    cliBridge.registerTool(createNativeStatusTool(deps, liveChildren)),
    cliBridge.registerTool(createNativeMessageTool(liveChildren)),
    cliBridge.registerTool(createNativeCancelTool(deps.tracker)),
  ]

  return () => {
    for (const dispose of disposers) dispose()
    for (const live of liveChildren.values()) {
      void live.handle.dispose().catch(() => undefined)
    }
    liveChildren.clear()
  }
}
