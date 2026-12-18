/**
 * 主进程原生应用菜单与版本更新检查控制器。
 *
 * 构建 macOS / Windows 应用菜单，将标签页与导航快捷键动态同步至用户快捷键设置，
 * 支持录制快捷键时暂停菜单加速键拦截；应用退出时由 `dispose()` 取消状态订阅。
 */

import {
  app,
  Menu,
  webContents,
  type BrowserWindow,
  type MenuItem,
  type MenuItemConstructorOptions,
} from 'electron'
import {
  resolveShortcut,
  type DesktopShortcutOverrides,
  type ShortcutActionId,
} from '../shared/shortcuts.ts'
import { focusPrimaryWindow } from './lifecycle/app-lifecycle.ts'

/** 安装原生应用菜单的输入参数。 */
export interface ApplicationMenuInstallOptions {
  readonly window: BrowserWindow
  readonly onCheckForUpdates: () => void
  readonly subscribeUpdateChecking: (listener: (checking: boolean) => void) => () => void
  readonly onOpenSettings: () => void
  readonly onToggleFullScreen?: (() => void) | undefined
  readonly onCloseWindow?: (() => void) | undefined
  readonly onRequestQuit?: ((triggeredByAccelerator: boolean) => void) | undefined
  readonly getShortcuts?: (() => DesktopShortcutOverrides | undefined) | undefined
}

/** 已安装的应用菜单句柄与生命周期释放方法。 */
export interface InstalledApplicationMenu {
  readonly applicationMenu: Menu
  readonly appearanceMenuItem: MenuItem
  readonly updateMenuItem: MenuItem
  updateShortcuts(overrides?: DesktopShortcutOverrides): void
  setShortcutCapture(capturing: boolean): void
  dispose(): void
}

/** 支持从主进程菜单或托盘派发至 renderer 的工作标签与导航动作。 */
export type WorkspaceTabMenuAction =
  | 'close'
  | 'overview'
  | 'save'
  | 'new-session'
  | 'new-terminal'
  | 'new-browser'
  | 'session-search'
  | 'open-work-mode'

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

interface MenuAcceleratorResolver {
  (id: ShortcutActionId): Pick<MenuItemConstructorOptions, 'accelerator' | 'registerAccelerator'>
}

function createMenuAcceleratorResolver(
  overrides: DesktopShortcutOverrides | undefined,
  capturing: boolean,
  platform: NodeJS.Platform,
): MenuAcceleratorResolver {
  return (id: ShortcutActionId) => {
    const accelerator = resolveShortcut(id, overrides, platform)
    if (accelerator === null) return {}
    return capturing ? { accelerator, registerAccelerator: false } : { accelerator }
  }
}

function buildFileSubmenuCore(
  window: BrowserWindow,
  accel: MenuAcceleratorResolver,
): MenuItemConstructorOptions[] {
  return [
    {
      label: '保存文件',
      ...accel('saveFile'),
      click: () => sendWorkspaceTabAction(window, 'save'),
    },
    { type: 'separator' },
    {
      label: '新建聊天',
      ...accel('newSession'),
      click: () => sendWorkspaceTabAction(window, 'new-session'),
    },
    {
      label: '新建终端',
      ...accel('newTerminal'),
      click: () => sendWorkspaceTabAction(window, 'new-terminal'),
    },
    {
      label: '新建浏览器',
      ...accel('newBrowser'),
      click: () => sendWorkspaceTabAction(window, 'new-browser'),
    },
    { type: 'separator' },
    {
      label: '搜索会话',
      ...accel('sessionSearch'),
      click: () => sendWorkspaceTabAction(window, 'session-search'),
    },
    {
      label: '切换到 Work 对话',
      ...accel('openWorkMode'),
      click: () => sendWorkspaceTabAction(window, 'open-work-mode'),
    },
    { type: 'separator' },
    {
      label: '关闭当前标签',
      ...accel('closeTab'),
      click: () => sendWorkspaceTabAction(window, 'close'),
    },
    {
      label: '平铺选择标签',
      ...accel('tabOverview'),
      click: () => sendWorkspaceTabAction(window, 'overview'),
    },
  ]
}

function buildMacMenuTemplate(params: {
  readonly window: BrowserWindow
  readonly accel: MenuAcceleratorResolver
  readonly onCheckForUpdates: () => void
  readonly onOpenSettings: () => void
  readonly onToggleFullScreen?: (() => void) | undefined
  readonly onCloseWindow?: (() => void) | undefined
  readonly onRequestQuit?: ((triggeredByAccelerator: boolean) => void) | undefined
}): MenuItemConstructorOptions[] {
  const {
    window,
    accel,
    onCheckForUpdates,
    onOpenSettings,
    onToggleFullScreen,
    onCloseWindow,
    onRequestQuit,
  } = params
  const closeItem: MenuItemConstructorOptions =
    onCloseWindow === undefined
      ? { role: 'close', label: '关闭窗口', ...accel('closeWindow') }
      : { label: '关闭窗口', ...accel('closeWindow'), click: onCloseWindow }
  return [
    {
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { id: 'check-for-updates', label: '检查更新…', click: onCheckForUpdates },
        {
          id: 'desktop-appearance',
          label: '设置…',
          ...accel('openSettings'),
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
        onRequestQuit === undefined
          ? { role: 'quit' }
          : {
              id: 'app-quit',
              label: `退出 ${app.name}`,
              accelerator: 'Command+Q',
              click: (_item, _focusedWindow, event) => {
                onRequestQuit(event.triggeredByAccelerator === true)
              },
            },
      ],
    },
    {
      label: '文件',
      submenu: [...buildFileSubmenuCore(window, accel), closeItem],
    },
    buildEditMenu(window, true),
    {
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
          ? [{ role: 'togglefullscreen' as const, label: '切换全屏', ...accel('toggleFullscreen') }]
          : [{ label: '切换全屏', ...accel('toggleFullscreen'), click: onToggleFullScreen }]),
      ],
    },
    { role: 'windowMenu' },
  ]
}

