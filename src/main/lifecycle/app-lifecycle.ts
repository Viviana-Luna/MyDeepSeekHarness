/**
 * 主窗口唤醒辅助：运行在 Electron 主进程，负责在二次启动或工作台就绪时将主窗口恢复至前台并聚焦。
 * 本模块仅调用传入窗口句柄的生命周期方法，不持有系统资源。
 */

/** 支持检查存活状态并执行恢复、显示与聚焦操作的主窗口最小契约。 */
export interface PrimaryWindow {
  isDestroyed(): boolean
  isMinimized(): boolean
  isVisible(): boolean
  restore(): void
  show(): void
  focus(): void
}

function isActivatableWindow(target: PrimaryWindow | undefined): target is PrimaryWindow {
  return target !== undefined && !target.isDestroyed()
}

/**
 * 唤醒并聚焦当前主窗口；若窗口尚未创建或已经销毁则返回 false，供调用方记录待处理唤醒状态。
 */
export function focusPrimaryWindow(window: PrimaryWindow | undefined): boolean {
  if (!isActivatableWindow(window)) return false
  if (window.isMinimized()) window.restore()
  if (!window.isVisible()) window.show()
  window.focus()
  return true
}
