/**
 * 主进程原生应用菜单与版本更新检查控制器。
 *
 * 构建 macOS / Windows 应用菜单，将标签页快捷键转发给当前窗口，并将检查更新入口
 * 委托给主进程更新控制器；应用退出时由 `dispose()` 取消状态订阅。
 */

import {
  app,
  Menu,
  type BrowserWindow,
  type MenuItem,
  type MenuItemConstructorOptions,
} from 'electron'

/** 安装原生应用菜单的输入参数。 */
export interface ApplicationMenuInstallOptions {
  readonly window: BrowserWindow
  readonly onCheckForUpdates: () => void
  readonly subscribeUpdateChecking: (listener: (checking: boolean) => void) => () => void
  readonly onOpenSettings: () => void
}

/** 已安装的应用菜单句柄与生命周期释放方法。 */
export interface InstalledApplicationMenu {
  readonly applicationMenu: Menu
  readonly appearanceMenuItem: MenuItem
  readonly updateMenuItem: MenuItem
  dispose(): void
}

function sendWorkspaceTabAction(
  window: BrowserWindow,
  action: 'close' | 'overview' | 'save',
): void {
  if (window.isDestroyed() || window.webContents.isDestroyed()) return
  window.webContents.send('mydsh:workspace:tab-action', { action })
}

function buildMacMenuTemplate(
  window: BrowserWindow,
  settingsAccelerator: string,
  onCheckForUpdates: () => void,
  onOpenSettings: () => void,
): MenuItemConstructorOptions[] {
  return [
    {
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        {
          id: 'check-for-updates',
          label: '检查更新…',
          click: onCheckForUpdates,
        },
        {
          id: 'desktop-appearance',
          label: '设置…',
          accelerator: settingsAccelerator,
          enabled: false,
          click: onOpenSettings,
        },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    // 标签快捷键统一路由到 renderer 的焦点窗格，窗口关闭继续走原生命周期。
    {
      label: '文件',
      submenu: [
        {
          label: '保存文件',
          accelerator: 'CommandOrControl+S',
          click: () => sendWorkspaceTabAction(window, 'save'),
        },
        {
          label: '关闭当前标签',
          accelerator: 'CommandOrControl+W',
          click: () => sendWorkspaceTabAction(window, 'close'),
        },
        {
          label: '平铺选择标签',
          accelerator: 'CommandOrControl+Shift+O',
          click: () => sendWorkspaceTabAction(window, 'overview'),
        },
        { role: 'close', label: '关闭窗口', accelerator: 'CommandOrControl+Shift+W' },
      ],
    },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
  ]
}

function buildWindowsMenuTemplate(
  window: BrowserWindow,
  settingsAccelerator: string,
  onCheckForUpdates: () => void,
  onOpenSettings: () => void,
): MenuItemConstructorOptions[] {
  return [
    {
      label: '文件',
      submenu: [
        {
          label: '保存文件',
          accelerator: 'CommandOrControl+S',
          click: () => sendWorkspaceTabAction(window, 'save'),
        },
        {
          label: '关闭当前标签',
          accelerator: 'CommandOrControl+W',
          click: () => sendWorkspaceTabAction(window, 'close'),
        },
        {
          label: '平铺选择标签',
          accelerator: 'CommandOrControl+Shift+O',
          click: () => sendWorkspaceTabAction(window, 'overview'),
        },
        {
          id: 'check-for-updates',
          label: '检查更新…',
          click: onCheckForUpdates,
        },
        { type: 'separator' },
        {
          id: 'desktop-appearance',
          label: '设置…',
          accelerator: settingsAccelerator,
          enabled: false,
          click: onOpenSettings,
        },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
  ]
}

/** 构建并挂载桌面应用菜单。 */
export function installApplicationMenu(
  options: ApplicationMenuInstallOptions,
): InstalledApplicationMenu {
  const { window, onCheckForUpdates, subscribeUpdateChecking, onOpenSettings } = options
  const settingsAccelerator = process.platform === 'darwin' ? 'Command+,' : 'Ctrl+,'
  const template =
    process.platform === 'darwin'
      ? buildMacMenuTemplate(window, settingsAccelerator, onCheckForUpdates, onOpenSettings)
      : buildWindowsMenuTemplate(window, settingsAccelerator, onCheckForUpdates, onOpenSettings)
  const applicationMenu = Menu.buildFromTemplate(template)
  const appearanceMenuItem = applicationMenu.getMenuItemById('desktop-appearance')
  const updateMenuItem = applicationMenu.getMenuItemById('check-for-updates')
  if (appearanceMenuItem === null) throw new Error('无法创建设置菜单')
  if (updateMenuItem === null) throw new Error('无法创建检查更新菜单')
  Menu.setApplicationMenu(applicationMenu)

  const unsubscribeChecking = subscribeUpdateChecking(checking => {
    updateMenuItem.label = checking ? '正在检查更新…' : '检查更新…'
    updateMenuItem.enabled = !checking
  })

  return {
    applicationMenu,
    appearanceMenuItem,
    updateMenuItem,
    dispose() {
      unsubscribeChecking()
    },
  }
}
