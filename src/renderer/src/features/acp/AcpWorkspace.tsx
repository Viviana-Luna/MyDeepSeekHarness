/**
 * ACP 模式主区空态：复用原生 `ConversationFrame`、`EmptyConversation` 与统一底部 `AcpComposer`，
 * 不再呈现独立欢迎卡片或顶部路径条，直接输入首条消息即可创建 ACP 会话并开始协作。
 * 运行在 renderer；不持有独立后台订阅。
 */
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { SessionPresetPicker } from '../../pages/workspace/components/rightpanel/chat-rightpanel/SessionPresetPicker.tsx'
import type { IslandPresentationProps } from '../../plugins/registry.ts'
import { ConversationFrame } from '../conversation/ConversationFrame.tsx'
import { EmptyConversation } from '../conversation/EmptyConversation.tsx'
import { AcpComposer } from './AcpComposer.tsx'
import { useAcp } from './AcpProvider.tsx'
import type { AcpEngineProfile, AcpProbeResult } from './acp-types.ts'
import './acp.css'

function describeEmptyState(input: {
  readonly projectName: string | null
  readonly profile: AcpEngineProfile | undefined
  readonly probe: AcpProbeResult | undefined
  readonly probing: boolean
}): string {
  const { projectName, profile, probe, probing } = input
  if (!projectName) return '在左上角打开或选择一个项目后，即可在此使用外部 ACP 引擎。'
  const engineName = profile?.name ?? 'ACP 引擎'
  if (probing) return `正在探测 ${engineName}，探测完成后可直接输入任务。`
  if (probe?.available) {
    const agent = probe.agentName ?? engineName
    const version = probe.agentVersion ? ` ${probe.agentVersion}` : ''
    return `${agent}${version} 已就绪 · 在下方输入第一条消息即可创建会话。`
  }
  if (probe && !probe.available) {
    return `${engineName} 暂未就绪（${probe.error ?? '未检测到可用 CLI'}），请前往插件管理 → ACP 外部代理重新探测或配置。`
  }
  return '在上方可切换 ACP 智能体或返回原生预设，下方选择权限与模型，发送首条消息后开始会话。'
}

/** ACP 模式未打开活动会话标签时展示的主区空态与底部输入区。 */
export function AcpWorkspace({ placement, visibility }: IslandPresentationProps) {
  const acp = useAcp()
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const realProjects = snapshot.projects.filter(
    item => item.source === 'workspace' || Boolean(item.cwd),
  )
  const workProject = snapshot.workProject ?? null
  const availableSpaces = workProject ? [workProject, ...realProjects] : realProjects
  const focusedProject =
    snapshot.selectedProjectId !== null
      ? availableSpaces.find(item => item.id === snapshot.selectedProjectId)
      : undefined
  const draftProject = acp.draftProjectId
    ? availableSpaces.find(item => item.id === acp.draftProjectId)
    : undefined
  const project = focusedProject ?? draftProject ?? realProjects[0] ?? workProject ?? undefined
  const activeProfile =
    acp.profiles.find(item => item.id === acp.selectedProfileId) ?? acp.profiles[0]
  const probe = activeProfile ? acp.probes[activeProfile.id] : undefined
  const isProbing = activeProfile !== undefined && acp.probingProfileId === activeProfile.id

  const title = project ? `在 ${project.name} 中开始 ACP 会话` : '从一个项目开始 ACP 会话'
  const description = describeEmptyState({
    projectName: project?.name ?? null,
    profile: activeProfile,
    probe,
    probing: isProbing,
  })

  return (
    <ConversationFrame
      width={placement === 'main' ? snapshot.conversationWidth : null}
      onWidthChange={
        placement === 'main'
          ? width => {
              store.setConversationWidth(width)
            }
          : undefined
      }
      overlayComposer
    >
      <EmptyConversation
        title={title}
        description={description}
        preset={<SessionPresetPicker acpDraft projectId={project?.id ?? null} />}
      />
      <AcpComposer
        sessionId={null}
        projectId={project?.id ?? null}
        projectReady={project !== undefined}
        visible={visibility === 'foreground'}
      />
    </ConversationFrame>
  )
}
