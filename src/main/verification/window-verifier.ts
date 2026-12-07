/**
 * Windows 左上角应用菜单式窗口控制验收：
 * 后台验收校验左上角窗口菜单触发按钮的唯一性、展开/收起侧栏时的几何位置、无拖拽遮挡、无冗余浮动胶囊与顶部窗口拖拽条就位；
 * 前台验收通过真实鼠标点击菜单项完成最大化、还原与最小化闭环。
 */
import type { BrowserWindow } from 'electron'
import { clickTrustedElement } from './desktop-verifier.ts'
import { pollCondition, pollRenderer } from './verification-wait.ts'

async function waitFor(test: () => boolean): Promise<void> {
  /* oxlint-disable no-await-in-loop -- 原生窗口变化需要有界串行轮询，不能并发读取同一状态。 */
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (test()) return
    await new Promise(resolve => {
      setTimeout(resolve, 25)
    })
  }
  /* oxlint-enable no-await-in-loop */
  throw new Error('自定义窗口控制状态未及时更新')
}

const WINDOW_MENU_LAYOUT_PROBE = `(() => {
  const shell = document.querySelector('.app-shell')
  const triggers = [...document.querySelectorAll('[data-window-menu-trigger="true"]')]
  const legacyChromes = document.querySelectorAll('.windows-chrome')
  const trigger = triggers[0]
  if (!(shell instanceof HTMLElement) || !(trigger instanceof HTMLButtonElement)) {
    return { ready: false, reason: '左上角窗口菜单按钮尚未挂载' }
  }
  const stateSynced = document.documentElement.dataset.windowMaximized !== undefined
  const collapsed = shell.getAttribute('data-navigation-collapsed') === 'true'
  const tabsVisible = shell.getAttribute('data-session-tabs-visible') === 'true'
  const triggerRect = trigger.getBoundingClientRect()
  const sidebarRect = document.querySelector('.sidebar-island')?.getBoundingClientRect()
  const mainIsland = document.querySelector('.main-island:not([hidden])')
  const mainRect = mainIsland?.getBoundingClientRect()
  const floatingCapsuleCount = document.querySelectorAll('[data-floating-tab-actions="true"]').length
  const standaloneNewTabCount = document.querySelectorAll('[aria-label="新建工作标签"]').length
  const standaloneOverviewCount = document.querySelectorAll('[aria-label="平铺选择标签"]').length
  const dragStrip = document.querySelector('[data-window-drag-strip="true"]')
  const dragStripRect = dragStrip instanceof HTMLElement ? dragStrip.getBoundingClientRect() : undefined
  const region = getComputedStyle(trigger).getPropertyValue('-webkit-app-region')
  const dragStripRegion =
    dragStrip instanceof HTMLElement ? getComputedStyle(dragStrip).getPropertyValue('-webkit-app-region') : ''
  const dragStripAfterMain =
    mainIsland instanceof HTMLElement &&
    dragStrip instanceof HTMLElement &&
    (mainIsland.compareDocumentPosition(dragStrip) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
  let placementReady = false
  if (collapsed) {
    const railRect = document.querySelector('.mode-rail')?.getBoundingClientRect()
    const viewTabsRect = document.querySelector('.view-tabs')?.getBoundingClientRect()
    placementReady =
      trigger.closest('.mode-rail') !== null &&
      railRect !== undefined &&
      viewTabsRect !== undefined &&
      Math.abs(triggerRect.left + triggerRect.right - (railRect.left + railRect.right)) <= 2 &&
      triggerRect.top >= railRect.top + 6 &&
      triggerRect.bottom <= viewTabsRect.top + 1
  } else {
    const selectorRect = document.querySelector('.project-selector')?.getBoundingClientRect()
    const narrowViewport = innerWidth <= 780
    placementReady =
      trigger.closest('.project-focus') !== null &&
      sidebarRect !== undefined &&
      triggerRect.left - sidebarRect.left <= 16 &&
      (narrowViewport ||
        (selectorRect !== undefined &&
          triggerRect.right <= selectorRect.left + 1 &&
          Math.abs(
            (triggerRect.top + triggerRect.bottom) / 2 -
              (selectorRect.top + selectorRect.bottom) / 2,
          ) <= 1.5))
  }
  const noFloatingCapsule =
    floatingCapsuleCount === 0 && standaloneNewTabCount === 0 && standaloneOverviewCount === 0
  const dragStripReady =
    tabsVisible ||
    (dragStripRect !== undefined &&
      dragStripRegion === 'drag' &&
      dragStripAfterMain &&
      dragStripRect.width >= 200 &&
      dragStripRect.height >= 28 &&
      mainRect !== undefined &&
      Math.abs(dragStripRect.top - mainRect.top) <= 1 &&
      dragStripRect.left - mainRect.left <= 36)
  const ready =
    stateSynced &&
    legacyChromes.length === 0 &&
    triggers.length === 1 &&
    !trigger.disabled &&
    trigger.checkVisibility() &&
    triggerRect.width >= 27 &&
    triggerRect.height >= 27 &&
    region === 'no-drag' &&
    placementReady &&
    noFloatingCapsule &&
    dragStripReady
  return {
    ready,
    stateSynced,
    collapsed,
    tabsVisible,
    placementReady,
    noFloatingCapsule,
    dragStripReady,
    dragStripRegion,
    legacyCount: legacyChromes.length,
    triggerCount: triggers.length,
    region,
    trigger: triggerRect.toJSON(),
    dragStrip: dragStripRect?.toJSON(),
  }
})()`

