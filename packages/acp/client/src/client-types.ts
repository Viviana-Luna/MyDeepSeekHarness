/**
 * 活动 ACP 会话客户端构造选项与资源句柄类型契约：
 * 与无内核依赖的 `client-session-ops.ts` 隔离，避免纯协议单测拉入 Cordis/Typert 全局上下文扩展。
 */
import type { AcpEngineProfile, AcpSessionSummary, AcpToolDomain } from '../types.d.ts'
import type { AcpBridgeAgentHandle } from './bridge-agent.ts'
import type { LiveAcpSessionClient } from './client.ts'
import type { AcpMcpServerEntry } from './client-session-ops.ts'
import type { AcpEngineConnection } from './engine-pool.ts'
import type { AcpFileAttachmentStore } from './file-attachments.ts'
import type { CachedAcpSessionSnapshot } from './session-snapshots.ts'

/** 受控域租约句柄的最小结构接口（与 `@mydsh/cli-bridge` 保持松耦合）。 */
export interface AcpScopedLeaseHandle {
  readonly token: string
  revoke(): void
}

/** 延迟解析出的活动会话底层连接与 MCP 桥接资源集合。 */
export interface AcpSessionResources {
  readonly connection: AcpEngineConnection
  readonly mcpServers: readonly AcpMcpServerEntry[]
  readonly bridgeAgent?: AcpBridgeAgentHandle
  readonly scopedLease?: AcpScopedLeaseHandle
}

/** 创建活动 ACP 会话实例所需参数。 */
export interface CreateAcpSessionClientOptions {
  readonly id: string
  readonly profile: AcpEngineProfile
  readonly projectId: string
  readonly workspaceId: string | null
  readonly cwd: string
  readonly additionalDirectories?: readonly string[]
  readonly fallbackCwd?: string | null
  readonly enabledDomains: readonly AcpToolDomain[]
  readonly resumeRemoteSessionId?: string | null
  readonly initialTitle?: string | null
  readonly initialUpdatedAt?: number | null
  readonly initialModelId?: string | null
  readonly initialThoughtLevelId?: string | null
  readonly cachedSnapshot?: CachedAcpSessionSnapshot | null
  readonly connection?: AcpEngineConnection
  readonly mcpServers?: readonly AcpMcpServerEntry[]
  readonly fileStore?: AcpFileAttachmentStore
  readonly bridgeAgent?: AcpBridgeAgentHandle
  readonly scopedLease?: AcpScopedLeaseHandle
  readonly resolveResources?: (signal: AbortSignal) => Promise<AcpSessionResources>
  readonly onSummaryChanged?: (summary: AcpSessionSummary) => void
  readonly onSnapshotDirty?: (client: LiveAcpSessionClient) => void
  readonly onAuthFailure?: () => void
  readonly onClosed?: (sessionId: string) => void
}
