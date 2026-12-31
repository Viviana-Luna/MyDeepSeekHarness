/**
 * 双向编排通道 A（原生主代理 → ACP 子代理）：
 * 向 `ctx.subagents` 注册真正的 `acp` SubagentProvider，同时向原生 `ctx.tools` 提供
 * `list_acp_subagents`、`acp_subagent` 与 `cancel_orchestrated_subagent` 受控工具。
 */
import { randomUUID } from 'node:crypto'
import {
  isAcpProfileAllowedForSubagent,
  type OrchestrationSettings,
} from '../../../src/shared/multi-agent.ts'
import type { OrchestrationRunTracker, OrchestrationSettingsStore } from './orchestration-store.ts'

/** 跨包结构化 ACP 引擎配置视图（避免 desktop-services 隔离编译越界引用 `@mydsh/acp` 源码）。 */
export interface AcpEngineProfileLike {
  readonly id: string
  readonly name: string
  readonly builtin?: string | boolean | null | undefined
  readonly sandbox?: boolean | string | undefined
}

/** 宿主上下文最小只读查询接口（避免单测引入 Cordis/Typert 声明污染）。 */
export interface RuntimeServiceLookupLike {
  get(key: never): unknown
}

/** 后台 `mydshAcp` 服务向编排通道暴露的最小接口。 */
export interface AcpSubagentBridgeHost {
  listEnabledProfiles(): Promise<{ enabled: boolean; profiles: AcpEngineProfileLike[] }>
  runSubagentTask(input: {
    readonly profileId: string
    readonly cwd: string
    readonly prompt: string
    readonly signal: AbortSignal
    readonly timeoutMs?: number | undefined
    readonly onStep?:
      | ((step: {
          readonly kind: 'status' | 'thought' | 'tool' | 'assistant' | 'error'
          readonly title: string
          readonly detail?: string | undefined
        }) => void)
      | undefined
    readonly onModelResolved?: ((modelLabel: string) => void) | undefined
  }): Promise<{
    readonly stopReason: 'completed' | 'aborted' | 'error'
    readonly outputText: string
    readonly diagnostic?: string | undefined
  }>
}

/** 结构化原生 Agent 视图（与 `@deepseek-ai/dsh-agent` 保持零编译耦合）。 */
export interface NativeAgentLike {
  readonly id: unknown
  readonly options?: { readonly subagentDepth?: number | undefined }
  readonly session: {
    readonly header: {
      readonly cwd?: string | undefined
      readonly delegationDepth?: number | undefined
    }
  }
}

/** 结构化子代理启动请求视图（对齐 `@deepseek-ai/dsh-subagent` `ResolvedSubagentStartRequest`）。 */
export interface ResolvedSubagentStartRequestLike {
  readonly cwd: string
  readonly label?: string | undefined
  readonly prompt: ReadonlyArray<{ readonly type: string; readonly text?: string }>
  readonly parent: NativeAgentLike
  readonly signal: AbortSignal
}

/** 结构化子代理运行结果视图（对齐 `SubagentResult`）。 */
export interface SubagentResultLike {
  readonly output: ReadonlyArray<{ readonly type: 'text'; readonly text: string }>
  readonly stopReason: 'completed' | 'aborted' | 'error'
  readonly diagnostic?: string | undefined
}

/** 结构化子代理运行句柄视图（对齐 `SubagentRun`）。 */
export interface SubagentRunLike {
  readonly id: string
  readonly result: Promise<SubagentResultLike>
  dispose(): Promise<void>
}

/** 结构化子代理提供方契约（对齐 `ctx.subagents.registerProvider`）。 */
export interface AcpSubagentProviderLike {
  readonly name: 'acp'
  readonly capabilities: {
    readonly agentOptions: false
    readonly agentPreset: false
    readonly outputSchema: false
    readonly depthLimit: true
  }
  readonly inheritsParentContext: false
  start(request: ResolvedSubagentStartRequestLike): Promise<SubagentRunLike>
}