function buildWindowsViewMenu(
  accel: MenuAcceleratorResolver,
  onToggleFullScreen?: () => void,
): MenuItemConstructorOptions {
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
        ? [{ role: 'togglefullscreen' as const, label: '切换全屏', ...accel('toggleFullscreen') }]
        : [
            {
              label: '切换全屏',
              ...accel('toggleFullscreen'),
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
  readonly accel: MenuAcceleratorResolver
  readonly onCheckForUpdates: () => void
  readonly onOpenSettings: () => void
  readonly onToggleFullScreen?: (() => void) | undefined
}): MenuItemConstructorOptions[] {
  const { window, accel, onCheckForUpdates, onOpenSettings, onToggleFullScreen } = params
  return [
    {
      label: '文件',
      submenu: [
        ...buildFileSubmenuCore(window, accel),
        { id: 'check-for-updates', label: '检查更新…', click: onCheckForUpdates },
        { type: 'separator' },
        {
          id: 'desktop-appearance',
          label: '设置…',
          ...accel('openSettings'),
          enabled: false,
          click: onOpenSettings,
        },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    buildEditMenu(window, false),
    buildWindowsViewMenu(accel, onToggleFullScreen),
    { role: 'windowMenu' },
  ]
}

function buildPlatformApplicationMenu(options: {
  readonly menuOptions: ApplicationMenuInstallOptions
  readonly shortcuts: DesktopShortcutOverrides | undefined
  readonly shortcutCapturing: boolean
}) {
  const { menuOptions, shortcuts, shortcutCapturing } = options
  const accel = createMenuAcceleratorResolver(shortcuts, shortcutCapturing, process.platform)
  const template =
    process.platform === 'darwin'
      ? buildMacMenuTemplate({
          window: menuOptions.window,
          accel,
          onCheckForUpdates: menuOptions.onCheckForUpdates,
          onOpenSettings: menuOptions.onOpenSettings,
          onToggleFullScreen: menuOptions.onToggleFullScreen,
          ...(menuOptions.onCloseWindow === undefined
            ? {}
            : { onCloseWindow: menuOptions.onCloseWindow }),
          ...(menuOptions.onRequestQuit === undefined
            ? {}
            : { onRequestQuit: menuOptions.onRequestQuit }),
        })
      : buildWindowsMenuTemplate({
          window: menuOptions.window,
          accel,
          onCheckForUpdates: menuOptions.onCheckForUpdates,
          onOpenSettings: menuOptions.onOpenSettings,
          onToggleFullScreen: menuOptions.onToggleFullScreen,
        })
  const nextMenu = Menu.buildFromTemplate(template)
  const appearanceItem = nextMenu.getMenuItemById('desktop-appearance')
  const updateItem = nextMenu.getMenuItemById('check-for-updates')
  if (appearanceItem === null) throw new Error('无法创建设置菜单')
  if (updateItem === null) throw new Error('无法创建检查更新菜单')
  return { nextMenu, appearanceItem, updateItem }
}

/** 构建并挂载桌面应用菜单，支持按快捷键配置实时重建。 */
export function installApplicationMenu(
  options: ApplicationMenuInstallOptions,
): InstalledApplicationMenu {
  let currentShortcuts: DesktopShortcutOverrides | undefined = options.getShortcuts?.()
  let shortcutCapturing = false
  let updateChecking = false
  let appearanceEnabled = false
  let currentMenu: Menu
  let currentAppearanceItem: MenuItem
  let currentUpdateItem: MenuItem

  const applyDynamicStates = (): void => {
    currentAppearanceItem.enabled = appearanceEnabled
    currentUpdateItem.label = updateChecking ? '正在检查更新…' : '检查更新…'
    currentUpdateItem.enabled = !updateChecking
  }

  const buildMenu = (): void => {
    if (currentAppearanceItem !== undefined) appearanceEnabled = currentAppearanceItem.enabled
    const built = buildPlatformApplicationMenu({
      menuOptions: options,
      shortcuts: currentShortcuts,
      shortcutCapturing,
    })
    currentMenu = built.nextMenu
    currentAppearanceItem = built.appearanceItem
    currentUpdateItem = built.updateItem
    applyDynamicStates()
    Menu.setApplicationMenu(currentMenu)
  }

  buildMenu()

  const unsubscribeChecking = options.subscribeUpdateChecking(checking => {
    updateChecking = checking
    applyDynamicStates()
  })

  return {
    get applicationMenu() {
      return currentMenu
    },
    get appearanceMenuItem() {
      return currentAppearanceItem
    },
    get updateMenuItem() {
      return currentUpdateItem
    },
    updateShortcuts(overrides?: DesktopShortcutOverrides) {
      currentShortcuts = overrides
      buildMenu()
    },
    setShortcutCapture(capturing: boolean) {
      if (shortcutCapturing === capturing) return
      shortcutCapturing = capturing
      buildMenu()
    },
    dispose() {
      unsubscribeChecking()
    },
  }
}
