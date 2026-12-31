/**
 * 主进程系统托盘控制器（Windows 通知区域 / macOS 菜单栏）。
 *
 * 在非验收模式下挂载常驻托盘图标与右键菜单，支持关闭窗口后保持后台运行，
 * 并提供恢复窗口、新建聊天与彻底退出入口；应用退出时由 `dispose()` 销毁托盘图标。
 */

import { Menu, Tray, type MenuItemConstructorOptions, type NativeImage } from 'electron'
import { PRODUCT_NAME } from '../../shared/product.ts'

/** 托盘实例的最小运行时契约，便于单元测试注入替身。 */
export interface TrayLike {
  setToolTip(toolTip: string): void
  setContextMenu(menu: Menu | null): void
  on(event: 'click' | 'double-click', listener: () => void): unknown
  removeAllListeners(): unknown
  isDestroyed(): boolean
  destroy(): void
}

/** 安装系统托盘的输入参数。 */
export interface AppTrayOptions {
  readonly icon: NativeImage
  readonly enabled: boolean
  readonly productName?: string
  readonly platform?: NodeJS.Platform
  readonly onShowWindow: () => void
  readonly onNewChat: () => void
  readonly onRequestQuit: () => void
  readonly createTray?: (icon: NativeImage) => TrayLike
  readonly buildMenu?: (template: MenuItemConstructorOptions[]) => Menu
}

/** 已安装的系统托盘控制器实例。 */
export interface AppTrayController {
  readonly active: boolean
  dispose(): void
}

function resolveTrayIcon(icon: NativeImage, platform: NodeJS.Platform): NativeImage {
  if (typeof icon.resize !== 'function') return icon
  // macOS 菜单栏与 Windows 通知栏尺寸基准不同，按平台缩放保证高分屏下清晰不糊。
  const size = platform === 'darwin' ? 18 : 32
  return icon.resize({ width: size, height: size, quality: 'best' })
}

function buildTrayMenuTemplate(
  options: AppTrayOptions,
  productName: string,
): MenuItemConstructorOptions[] {
  return [
    {
      label: `显示 ${productName}`,
      click: options.onShowWindow,
    },
    {
      label: '新建聊天',
      click: options.onNewChat,
    },
    { type: 'separator' },
    {
      label: `退出 ${productName}`,
      click: options.onRequestQuit,
    },
  ]
}

/**
 * 安装跨平台系统托盘图标；验收模式或托盘初始化失败时安全降级为非激活空控制器。
 */
export function installAppTray(options: AppTrayOptions): AppTrayController {
  if (!options.enabled) {
    return { active: false, dispose() {} }
  }
  const platform = options.platform ?? process.platform
  const createTray = options.createTray ?? ((image: NativeImage) => new Tray(image))
  const buildMenu =
    options.buildMenu ??
    ((template: MenuItemConstructorOptions[]) => Menu.buildFromTemplate(template))

  const productName = options.productName ?? PRODUCT_NAME
  let tray: TrayLike | undefined
  let disposed = false
  try {
    tray = createTray(resolveTrayIcon(options.icon, platform))
    tray.setToolTip(productName)
    tray.setContextMenu(buildMenu(buildTrayMenuTemplate(options, productName)))
    // macOS 点击菜单栏图标默认展开上下文菜单；Windows 等平台单击/双击直接唤回主窗口。
    if (platform !== 'darwin') {
      tray.on('click', options.onShowWindow)
      tray.on('double-click', options.onShowWindow)
    }
  } catch (error) {
    if (tray !== undefined && !tray.isDestroyed()) {
      try {
        tray.removeAllListeners()
        tray.destroy()
      } catch {
        // 忽略初始化失败后的二次清理异常，避免覆盖根因警告。
      }
    }
    console.warn('初始化系统托盘失败，关闭窗口将直接退出应用：', error)
    return { active: false, dispose() {} }
  }

  return {
    active: true,
    dispose() {
      if (disposed || tray === undefined) return
      disposed = true
      try {
        tray.removeAllListeners()
        if (!tray.isDestroyed()) tray.destroy()
      } catch (error) {
        console.warn('销毁系统托盘失败：', error)
      }
    },
  }
}
