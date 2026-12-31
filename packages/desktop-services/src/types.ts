/**
 * `@mydsh/desktop-services/types` 纯类型子路径入口：供 Typert Remote 客户端声明、
 * Electron 主进程与 renderer 安全引用业务数据结构，绝不引入 Cordis 后台实现或 Node 模块。
 */

export type * from '../../../src/runtime/workspace/contracts.ts'
export type * from '../../../src/runtime/workspace/project-service.ts'
export type * from '../../../src/runtime/workspace/workspace-index-service.ts'

export type {
  GitAiChange,
  GitAiChanges,
  GitAiExcludedChange,
  GitAiScope,
} from '../../../src/runtime/workspace/git-ai-changes.ts'
export type { GitAiPlan, GitAiPlanBatch } from '../../../src/runtime/workspace/git-ai-plan.ts'
export type { GitAiAnalysis, GitAiExecution } from '../../../src/shared/git-ai.ts'
export type { GitAiAnalysisRequest } from './git-ai-model.ts'

export type { DesktopFileReferenceCandidate } from '../../../src/shared/file-references.ts'
export type { DesktopProjectEvent } from '../../../src/shared/project-events.ts'
export type { ProjectTaskLaunch } from '../../../src/shared/project-tasks.ts'
export type {
  DesktopManagedProject,
  DesktopProjectDeleteResult,
  DesktopProjectDeleteSessionAction,
} from '../../../src/shared/projects.ts'
export type {
  DesktopTerminalCreateRequest,
  DesktopTerminalDescriptor,
  DesktopTerminalEvent,
  DesktopTerminalKind,
} from '../../../src/shared/terminal.ts'

export type {
  DesktopJobChannel,
  DesktopJobChunk,
  DesktopJobKillResult,
  DesktopJobOutputRead,
  DesktopJobStatus,
  DesktopJobStreamEvent,
  DesktopJobSummary,
} from '../../../src/shared/command-jobs.ts'
export type {
  DesktopSessionActivity,
  DesktopSessionPhase,
} from '../../../src/shared/notifications.ts'
export type {
  DesktopHandoffBuildRequest,
  DesktopHandoffBuildResult,
  DesktopHandoffContextElements,
  DesktopSessionReadOptions,
  DesktopSessionRefCandidate,
  DesktopSessionSnapshotRead,
  DesktopSessionTurnPreview,
} from '../../../src/shared/session-handoff.ts'

export type {
  GitWorktreeAttachRequest,
  GitWorktreeCreateMode,
  GitWorktreeCreateRequest,
  GitWorktreeCreateResult,
  GitWorktreeEntry,
  GitWorktreeListResult,
  GitWorktreePruneResult,
  GitWorktreeRemoveRequest,
  GitWorktreeRemoveResult,
  GitWorktreeRevealRequest,
  GitWorktreeSuggestPathRequest,
} from '../../../src/shared/git-worktree.ts'

export type {
  AcpSubagentAllowlistMode,
  NativeSubagentDetailSnapshot,
  NativeSubagentSummary,
  OrchestratedSubagentRun,
  OrchestratedSubagentStep,
  OrchestrationEvent,
  OrchestrationSettings,
  OrchestrationSettingsPatch,
} from '../../../src/shared/multi-agent.ts'
export type { OrchestrationRemoteConfig } from './orchestration-remote.ts'

export type {
  GitHubAuthSource,
  GitHubCheckRunItem,
  GitHubCommentIssueRequest,
  GitHubCommentItem,
  GitHubCreatePrRequest,
  GitHubIssueDetail,
  GitHubIssueSummary,
  GitHubPrChecksResult,
  GitHubProjectStatus,
  GitHubPullRequestDetail,
  GitHubPullRequestSummary,
  GitHubPullRequestFile,
  GitHubRepoRef,
  GitHubReviewEvent,
  GitHubReviewItem,
  GitHubReviewPrRequest,
  GitHubSavePatRequest,
} from '../../../src/shared/github.ts'

export type {
  ManagedSkillDetail,
  ManagedSkillEntry,
  ManagedSkillListResult,
  ManagedSkillSource,
  ManagedSkillToggleResult,
  McpDiscoveredTool,
  McpServerPublicConfig,
  McpServerRemoveResult,
  McpServerRuntimeStatus,
  McpServerSaveInput,
  McpServerViewItem,
  McpTransport,
} from '../../../src/shared/skills-mcp.ts'