/** 通道 A 依赖集合。 */
export interface NativeToAcpChannelDeps {
  readonly ctx: RuntimeServiceLookupLike
  readonly settingsStore: OrchestrationSettingsStore
  readonly tracker: OrchestrationRunTracker
  readonly getAcpHost: () => AcpSubagentBridgeHost | undefined
}

interface NativeToolExecContext {
  readonly agent: NativeAgentLike
  readonly signal: AbortSignal
}

function readAgentDelegationDepth(agent: NativeAgentLike): number {
  const fromOptions = agent.options?.subagentDepth
  if (typeof fromOptions === 'number' && Number.isFinite(fromOptions) && fromOptions >= 0) {
    return Math.floor(fromOptions)
  }
  const fromHeader = agent.session.header.delegationDepth
  if (typeof fromHeader === 'number' && Number.isFinite(fromHeader) && fromHeader >= 0) {
    return Math.floor(fromHeader)
  }
  return 0
}

function extractPromptText(request: ResolvedSubagentStartRequestLike): string {
  return request.prompt
    .flatMap(block => (block.type === 'text' && typeof block.text === 'string' ? [block.text] : []))
    .join('\n')
    .trim()
}

async function resolveTargetAcpProfile(
  acpHost: AcpSubagentBridgeHost,
  settings: OrchestrationSettings,
  requestedProfileId?: string,
): Promise<AcpEngineProfileLike> {
  if (!settings.allowNativeToAcp) {
    throw new Error('已在设置中关闭「允许原生主代理调用 ACP 子代理」')
  }
  const { enabled, profiles } = await acpHost.listEnabledProfiles()
  if (!enabled) throw new Error('ACP 外部代理总开关未启用，无法派生 ACP 子代理')
  const allowed = profiles.filter(profile => isAcpProfileAllowedForSubagent(settings, profile.id))
  if (allowed.length === 0) {
    throw new Error('当前没有可用且在白名单内的 ACP 引擎配置，请在设置页检查白名单')
  }
  if (requestedProfileId !== undefined && requestedProfileId.trim() !== '') {
    const exact = allowed.find(item => item.id === requestedProfileId.trim())
    if (!exact) {
      throw new Error(`指定的 ACP 引擎「${requestedProfileId}」不存在、已禁用或不在允许白名单中`)
    }
    return exact
  }
  if (settings.defaultAcpProfileId !== null) {
    const preferred = allowed.find(item => item.id === settings.defaultAcpProfileId)
    if (preferred) return preferred
  }
  return allowed[0]!
}

function executeAcpProviderRun(input: {
  readonly deps: NativeToAcpChannelDeps
  readonly acpHost: AcpSubagentBridgeHost
  readonly profile: AcpEngineProfileLike
  readonly parentSessionId: string
  readonly parentDepth: number
  readonly cwd: string
  readonly label: string
  readonly prompt: string
  readonly signal: AbortSignal
  readonly settings: OrchestrationSettings
}): SubagentRunLike {
  const { deps, acpHost, profile, settings } = input
  const runId = randomUUID()
  const handle = deps.tracker.beginRun(
    {
      runId,
      parentSessionId: input.parentSessionId,
      parentEngine: 'native',
      direction: 'native-to-acp',
      targetEngine: 'acp',
      targetLabel: profile.name,
      profileId: profile.id,
      label: input.label,
      prompt: input.prompt,
      parentDepth: input.parentDepth,
      parentSignal: input.signal,
    },
    settings,
  )
  const resultPromise: Promise<SubagentResultLike> = acpHost
    .runSubagentTask({
      profileId: profile.id,
      cwd: input.cwd,
      prompt: input.prompt,
      signal: handle.signal,
      timeoutMs: settings.defaultTimeoutMs,
      onStep: step => handle.appendStep(step),
      onModelResolved: modelLabel => handle.setModelLabel(modelLabel),
    })
    .then(
      outcome => {
        const finalStatus = handle.timedOut() ? 'timeout' : outcome.stopReason
        handle.finish({
          status: finalStatus,
          outputText: outcome.outputText,
          diagnostic: outcome.diagnostic,
        })
        return {
          output: outcome.outputText ? [{ type: 'text' as const, text: outcome.outputText }] : [],
          stopReason: outcome.stopReason,
          ...(outcome.diagnostic ? { diagnostic: outcome.diagnostic } : {}),
        }
      },
      caught => {
        const diagnostic = caught instanceof Error ? caught.message : String(caught)
        handle.finish({ status: 'error', diagnostic })
        return { output: [], stopReason: 'error' as const, diagnostic }
      },
    )

  return {
    id: `acp-subagent:${runId}`,
    result: resultPromise,
    async dispose() {
      await deps.tracker.cancelRun(runId, '原生主代理已取消 ACP 子代理')
    },
  }
}

