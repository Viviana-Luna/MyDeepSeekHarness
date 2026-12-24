/** Remote 客户端只引用此纯类型子路径，不加载 Cordis 后台服务与 Node 实现。 */
export type * from '../../../src/runtime/workspace/contracts.ts'
export type * from '../../../src/runtime/workspace/project-service.ts'
export type * from '../../../src/runtime/workspace/workspace-index-service.ts'
export type { GitAiAnalysis, GitAiExecution } from '../../../src/shared/git-ai.ts'
export type { GitAiAnalysisRequest } from './git-ai-model.ts'
export type { GitAiPlan, GitAiPlanBatch } from '../../../src/runtime/workspace/git-ai-plan.ts'
export type {
  GitAiScope,
  GitAiChange,
  GitAiChanges,
  GitAiExcludedChange,
} from '../../../src/runtime/workspace/git-ai-changes.ts'
export type { DesktopFileReferenceCandidate } from '../../../src/shared/file-references.ts'
export type { DesktopProjectEvent } from '../../../src/shared/project-events.ts'
export type {
  DesktopTerminalCreateRequest,
  DesktopTerminalDescriptor,
  DesktopTerminalEvent,
  DesktopTerminalKind,
} from '../../../src/shared/terminal.ts'
export type { ProjectTaskLaunch } from '../../../src/shared/project-tasks.ts'
export type {
  DesktopManagedProject,
  DesktopProjectDeleteResult,
  DesktopProjectDeleteSessionAction,
} from '../../../src/shared/projects.ts'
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
  GitHubPullRequestFile,
  GitHubPullRequestSummary,
  GitHubRepoRef,
  GitHubReviewEvent,
  GitHubReviewItem,
  GitHubReviewPrRequest,
  GitHubSavePatRequest,
} from '../../../src/shared/github.ts'
