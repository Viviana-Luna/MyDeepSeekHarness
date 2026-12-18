/**
 * 工作台左上角统一开关菜单装配器：在 macOS 与 Windows 上将工作标签新建/平铺动作、应用设置与窗口控制收口至同一入口。
 * 运行在 renderer；同时供左侧展开态顶行与收起态窄模式栏复用，避免双处重复拼装菜单项。
 */
import { useTabCreateActions } from '../../../features/workspace-tabs/useTabCreateActions.ts'
import { WindowMenuButton } from '../../../features/window/WindowControls.tsx'
import { useWorkspaceStore } from '../../../hooks/useWorkspace.ts'
import { useWorkspaceSelector } from '../../../hooks/useWorkspaceSelector.ts'

/** 挂载于工作台左上角的开关式应用与窗口菜单。 */
export function WorkspaceWindowMenu({ className }: { readonly className?: string | undefined }) {
  const store = useWorkspaceStore()
  const shortcuts = useWorkspaceSelector(snapshot => snapshot.settings?.shortcuts)
  const { items, tabCount, createTab, openOverview } = useTabCreateActions()
  return (
    <WindowMenuButton
      className={className}
      shortcuts={shortcuts}
      tabActions={{
        items,
        onCreateTab: createTab,
        onOpenOverview: openOverview,
        overviewDisabled: tabCount === 0,
      }}
      onOpenSettings={() => {
        store.openSettings()
      }}
    />
  )
}
