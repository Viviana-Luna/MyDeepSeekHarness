/**
 * 工作区模式视图状态机：计算切换工作区模式时左右两侧面板的临时折叠与恢复策略。
 * 运行在 renderer；纯函数模块，不持有外部资源或持久存储句柄。
 */

/** 模式标识由已加载界面插件注册；内置模式沿用既有标识，外部扩展使用独立命名空间。 */
export type WorkspaceView = string

/** 工作台左右两侧浮岛面板的折叠可见性快照。 */
export interface PanelVisibility {
  navigationCollapsed: boolean
  informationCollapsed: boolean
}

/** 参与工作区模式切换计算的当前视图与面板状态。 */
export interface WorkspaceViewState extends PanelVisibility {
  activeView: WorkspaceView
}

/** 工作区模式切换后的状态补丁与待恢复的侧栏可见性快照。 */
export interface WorkspaceViewTransition {
  patch: Partial<WorkspaceViewState>
  restore: PanelVisibility | null
}

/**
 * 计算模式切换后的展示补丁：进入要求临时收起的模式时暂存用户原侧栏状态，离开后按暂存值恢复。
 * 本函数只输出瞬时视图补丁，不改写持久化布局偏好，也不触发任何动效或 DOM 副作用。
 */
export function transitionWorkspaceView(
  current: WorkspaceViewState,
  restore: PanelVisibility | null,
  view: WorkspaceView,
  collapsePanelsOnEnter: boolean | 'right',
): WorkspaceViewTransition {
  if (current.activeView === view) {
    return { patch: { activeView: view }, restore }
  }

  const baseline: PanelVisibility = restore ?? {
    navigationCollapsed: current.navigationCollapsed,
    informationCollapsed: current.informationCollapsed,
  }

  if (!collapsePanelsOnEnter) {
    return {
      patch: {
        activeView: view,
        navigationCollapsed: baseline.navigationCollapsed,
        informationCollapsed: baseline.informationCollapsed,
      },
      restore: null,
    }
  }

  const navigationCollapsed = collapsePanelsOnEnter === true ? true : baseline.navigationCollapsed
  return {
    patch: {
      activeView: view,
      navigationCollapsed,
      informationCollapsed: true,
    },
    restore: baseline,
  }
}
