/**
 * 内置「ACP 外部代理」界面插件：注册 ACP 主浮岛、视图模式与非 ACP 视图下的全局错误提示，复用普通对话左侧栏。
 * 运行在 renderer；注册副作用随前端 Cordis 生命周期自动回收。
 */
import type { Context, Plugin } from '@deepseek-ai/cordis'
import { Bot } from 'lucide-react'
import { useOptionalAcp } from '../../features/acp/AcpProvider.tsx'
import { AcpWorkspace } from '../../features/acp/AcpWorkspace.tsx'
import { useWorkspaceSelector } from '../../hooks/useWorkspaceSelector.ts'
import { ChatLeftPanel } from '../../pages/workspace/components/leftpanel/chat-leftpanel/index.tsx'
import { AppAlert } from '../../shared/ui/AppAlert.tsx'

function AcpWorkspaceAlertBanner({
  message,
  onClose,
}: {
  readonly message: string
  readonly onClose: () => void
}) {
  const activeView = useWorkspaceSelector(snapshot => snapshot.activeView)
  // 在 ACP 视图（底部 AcpComposer）与插件管理页（AcpPluginSettings 内联告警）均已有局部错误提示，
  // 仅在其余视图经全局提示槽浮出，避免重复渲染或打开历史会话失败时静默无反馈。
  if (activeView === 'acp' || activeView === 'plugins') return null
  return (
    <AppAlert tone="error" title="ACP 会话操作失败" dismissAfterMs={8_000} onClose={onClose}>
      {message}
    </AppAlert>
  )
}

/** 非 ACP 视图下展示 ACP 会话操作失败提示；无错误时不订阅工作台快照。 */
export function AcpWorkspaceAlert() {
  const acp = useOptionalAcp()
  if (!acp?.error) return null
  return <AcpWorkspaceAlertBanner message={acp.error} onClose={acp.clearError} />
}

/** MyDSH 内置通用 ACP 界面插件。 */
export const acpUi: Plugin = {
  name: 'mydsh.acp-ui',
  inject: ['mydshSlots'],
  apply(ctx: Context) {
    ctx.mydshSlots.registerIsland({
      id: 'acp',
      label: 'ACP 工作区',
      icon: Bot,
      component: AcpWorkspace,
      placements: ['main'],
      scope: 'window',
      ariaLabel: 'ACP 工作区',
      order: 1.5,
    })
    ctx.mydshSlots.registerMode({
      id: 'acp',
      label: 'ACP',
      icon: Bot,
      mainIslandId: 'acp',
      left: ChatLeftPanel,
      defaultRightIslandId: 'session-info',
      showComposer: true,
      order: 1.5,
    })
    ctx.mydshSlots.registerAction('workspace.alerts', 'acp-error', AcpWorkspaceAlert)
  },
}
