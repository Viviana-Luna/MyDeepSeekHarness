/**
 * 工作台左上角统一开关菜单装配器：在 Windows 上将工作标签新建动作、应用设置与窗口控制收口至同一入口；
 * macOS 已有原生顶部菜单栏与原生红绿灯，不再在左上角叠加圆形菜单按钮。
 * 运行在 renderer；同时供 Windows 左侧展开态顶行与收起态窄模式栏复用，避免双处重复拼装菜单项。
 */
import { resolveBrowserPlatform } from '../../../../../shared/shortcuts.ts'
import { useTabCreateActions } from '../../../features/workspace-tabs/useTabCreateActions.ts'
import { WindowMenuButton } from '../../../features/window/WindowControls.tsx'
import { useWorkspaceStore } from '../../../hooks/useWorkspace.ts'
import { useWorkspaceSelector } from '../../../hooks/useWorkspaceSelector.ts'

/** 判断当前桌面平台是否应在工作台左上角挂载开关式工作台菜单按钮（macOS 隐藏，Windows 保留）。 */
export function shouldShowWorkspaceWindowMenu(platform?: string): boolean {
  const resolved =
    platform ??
    (typeof document !== 'undefined' &&
    (document.documentElement.dataset.platform === 'darwin' ||
      document.documentElement.dataset.platform === 'win32')
      ? document.documentElement.dataset.platform
      : resolveBrowserPlatform())
  return resolved !== 'darwin'
}

function WorkspaceWindowMenuInner({ className }: { readonly className?: string | undefined }) {
  const store = useWorkspaceStore()
  const shortcuts = useWorkspaceSelector(snapshot => snapshot.settings?.shortcuts)
  const { items, createTab } = useTabCreateActions()
  return (
    <WindowMenuButton
      className={className}
      shortcuts={shortcuts}
      tabActions={{
        items,
        onCreateTab: createTab,
      }}
      onOpenSettings={() => {
        store.openSettings()
      }}
    />
  )
}

/** 挂载于 Windows 工作台左上角的开关式应用与窗口菜单；macOS 直接返回空节点，不订阅工作台状态。 */
export function WorkspaceWindowMenu({ className }: { readonly className?: string | undefined }) {
  if (!shouldShowWorkspaceWindowMenu()) return null
  return <WorkspaceWindowMenuInner className={className} />
}
