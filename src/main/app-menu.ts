/**
 * 主进程原生应用菜单与版本更新检查控制器。
 *
 * 构建 macOS / Windows 应用菜单，将标签页快捷键转发给当前窗口，并将检查更新入口
 * 委托给主进程更新控制器；应用退出时由 `dispose()` 取消状态订阅。
 */

import {
  app,
  Menu,
  webContents,
  type BrowserWindow,
  type MenuItem,
  type MenuItemConstructorOptions,
} from 'electron'
import { focusPrimaryWindow } from './lifecycle/app-lifecycle.ts'

/** 安装原生应用菜单的输入参数。 */
export interface ApplicationMenuInstallOptions {
  readonly window: BrowserWindow
  readonly onCheckForUpdates: () => void
  readonly subscribeUpdateChecking: (listener: (checking: boolean) => void) => () => void
  readonly onOpenSettings: () => void
  readonly onToggleFullScreen?: (() => void) | undefined
}

/** 已安装的应用菜单句柄与生命周期释放方法。 */
export interface InstalledApplicationMenu {
  readonly applicationMenu: Menu
  readonly appearanceMenuItem: MenuItem
  readonly updateMenuItem: MenuItem
  dispose(): void
}

/** 支持从主进程菜单或托盘派发至 renderer 的工作标签动作。 */
export type WorkspaceTabMenuAction =
  'close' | 'overview' | 'save' | 'new-session' | 'new-terminal' | 'new-browser'

/** 向主窗口派发工作标签动作；从托盘或隐藏态新建标签时先唤回并聚焦主窗口。 */
export function sendWorkspaceTabAction(
  window: BrowserWindow,
  action: WorkspaceTabMenuAction,
): void {
  if (window.isDestroyed() || window.webContents.isDestroyed()) return
  const isOffscreen =
    typeof window.webContents.isOffscreen === 'function' && window.webContents.isOffscreen()
  if (
    !isOffscreen &&
    (action === 'new-session' || action === 'new-terminal' || action === 'new-browser') &&
    (!window.isVisible() || window.isMinimized())
  ) {
    focusPrimaryWindow(window)
  }
  window.webContents.send('mydsh:workspace:tab-action', { action })
}

const CHECK_SELECT_ALL_SCOPE_SCRIPT = `(() => {
  const el = document.activeElement
  if (!(el instanceof HTMLElement)) return false
  if (el.tagName === 'TEXTAREA' || el.isContentEditable) return true
  if (el.tagName === 'INPUT') {
    return ![
      'button',
      'checkbox',
      'radio',
      'range',
      'color',
      'file',
      'hidden',
      'image',
      'submit',
      'reset',
    ].includes(el.type.toLowerCase())
  }
  return el.closest('.cm-editor, .xterm') !== null
})()`

function triggerScopedSelectAll(window: BrowserWindow): void {
  const focused = webContents.getFocusedWebContents()
  if (focused === null || focused.isDestroyed()) return
  // 内置浏览器页面与 DevTools 保持网页级全选语义；主工作台仅在可编辑控件或编辑器聚焦时全选。
  if (
    window.isDestroyed() ||
    window.webContents.isDestroyed() ||
    focused.id !== window.webContents.id
  ) {
    focused.selectAll()
    return
  }
  void focused
    .executeJavaScript(CHECK_SELECT_ALL_SCOPE_SCRIPT, true)
    .then(allowed => {
      if (allowed === true && !focused.isDestroyed()) focused.selectAll()
    })
    .catch(() => {})
}

