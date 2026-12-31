/**
 * 无头单任务 ACP 子代理执行器：供原生主代理经 `ctx.subagents`（`acp` provider）派生外部 ACP 子代理。
 * 复用 `AcpEnginePool` 常驻连接与 `LiveAcpSessionClient`，流式上报过程步骤，
 * 并在完成、超时、中止或出错时通过 `finally` 彻底关闭临时 ACP 会话与 MCP 租约，绝不泄漏外部子进程。
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type {
  AcpEngineProfile,
  AcpSessionEvent,
  AcpSubagentProgressStep,
  AcpToolDomain,
  RunAcpSubagentTaskRequest,
  RunHeadlessAcpSubagentResult,
} from '../types.d.ts'
export type { AcpSubagentProgressStep, RunAcpSubagentTaskRequest, RunHeadlessAcpSubagentResult }
import { LiveAcpSessionClient } from './client.ts'
import type { AcpEnginePool } from './engine-pool.ts'
import { prepareAcpMcpInjection } from './mcp-injection.ts'

/** 启动一次无头 ACP 子代理任务的输入参数。 */
export interface RunHeadlessAcpSubagentInput {
  readonly ctx: Context
  readonly enginePool: AcpEnginePool
  readonly profile: AcpEngineProfile
  readonly cwd: string
  readonly prompt: string
  readonly enabledDomains?: readonly AcpToolDomain[] | undefined
  readonly cachedBridgePath: string | null
  readonly onCacheBridgePath?: ((path: string) => void) | undefined
  readonly onStep?: ((step: AcpSubagentProgressStep) => void) | undefined
  readonly onModelResolved?: ((modelLabel: string) => void) | undefined
  readonly signal: AbortSignal
  readonly timeoutMs?: number | undefined
}

function formatAcpSubagentModelLabel(client: LiveAcpSessionClient): string | null {
  const summary = client.getSummary()
  if (!summary.currentModelId) return null
  const matched = summary.availableModels.find(item => item.id === summary.currentModelId)
  const baseName = matched?.name || summary.currentModelId
  return summary.currentThoughtLevelId ? `${baseName} · ${summary.currentThoughtLevelId}` : baseName
}

function extractFinalOutputFromTimeline(client: LiveAcpSessionClient): string {
  const snapshot = client.getSnapshot()
  const assistantParts: string[] = []
  let latestPlan = ''
  for (const item of snapshot.timeline) {
    if (item.kind === 'assistant' && item.text.trim() !== '') {
      assistantParts.push(item.text.trim())
    } else if (item.kind === 'plan') {
      if (item.markdown && item.markdown.trim() !== '') {
        latestPlan = item.markdown.trim()
      } else if (item.entries.length > 0) {
        latestPlan = item.entries.map(entry => `- [${entry.status}] ${entry.content}`).join('\n')
      }
    }
  }
  const combined = assistantParts.join('\n\n').trim()
  if (combined !== '' && latestPlan !== '') return `${combined}\n\n## Plan\n\n${latestPlan}`
  return combined || latestPlan
}

function forwardSubagentEvent(input: {
  readonly event: AcpSessionEvent
  readonly client: LiveAcpSessionClient
  readonly onStep: ((step: AcpSubagentProgressStep) => void) | undefined
  readonly onModelResolved: ((modelLabel: string) => void) | undefined
  readonly state: { lastModelLabel: string | null; lastThoughtId: string | null }
}): void {
  const { event, client, onStep, onModelResolved, state } = input
  if (event.type === 'session' || event.type === 'snapshot') {
    const modelLabel = formatAcpSubagentModelLabel(client)
    if (modelLabel !== null && modelLabel !== state.lastModelLabel) {
      state.lastModelLabel = modelLabel
      onModelResolved?.(modelLabel)
    }
  }
  if (onStep === undefined) return
  if (event.type === 'item-upsert') {
    if (event.item.kind === 'tool') {
      const detailParts: string[] = []
      if (event.item.inputPreview) detailParts.push(event.item.inputPreview.slice(0, 240))
      if (event.item.outputText) detailParts.push(event.item.outputText.slice(0, 600))
      onStep({
        kind: 'tool',
        title: `${event.item.title} (${event.item.status})`,
        detail: detailParts.length > 0 ? detailParts.join('\n') : undefined,
      })
    } else if (event.item.kind === 'thought' && event.item.text.trim() !== '') {
      if (!event.item.streaming || state.lastThoughtId !== event.item.id) {
        state.lastThoughtId = event.item.id
        onStep({
          kind: 'thought',
          title: event.item.streaming ? '思考中…' : '思考过程',
          detail: event.item.text.trim().slice(0, 500),
        })
      }
    } else if (
      event.item.kind === 'assistant' &&
      !event.item.streaming &&
      event.item.text.trim() !== ''
    ) {
      onStep({
        kind: 'assistant',
        title: '阶段汇报',
        detail: event.item.text.trim().slice(0, 600),
      })
    } else if (event.item.kind === 'plan') {
      onStep({ kind: 'status', title: '更新执行计划' })
    }
  } else if (event.type === 'session' && event.session.error) {
    onStep({ kind: 'error', title: 'ACP 引擎报错', detail: event.session.error })
  }
}

