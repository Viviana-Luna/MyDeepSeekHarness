/**
 * 右侧浮岛「会话概览」面板：以轻折叠分区自上而下组织环境、上下文、Git 变更（插槽）与会话详情，
 * 同时兼容原生会话与 ACP 会话，保持浮岛通透感与高信息密度。
 * 运行在 renderer；纯展示组件，无外部副作用。
 */
import { Bot, Clock, Cpu, Folder, GitBranch, ShieldCheck } from 'lucide-react'
import { PluginActions } from '../../../../../plugins/react.tsx'
import {
  parseHubContext,
  parseHubContextBreakdown,
  parseHubStats,
  parseHubTokenUsage,
  type HubContext,
} from '../../../../../domain/session-hub.ts'
import type {
  AcpAccountQuotaSnapshot,
  AcpOptionItem,
  AcpSessionUsage,
} from '../../../../../features/acp/acp-types.ts'
import { RailSection } from '../../../../../shared/ui/RailSection.tsx'
import { ContextSection } from './ContextSection.tsx'
import { QuotaSection } from './QuotaSection.tsx'
import styles from './ChatRightPanel.module.css'

/** 右侧概览「环境」分区的结构化语义信息。 */
export interface ChatRightEnvironment {
  readonly kind: 'native' | 'acp'
  readonly engineLabel?: string | undefined
  readonly modelLabel: string
  readonly effortLabel?: string | undefined
  readonly running: boolean
  readonly projectName?: string | undefined
  readonly cwd?: string | undefined
  readonly branch?: string | null | undefined
  readonly permissionLabel?: string | undefined
  readonly queuedCount?: number | undefined
}

/** 从会话投影提取右侧概览与旧调用方共用的上下文占用摘要。 */
export function readChatContext(values: Record<string, unknown>) {
  const context = parseHubContext(values.contextPressure)
  return {
    projected: context.projectedTokens,
    windowSize: context.window,
    contextPercent: context.percent,
    ...(context.awaitingUsage ? { awaitingUsage: true as const } : {}),
    ...(context.nativeCompaction ? { nativeCompaction: true as const } : {}),
  }
}

/** 将完整工作目录拆成末级目录名与淡化父路径，兼容 Windows 反斜杠与 POSIX 斜杠。 */
function splitDirectoryPath(cwd: string): {
  readonly base: string
  readonly parent: string | undefined
} {
  const trimmed = cwd.replace(/[\\/]+$/u, '')
  if (trimmed === '') return { base: cwd, parent: undefined }
  const slashIndex = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  if (slashIndex <= 0) return { base: trimmed, parent: undefined }
  return {
    base: trimmed.slice(slashIndex + 1),
    parent: trimmed.slice(0, slashIndex),
  }
}

function EnvironmentSection({ environment }: { readonly environment: ChatRightEnvironment }) {
  const pathParts = environment.cwd ? splitDirectoryPath(environment.cwd) : null
  const folderTitle = environment.projectName ?? pathParts?.base ?? '未选择项目'
  const parentPath = pathParts?.parent
  const runtimeSummary = environment.effortLabel
    ? `${environment.modelLabel} · ${environment.effortLabel}`
    : environment.modelLabel

  return (
    <RailSection id="environment" title="环境" summary={runtimeSummary} defaultOpen>
      <ul className={styles.envList}>
        <li
          className={styles.envRow}
          title={
            environment.engineLabel
              ? `${environment.engineLabel} · ${runtimeSummary}`
              : runtimeSummary
          }
        >
          {environment.kind === 'acp' ? (
            <Bot size={14} className={styles.envIcon} aria-hidden="true" />
          ) : (
            <Cpu size={14} className={styles.envIcon} aria-hidden="true" />
          )}
          <span className={styles.envText}>
            <span className={styles.envPrimary}>{environment.modelLabel}</span>
            {environment.effortLabel && (
              <span className={styles.envEffort}>{environment.effortLabel}</span>
            )}
          </span>
          {environment.running && (
            <span className={styles.runningDot} aria-label="运行中" title="运行中" />
          )}
          {environment.engineLabel && (
            <span className={styles.envBadge}>{environment.engineLabel}</span>
          )}
        </li>
        <li className={styles.envRow} title={environment.cwd ?? folderTitle}>
          <Folder size={14} className={styles.envIcon} aria-hidden="true" />
          <span className={styles.envText}>
            <span className={styles.envPrimary}>{folderTitle}</span>
            {parentPath && <span className={styles.envSecondary}>· {parentPath}</span>}
          </span>
        </li>
        {(environment.branch || environment.permissionLabel) && (
          <li className={styles.envRow}>
            {environment.branch ? (
              <GitBranch size={14} className={styles.envIcon} aria-hidden="true" />
            ) : (
              <ShieldCheck size={14} className={styles.envIcon} aria-hidden="true" />
            )}
            <span className={styles.envText}>
              <span className={styles.envPrimary}>
                {environment.branch ?? environment.permissionLabel}
              </span>
            </span>
            {environment.branch && environment.permissionLabel && (
              <span className={styles.envBadge}>{environment.permissionLabel}</span>
            )}
          </li>
        )}
        {(environment.queuedCount ?? 0) > 0 && (
          <li className={styles.envRow}>
            <Clock size={14} className={styles.envIcon} aria-hidden="true" />
            <span className={styles.envText}>
              <span className={styles.envSecondary}>
                待发队列 {String(environment.queuedCount)} 条
              </span>
            </span>
          </li>
        )}
      </ul>
    </RailSection>
  )
}