function buildEditMenu(window: BrowserWindow, isMac: boolean): MenuItemConstructorOptions {
  // 键盘 Ctrl/Cmd+A 统一交给 Chromium 与 renderer 选择守卫（及 CodeMirror Mod-a / xterm）处理，
  // 避免菜单自定义 click 快捷键在 macOS 抢先拦截导致虚拟滚动编辑器只能选中视口 DOM。
  const selectAllItem: MenuItemConstructorOptions = isMac
    ? { role: 'selectAll', label: '全选' }
    : {
        label: '全选',
        accelerator: 'CommandOrControl+A',
        registerAccelerator: false,
        click: () => triggerScopedSelectAll(window),
      }
  return {
    label: '编辑',
    submenu: isMac
      ? [
          { role: 'undo', label: '撤销' },
          { role: 'redo', label: '重做' },
          { type: 'separator' },
          { role: 'cut', label: '剪切' },
          { role: 'copy', label: '复制' },
          { role: 'paste', label: '粘贴' },
          { role: 'pasteAndMatchStyle', label: '粘贴并匹配样式' },
          { role: 'delete', label: '删除' },
          selectAllItem,
        ]
      : [
          { role: 'undo', label: '撤销' },
          { role: 'redo', label: '重做' },
          { type: 'separator' },
          { role: 'cut', label: '剪切' },
          { role: 'copy', label: '复制' },
          { role: 'paste', label: '粘贴' },
          { role: 'delete', label: '删除' },
          { type: 'separator' },
          selectAllItem,
        ],
  }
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
        { type: 'separator' },
        {
          label: '新建聊天',
          accelerator: 'CommandOrControl+T',
          click: () => sendWorkspaceTabAction(window, 'new-session'),
        },
        {
          label: '新建终端',
          click: () => sendWorkspaceTabAction(window, 'new-terminal'),
        },
        {
          label: '新建浏览器',
          click: () => sendWorkspaceTabAction(window, 'new-browser'),
        },
        { type: 'separator' },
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
    buildEditMenu(window, true),
    { role: 'viewMenu' },
    { role: 'windowMenu' },
  ]
}

function buildWindowsViewMenu(onToggleFullScreen?: () => void): MenuItemConstructorOptions {
  // Windows 无厚边框窗口由状态机协调全屏与最大化切换，避免内置 togglefullscreen 角色绕过还原矩形保护。
  return {
    label: '视图',
    submenu: [
      { role: 'reload', label: '重新加载' },
      { role: 'forceReload', label: '强制重新加载' },
      { role: 'toggleDevTools', label: '开发者工具' },
      { type: 'separator' },
      { role: 'resetZoom', label: '实际大小' },
      { role: 'zoomIn', label: '放大' },
      { role: 'zoomOut', label: '缩小' },
      { type: 'separator' },
      ...(onToggleFullScreen === undefined
        ? [{ role: 'togglefullscreen' as const, label: '切换全屏' }]
        : [
            {
              label: '切换全屏',
              accelerator: 'F11',
              click: () => {
                try {
                  onToggleFullScreen()
                } catch {
                  // 忽略不可全屏小窗的菜单全屏请求。
                }
              },
            },
          ]),
    ],
  }
}

function buildWindowsMenuTemplate(params: {
  readonly window: BrowserWindow
  readonly settingsAccelerator: string
  readonly onCheckForUpdates: () => void
  readonly onOpenSettings: () => void
  readonly onToggleFullScreen?: (() => void) | undefined
}): MenuItemConstructorOptions[] {
  const { window, settingsAccelerator, onCheckForUpdates, onOpenSettings, onToggleFullScreen } =
    params
  return [
    {
      label: '文件',
      submenu: [
        {
          label: '保存文件',
          accelerator: 'CommandOrControl+S',
          click: () => sendWorkspaceTabAction(window, 'save'),
        },
        { type: 'separator' },
        {
          label: '新建聊天',
          accelerator: 'CommandOrControl+T',
          click: () => sendWorkspaceTabAction(window, 'new-session'),
        },
        {
          label: '新建终端',
          click: () => sendWorkspaceTabAction(window, 'new-terminal'),
        },
        {
          label: '新建浏览器',
          click: () => sendWorkspaceTabAction(window, 'new-browser'),
        },
        { type: 'separator' },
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
    buildEditMenu(window, false),
    buildWindowsViewMenu(onToggleFullScreen),
    { role: 'windowMenu' },
  ]
}

/** 构建并挂载桌面应用菜单。 */
export function installApplicationMenu(
  options: ApplicationMenuInstallOptions,
): InstalledApplicationMenu {
  const { window, onCheckForUpdates, subscribeUpdateChecking, onOpenSettings, onToggleFullScreen } =
    options
  const settingsAccelerator = process.platform === 'darwin' ? 'Command+,' : 'Ctrl+,'
  const template =
    process.platform === 'darwin'
      ? buildMacMenuTemplate(window, settingsAccelerator, onCheckForUpdates, onOpenSettings)
      : buildWindowsMenuTemplate({
          window,
          settingsAccelerator,
          onCheckForUpdates,
          onOpenSettings,
          onToggleFullScreen,
        })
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