/** 构造可注册至 `ctx.subagents` 的 `acp` SubagentProvider。 */
export function createAcpSubagentProvider(
  deps: NativeToAcpChannelDeps,
  pendingProfileByParent: Map<string, string>,
): AcpSubagentProviderLike {
  return {
    name: 'acp',
    capabilities: {
      agentOptions: false,
      agentPreset: false,
      outputSchema: false,
      depthLimit: true,
    },
    inheritsParentContext: false,
    async start(request: ResolvedSubagentStartRequestLike): Promise<SubagentRunLike> {
      const acpHost = deps.getAcpHost()
      if (!acpHost) throw new Error('ACP 客户端服务尚未就绪')
      const settings = await deps.settingsStore.read()
      const parentId = String(request.parent.id)
      const requestedProfile = pendingProfileByParent.get(parentId)
      pendingProfileByParent.delete(parentId)
      const profile = await resolveTargetAcpProfile(acpHost, settings, requestedProfile)
      const prompt = extractPromptText(request)
      if (!prompt) throw new Error('ACP 子代理任务提示词不能为空')
      return executeAcpProviderRun({
        deps,
        acpHost,
        profile,
        parentSessionId: parentId,
        parentDepth: readAgentDelegationDepth(request.parent),
        cwd: request.cwd,
        label: request.label ?? `ACP · ${profile.name}`,
        prompt,
        signal: request.signal,
        settings,
      })
    },
  }
}

const JSON_TOOL_OUTPUT = {
  schema: {},
  render(_args: unknown, value: unknown) {
    return [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }]
  },
}

function createListAcpSubagentsTool(deps: NativeToAcpChannelDeps) {
  return {
    name: 'list_acp_subagents',
    description: '只读列出当前允许原生主代理调用的外部 ACP 引擎配置、默认兜底项与并发/深度余量。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: JSON_TOOL_OUTPUT,
    async execute(_args: unknown, exec: NativeToolExecContext) {
      const settings = await deps.settingsStore.read()
      const acpHost = deps.getAcpHost()
      const status = acpHost
        ? await acpHost.listEnabledProfiles()
        : { enabled: false, profiles: [] }
      const allowed = status.profiles.filter(item =>
        isAcpProfileAllowedForSubagent(settings, item.id),
      )
      const parentId = String(exec.agent.id)
      const currentDepth = Math.max(
        readAgentDelegationDepth(exec.agent),
        deps.tracker.depthOf(parentId),
      )
      return {
        allowNativeToAcp: settings.allowNativeToAcp && status.enabled,
        defaultAcpProfileId: settings.defaultAcpProfileId,
        maxNestingDepth: settings.maxNestingDepth,
        currentDepth,
        remainingConcurrency: Math.max(
          0,
          settings.maxConcurrentPerSession - deps.tracker.activeCountForParent(parentId),
        ),
        profiles: allowed.map(item => ({
          id: item.id,
          name: item.name,
          builtin: item.builtin,
          sandbox: item.sandbox,
        })),
      }
    },
  }
}