/** 右侧会话概览面板属性。 */
export interface ChatRightPanelProps {
  readonly values: Record<string, unknown>
  readonly context: ReturnType<typeof readChatContext>
  readonly projectScopeKey: string
  readonly environment?: ChatRightEnvironment | undefined
  readonly acpUsage?: AcpSessionUsage | null | undefined
  readonly acpQuota?: AcpAccountQuotaSnapshot | null | undefined
  readonly acpQuotaLoading?: boolean | undefined
  readonly acpQuotaSupported?: boolean | undefined
  readonly acpModels?: readonly AcpOptionItem[] | undefined
  readonly onRefreshAcpQuota?: (() => void) | undefined
  readonly metadata?: readonly { readonly label: string; readonly value: string }[] | undefined
}

/** 渲染右侧浮岛「会话概览」内容：环境、上下文与用量、ACP 额度、插件变更摘要及次级元数据。 */
export function ChatRightPanel({
  values,
  context,
  projectScopeKey,
  environment,
  acpUsage = null,
  acpQuota = null,
  acpQuotaLoading = false,
  acpQuotaSupported = false,
  acpModels,
  onRefreshAcpQuota,
  metadata,
}: ChatRightPanelProps) {
  const usage = parseHubTokenUsage(values.tokenUsage)
  const breakdown = parseHubContextBreakdown(values.contextBreakdown)
  const stats = parseHubStats(values.sessionStats)
  const hubContext: HubContext = {
    projectedTokens: context.projected,
    window: context.windowSize,
    percent: context.contextPercent,
    ...(context.awaitingUsage ? { awaitingUsage: true as const } : {}),
    ...(context.nativeCompaction ? { nativeCompaction: true as const } : {}),
  }

  return (
    <div className={styles.panel} data-chat-right-panel="true">
      {environment !== undefined && <EnvironmentSection environment={environment} />}
      <ContextSection
        context={hubContext}
        breakdown={breakdown}
        usage={usage}
        stats={stats}
        acpUsage={acpUsage}
      />
      {environment?.kind === 'acp' && (
        <QuotaSection
          quota={acpQuota}
          loading={acpQuotaLoading}
          supported={acpQuotaSupported}
          currentModelName={environment.modelLabel}
          models={acpModels}
          onRefresh={onRefreshAcpQuota}
        />
      )}
      <PluginActions name="session.info" scopeKey={projectScopeKey} />
      {metadata !== undefined && metadata.length > 0 && (
        <RailSection
          id="session-details"
          title="会话详情"
          summary={metadata[0]?.value}
          defaultOpen={false}
        >
          <dl className={styles.metaList}>
            {metadata.map(item => (
              <div key={item.label} style={{ display: 'contents' }}>
                <dt>{item.label}</dt>
                <dd title={item.value}>{item.value}</dd>
              </div>
            ))}
          </dl>
        </RailSection>
      )}
    </div>
  )
}