async function runForegroundWindowMenuChecks(win: BrowserWindow): Promise<void> {
  const normal = win.getBounds()
  await clickTrustedElement(win, '[data-window-menu-trigger="true"]')
  await clickTrustedElement(win, '[data-window-action="toggle-maximize"]')
  await waitFor(() => win.isMaximized())

  await clickTrustedElement(win, '[data-window-menu-trigger="true"]')
  const maximizeLabel = await pollRenderer<string | null>(win, {
    probe: `document.querySelector('[data-window-action="toggle-maximize"]')?.getAttribute('aria-label') ?? null`,
    condition: `state === '还原窗口'`,
    timeoutMs: 2_000,
  })
  if (!maximizeLabel.ok) {
    throw new Error(`最大化后窗口菜单未呈现还原项：${JSON.stringify(maximizeLabel)}`)
  }
  await clickTrustedElement(win, '[data-window-action="toggle-maximize"]')
  await waitFor(() => !win.isMaximized())

  await clickTrustedElement(win, '[data-window-menu-trigger="true"]')
  await clickTrustedElement(win, '[data-window-action="minimize"]')
  await waitFor(() => win.isMinimized())
  win.restore()
  win.show()
  win.focus()
  await waitFor(() => !win.isMinimized() && win.isFocused())
  const boundsRestored = await pollCondition(
    () => {
      const current = win.getBounds()
      return (
        Math.abs(current.width - normal.width) <= 1 && Math.abs(current.height - normal.height) <= 1
      )
    },
    { timeoutMs: 1_500 },
  )
  const restored = win.getBounds()
  if (!boundsRestored) {
    throw new Error(`窗口还原后尺寸未恢复：${JSON.stringify({ normal, restored })}`)
  }
}

/** 前台验收覆盖真正的系统窗口变化；后台验收检查左上角窗口菜单入口与布局对齐，避免抢占用户焦点。 */
export async function verifyWindowControls(
  win: BrowserWindow,
  foreground: boolean,
): Promise<boolean> {
  if (process.platform !== 'win32') return true
  const inspect = async () =>
    (await win.webContents.executeJavaScript(WINDOW_MENU_LAYOUT_PROBE)) as { ready: boolean }
  let layout = await inspect()
  // React 挂载后仍要等待受限 IPC 读取窗口能力；布局出现不能代表状态已同步。
  /* oxlint-disable no-await-in-loop -- 顺序等待异步窗口状态，失败时保留最后一次实际布局。 */
  for (let attempt = 0; !layout.ready && attempt < 50; attempt += 1) {
    await new Promise(resolve => {
      setTimeout(resolve, 50)
    })
    layout = await inspect()
  }
  /* oxlint-enable no-await-in-loop */
  if (!layout.ready) {
    console.error('窗口菜单布局诊断：', {
      layout,
      resizable: win.isResizable(),
      maximizable: win.isMaximizable(),
      minimizable: win.isMinimizable(),
    })
    throw new Error('左上角窗口菜单按钮的位置、唯一性或交互区域无效')
  }
  if (foreground) await runForegroundWindowMenuChecks(win)
  return true
}