function createDelegateAcpSubagentTool(deps: NativeToAcpChannelDeps) {
  return {
    name: 'acp_subagent',
    description:
      '将独立子任务委派给受控外部 ACP 子代理执行并等待结果；先用 list_acp_subagents 查看可用引擎，缺省 profileId 时使用设置页默认兜底引擎。',
    parameters: {
      type: 'object',
      properties: {
        label: { type: 'string', description: '简短任务标题（展示在子代理卡片上）' },
        prompt: { type: 'string', description: '完整自包含的子任务说明' },
        profileId: { type: 'string', description: '可选：目标 ACP 引擎配置 ID' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    output: JSON_TOOL_OUTPUT,
    async execute(rawArgs: unknown, exec: NativeToolExecContext) {
      const args = rawArgs as { label?: string; prompt: string; profileId?: string }
      const acpHost = deps.getAcpHost()
      if (!acpHost) throw new Error('ACP 外部代理服务未就绪')
      const settings = await deps.settingsStore.read()
      const profile = await resolveTargetAcpProfile(acpHost, settings, args.profileId)
      const run = executeAcpProviderRun({
        deps,
        acpHost,
        profile,
        parentSessionId: String(exec.agent.id),
        parentDepth: readAgentDelegationDepth(exec.agent),
        cwd: exec.agent.session.header.cwd ?? process.cwd(),
        label: args.label?.trim() || `ACP · ${profile.name}`,
        prompt: args.prompt,
        signal: exec.signal,
        settings,
      })
      const settled = await run.result
      const output = settled.output
        .flatMap(block => (block.type === 'text' ? [block.text] : []))
        .join('\n')
      return {
        runId: String(run.id).replace(/^acp-subagent:/u, ''),
        profileId: profile.id,
        profileName: profile.name,
        stopReason: settled.stopReason,
        output,
        ...(settled.diagnostic ? { diagnostic: settled.diagnostic } : {}),
      }
    },
  }
}

function createCancelSubagentTool(tracker: OrchestrationRunTracker) {
  return {
    name: 'cancel_orchestrated_subagent',
    description: '中止当前会话下正在运行的跨引擎子代理任务。',
    parameters: {
      type: 'object',
      properties: { runId: { type: 'string', description: '要中止的子代理运行 ID' } },
      required: ['runId'],
      additionalProperties: false,
    },
    output: JSON_TOOL_OUTPUT,
    async execute(rawArgs: unknown, exec: NativeToolExecContext) {
      const { runId } = rawArgs as { runId: string }
      const target = tracker.getRun(runId)
      if (!target || target.parentSessionId !== String(exec.agent.id)) {
        return { cancelled: false, message: '未找到属于当前会话的该子代理任务' }
      }
      const cancelled = await tracker.cancelRun(runId, '主代理请求中止子代理')
      return { cancelled }
    },
  }
}

/** 在原生运行时注册 `acp` SubagentProvider 及模型可见的 ACP 子代理发现/委派/中止工具。 */
export function registerNativeToAcpChannel(deps: NativeToAcpChannelDeps): () => void {
  const pendingProfileByParent = new Map<string, string>()
  const disposers: Array<() => void> = []

  const subagents = deps.ctx.get('subagents' as never) as
    { registerProvider(provider: AcpSubagentProviderLike): () => void } | undefined
  if (subagents) {
    disposers.push(
      subagents.registerProvider(createAcpSubagentProvider(deps, pendingProfileByParent)),
    )
  }

  const tools = deps.ctx.get('tools' as never) as
    { register(tool: unknown): () => void } | undefined
  if (tools) {
    disposers.push(
      tools.register(createListAcpSubagentsTool(deps)),
      tools.register(createDelegateAcpSubagentTool(deps)),
      tools.register(createCancelSubagentTool(deps.tracker)),
    )
  }

  return () => {
    for (const dispose of disposers) dispose()
  }
}
