/**
 * ACP 会话外围工具 MCP Bridge 注入器：按会话允许域物化独立 stdio 桥接脚本、创建隔离桥接 Agent
 * 并签发受控域租约；所有资源归属单会话客户端，在关闭时由会话统一回收。
 */
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AcpToolDomain } from '../types.d.ts'
import { createAcpBridgeAgent, type AcpBridgeAgentHandle } from './bridge-agent.ts'
import type { AcpMcpServerEntry, AcpScopedLeaseHandle, LiveAcpSessionClient } from './client.ts'

/** 后台 `mydshCliBridge` 服务的最小只读视图（经 `ctx.get()` 可选获取）。 */
export interface AcpCliBridgeView {
  readonly endpoint: string
  readonly nodeExecutable: string
  readonly runtimeDir: string
  issueScopedLease(options: {
    readonly agent: Agent
    readonly allowedDomains: readonly AcpToolDomain[]
  }): AcpScopedLeaseHandle
}

/** 经可选 Cordis 键读取后台服务，避免直接属性访问触发 strict inject 报错。 */
export function getOptionalRuntimeService<T>(ctx: Context, key: string): T | undefined {
  return (ctx.get(key as never) as T | undefined) ?? undefined
}

/** 将内置 `mcp-bridge.js` 物化到运行期私有临时目录，供 `ELECTRON_RUN_AS_NODE` 子进程执行。 */
export async function ensureMcpBridgeScript(
  ctx: Context,
  cachedPath: string | null,
): Promise<string> {
  if (cachedPath) return cachedPath
  const bridge = getOptionalRuntimeService<AcpCliBridgeView>(ctx, 'mydshCliBridge')
  if (!bridge) throw new Error('MyDSH 本地工具桥未就绪，无法挂载外围 MCP 工具')
  // runtime.asar 内的脚本无法直接被 ELECTRON_RUN_AS_NODE 子进程加载，先物化到运行期私有临时目录。
  const code = await readFile(new URL('./mcp-bridge.js', import.meta.url), 'utf8').catch(() =>
    readFile(new URL('../lib/mcp-bridge.js', import.meta.url), 'utf8').catch(() => null),
  )
  if (code === null) {
    throw new Error('缺少编译后的 mcp-bridge.js，请先构建运行时核心模块')
  }
  const targetPath = join(bridge.runtimeDir, 'mydsh-acp-mcp-bridge.mjs')
  await writeFile(targetPath, code, { encoding: 'utf8', mode: 0o600 })
  return targetPath
}

/** 后台 `mydshMcp` 服务的最小只读视图（经 `ctx.get()` 可选获取）。 */
interface AcpUserMcpServiceView {
  resolveAcpServers(capabilities?: {
    readonly http?: boolean
    readonly sse?: boolean
  }): Promise<{ readonly servers: readonly AcpMcpServerEntry[] }>
}

async function resolveUserMcpServers(ctx: Context): Promise<readonly AcpMcpServerEntry[]> {
  const mcpService = getOptionalRuntimeService<AcpUserMcpServiceView>(ctx, 'mydshMcp')
  if (!mcpService || typeof mcpService.resolveAcpServers !== 'function') return []
  try {
    // 在此解析全部已启用用户 MCP 服务的凭据，最终在 session/new|load|resume 时按引擎真实 mcpCapabilities 精准过滤。
    const resolved = await mcpService.resolveAcpServers({ http: true, sse: true })
    return resolved.servers
  } catch {
    return []
  }
}

/** 为单个 ACP 会话按开启的外围能力域与用户已启用 MCP 服务准备合并注入列表与受控租约句柄。 */
export async function prepareAcpMcpInjection(input: {
  readonly ctx: Context
  readonly sessionId: string
  readonly cwd: string
  readonly enabledDomains: readonly AcpToolDomain[]
  readonly cachedScriptPath: string | null
  readonly getClient: () => LiveAcpSessionClient | undefined
}): Promise<{
  readonly scriptPath: string | null
  readonly mcpServers: AcpMcpServerEntry[]
  readonly bridgeAgent?: AcpBridgeAgentHandle
  readonly scopedLease?: AcpScopedLeaseHandle
}> {
  const userServers = await resolveUserMcpServers(input.ctx)
  const cliBridge =
    input.enabledDomains.length > 0
      ? getOptionalRuntimeService<AcpCliBridgeView>(input.ctx, 'mydshCliBridge')
      : undefined
  if (!cliBridge) {
    return { scriptPath: input.cachedScriptPath, mcpServers: [...userServers] }
  }
  const scriptPath = await ensureMcpBridgeScript(input.ctx, input.cachedScriptPath)
  const bridgeAgent = createAcpBridgeAgent({
    ctx: input.ctx,
    sessionId: input.sessionId,
    cwd: input.cwd,
    onInteractionAdded: interaction => {
      input.getClient()?.emitExternalEvent({ type: 'interaction-added', interaction })
    },
    onInteractionResolved: interactionId => {
      input.getClient()?.emitExternalEvent({ type: 'interaction-resolved', interactionId })
    },
  })
  const scopedLease = cliBridge.issueScopedLease({
    agent: bridgeAgent.agent,
    allowedDomains: input.enabledDomains,
  })
  const mergedUserServers = userServers.filter(item => item.name !== 'mydsh-tools')
  return {
    scriptPath,
    bridgeAgent,
    scopedLease,
    mcpServers: [
      {
        name: 'mydsh-tools',
        command: cliBridge.nodeExecutable,
        args: [scriptPath],
        env: [
          { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
          { name: 'MYDSH_MCP_IPC', value: cliBridge.endpoint },
          { name: 'MYDSH_MCP_LEASE', value: scopedLease.token },
        ],
      },
      ...mergedUserServers,
    ],
  }
}