/** 运行无头 ACP 子代理任务所需宿主存储与进程池依赖。 */
export interface OwnedAcpSubagentDeps {
  readonly ctx: Context
  readonly enginePool: AcpEnginePool
  readonly storage: {
    loadProfilesSnapshot(): Promise<{
      readonly enabled: boolean
      readonly profiles: AcpEngineProfile[]
    }>
  }
  readonly getCachedBridgePath: () => string | null
  readonly setCachedBridgePath: (path: string) => void
}

/** 列出当前所有已启用且未禁用的 ACP 引擎 Profile。 */
export async function listEnabledAcpProfiles(
  storage: OwnedAcpSubagentDeps['storage'],
): Promise<{ enabled: boolean; profiles: AcpEngineProfile[] }> {
  const config = await storage.loadProfilesSnapshot()
  return { enabled: config.enabled, profiles: config.profiles.filter(item => !item.disabled) }
}

/** 校验 ACP 总开关与目标 Profile 后执行隔离无头子代理任务。 */
export async function runOwnedAcpSubagentTask(
  deps: OwnedAcpSubagentDeps,
  input: RunAcpSubagentTaskRequest,
): Promise<RunHeadlessAcpSubagentResult> {
  const config = await deps.storage.loadProfilesSnapshot()
  if (!config.enabled) throw new Error('ACP 外部代理总开关尚未启用')
  const profile = config.profiles.find(item => item.id === input.profileId && !item.disabled)
  if (!profile) throw new Error(`ACP 引擎配置不存在或已禁用：${input.profileId}`)
  return runHeadlessAcpSubagentTask({
    ctx: deps.ctx,
    enginePool: deps.enginePool,
    profile,
    cwd: input.cwd,
    prompt: input.prompt,
    enabledDomains: profile.defaultDomains,
    cachedBridgePath: deps.getCachedBridgePath(),
    onCacheBridgePath: deps.setCachedBridgePath,
    onStep: input.onStep,
    onModelResolved: input.onModelResolved,
    signal: input.signal,
    timeoutMs: input.timeoutMs,
  })
}

async function runPromptAndCollect(
  client: LiveAcpSessionClient,
  prompt: string,
  localAbort: AbortController,
  onStep: RunHeadlessAcpSubagentInput['onStep'],
): Promise<string> {
  const cancelClient = () => {
    client.cancel()
  }
  localAbort.signal.addEventListener('abort', cancelClient, { once: true })
  try {
    await client.start(localAbort.signal)
    onStep?.({ kind: 'status', title: '执行委派任务…' })
    await client.prompt(prompt, [], false)
  } finally {
    localAbort.signal.removeEventListener('abort', cancelClient)
  }
  return extractFinalOutputFromTimeline(client)
}

async function createHeadlessClient(
  input: RunHeadlessAcpSubagentInput,
  sessionId: string,
  signal: AbortSignal,
): Promise<{
  readonly client: LiveAcpSessionClient
  readonly injection: Awaited<ReturnType<typeof prepareAcpMcpInjection>>
}> {
  const clientRef: { current?: LiveAcpSessionClient } = {}
  const domains = (input.enabledDomains ?? []).filter(domain => domain !== 'subagents')
  const emptyInjection: Awaited<ReturnType<typeof prepareAcpMcpInjection>> = {
    scriptPath: input.cachedBridgePath,
    mcpServers: [],
  }
  const [connection, injection] = await Promise.all([
    input.enginePool.acquire(input.profile, input.cwd, signal),
    domains.length > 0
      ? prepareAcpMcpInjection({
          ctx: input.ctx,
          sessionId,
          cwd: input.cwd,
          enabledDomains: domains,
          cachedScriptPath: input.cachedBridgePath,
          getClient: () => clientRef.current,
        })
      : Promise.resolve(emptyInjection),
  ])
  if (injection.scriptPath) input.onCacheBridgePath?.(injection.scriptPath)
  const created = new LiveAcpSessionClient({
    id: sessionId,
    profile: input.profile,
    projectId: 'subagent',
    workspaceId: null,
    cwd: input.cwd,
    enabledDomains: domains,
    connection,
    mcpServers: injection.mcpServers,
    ...(injection.bridgeAgent ? { bridgeAgent: injection.bridgeAgent } : {}),
    ...(injection.scopedLease ? { scopedLease: injection.scopedLease } : {}),
  })
  clientRef.current = created
  return { client: created, injection }
}

/** 运行单次无头 ACP 子代理任务并在退出时保证释放连接会话与 MCP 租约。 */
export async function runHeadlessAcpSubagentTask(
  input: RunHeadlessAcpSubagentInput,
): Promise<RunHeadlessAcpSubagentResult> {
  const sessionId = randomUUID()
  const timeoutMs = input.timeoutMs ?? 300_000
  const localAbort = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    localAbort.abort()
  }, timeoutMs)
  const onParentAbort = () => localAbort.abort()
  input.signal.addEventListener('abort', onParentAbort, { once: true })

  let client: LiveAcpSessionClient | undefined
  let unsubscribe: (() => void) | undefined
  let injection: Awaited<ReturnType<typeof prepareAcpMcpInjection>> | undefined

  try {
    if (localAbort.signal.aborted) {
      return { stopReason: 'aborted', outputText: '', diagnostic: '子代理任务在启动前已中止' }
    }
    input.onStep?.({ kind: 'status', title: `连接 ${input.profile.name}…` })
    const prepared = await createHeadlessClient(input, sessionId, localAbort.signal)
    client = prepared.client
    injection = prepared.injection
    const trackState = {
      lastModelLabel: null as string | null,
      lastThoughtId: null as string | null,
    }
    unsubscribe = client.subscribe(event =>
      forwardSubagentEvent({
        event,
        client: client!,
        onStep: input.onStep,
        onModelResolved: input.onModelResolved,
        state: trackState,
      }),
    )
    const outputText = await runPromptAndCollect(client, input.prompt, localAbort, input.onStep)
    const finalModelLabel = formatAcpSubagentModelLabel(client)
    if (finalModelLabel !== null && finalModelLabel !== trackState.lastModelLabel) {
      input.onModelResolved?.(finalModelLabel)
    }
    if (timedOut) {
      return {
        stopReason: 'aborted',
        outputText,
        diagnostic: `ACP 子代理超时（超过 ${String(Math.round(timeoutMs / 1000))} 秒）`,
      }
    }
    if (localAbort.signal.aborted) {
      return { stopReason: 'aborted', outputText, diagnostic: 'ACP 子代理已被中止' }
    }
    const summaryError = client.getSummary().error
    return summaryError
      ? { stopReason: 'error', outputText, diagnostic: summaryError }
      : { stopReason: 'completed', outputText }
  } catch (caught) {
    const message = caught instanceof Error ? caught.message : String(caught)
    const outputText = client ? extractFinalOutputFromTimeline(client) : ''
    if (timedOut || localAbort.signal.aborted) {
      return {
        stopReason: 'aborted',
        outputText,
        diagnostic: timedOut ? 'ACP 子代理执行超时' : 'ACP 子代理已被中止',
      }
    }
    return { stopReason: 'error', outputText, diagnostic: message }
  } finally {
    clearTimeout(timer)
    input.signal.removeEventListener('abort', onParentAbort)
    unsubscribe?.()
    if (client !== undefined) await client.close().catch(() => undefined)
    else {
      injection?.scopedLease?.revoke()
      await injection?.bridgeAgent?.dispose().catch(() => undefined)
    }
  }
}
