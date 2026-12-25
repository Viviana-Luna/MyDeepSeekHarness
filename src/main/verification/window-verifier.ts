/**
 * 工作台左上角工作台菜单与跨平台窗口控制验收：
 * 后台验收校验左上角工作台菜单按钮唯一性、常驻顶行拖拽槽就位、Windows 右上角液态玻璃三键胶囊
 * 及 macOS 原生红绿灯透明避让占位；前台验收在 Windows 上通过真实点击右上角胶囊完成最大化、还原与最小化闭环。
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
  if (!(shell instanceof HTMLElement)) {
    return { ready: false, reason: '工作台外壳尚未挂载' }
  }
  const platform = document.documentElement.dataset.platform ?? ''
  const expectWindowMenu = platform !== 'darwin'
  const trigger = triggers[0]
  if (expectWindowMenu && !(trigger instanceof HTMLButtonElement)) {
    return { ready: false, reason: '左上角工作台菜单按钮尚未挂载' }
  }
  const fullscreen = document.documentElement.dataset.windowFullscreen === 'true'
  const stateSynced = document.documentElement.dataset.windowMaximized !== undefined
  const collapsed = shell.getAttribute('data-navigation-collapsed') === 'true'
  const tabsVisible = shell.getAttribute('data-session-tabs-visible') === 'true'
  const windowEdge = Number.parseFloat(getComputedStyle(shell).getPropertyValue('--window-edge'))
  const triggerRect = trigger instanceof HTMLButtonElement ? trigger.getBoundingClientRect() : undefined
  const sidebarRect = document.querySelector('.sidebar-island')?.getBoundingClientRect()
  const chrome = document.querySelector('.session-chrome')
  const chromeRect = chrome instanceof HTMLElement ? chrome.getBoundingClientRect() : undefined
  const floatingCapsuleCount = document.querySelectorAll('[data-floating-tab-actions="true"]').length
  const standaloneNewTabCount = document.querySelectorAll('[aria-label="新建工作标签"]').length
  const overviewTriggerCount = document.querySelectorAll('[aria-label="平铺选择标签"], [data-tab-overview-trigger="true"]').length
  const dragStrip = document.querySelector('[data-window-drag-strip="true"]')
  const dragStripRect = dragStrip instanceof HTMLElement ? dragStrip.getBoundingClientRect() : undefined
  const region = trigger instanceof HTMLButtonElement ? getComputedStyle(trigger).getPropertyValue('-webkit-app-region') : 'absent'
  const dragStripRegion =
    dragStrip instanceof HTMLElement ? getComputedStyle(dragStrip).getPropertyValue('-webkit-app-region') : ''
  const winCapsule = document.querySelector('[data-window-controls-capsule="true"]')
  const macCapsule = document.querySelector('[data-mac-traffic-light-capsule="true"]')
  const narrowViewport = innerWidth <= 780
  let placementReady = false
  if (!expectWindowMenu) {
    placementReady = triggers.length === 0
  } else if (collapsed && trigger instanceof HTMLButtonElement && triggerRect !== undefined) {
    const railRect = document.querySelector('.mode-rail')?.getBoundingClientRect()
    const viewTabsRect = document.querySelector('.view-tabs')?.getBoundingClientRect()
    placementReady =
      trigger.closest('.mode-rail') !== null &&
      railRect !== undefined &&
      viewTabsRect !== undefined &&
      Math.abs(triggerRect.left + triggerRect.right - (railRect.left + railRect.right)) <= 2 &&
      triggerRect.top >= railRect.top + 6 &&
      triggerRect.bottom <= viewTabsRect.top + 1
  } else if (trigger instanceof HTMLButtonElement && triggerRect !== undefined) {
    const selectorRect = document.querySelector('.project-selector')?.getBoundingClientRect()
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
  let platformControlsReady = true
  if (platform === 'win32') {
    const buttons = winCapsule instanceof HTMLElement
      ? [...winCapsule.querySelectorAll('button[data-window-action]')]
      : []
    const capsuleRect = winCapsule instanceof HTMLElement ? winCapsule.getBoundingClientRect() : undefined
    platformControlsReady =
      winCapsule instanceof HTMLElement &&
      winCapsule.checkVisibility() &&
      buttons.length === 3 &&
      capsuleRect !== undefined &&
      Math.abs(capsuleRect.height - 32) <= 1 &&
      Math.abs(innerWidth - windowEdge - capsuleRect.right) <= 1.5 &&
      getComputedStyle(winCapsule).getPropertyValue('-webkit-app-region') === 'no-drag' &&
      macCapsule === null
  } else if (platform === 'darwin') {
    const expectMacCapsule = !fullscreen && (collapsed || narrowViewport)
    const macRect = macCapsule instanceof HTMLElement ? macCapsule.getBoundingClientRect() : undefined
    const macStyle = macCapsule instanceof HTMLElement ? getComputedStyle(macCapsule) : undefined
    const macTransparentSpacer =
      macStyle !== undefined &&
      macStyle.backgroundColor === 'rgba(0, 0, 0, 0)' &&
      macStyle.backgroundImage === 'none' &&
      macStyle.borderTopWidth === '0px' &&
      (macStyle.backdropFilter === 'none' || macStyle.backdropFilter === '')
    const projectHeader = document.querySelector('.sidebar-island > .project-focus')
    const headerPaddingLeft =
      projectHeader instanceof HTMLElement ? Number.parseFloat(getComputedStyle(projectHeader).paddingLeft) : 0
    platformControlsReady =
      winCapsule === null &&
      (fullscreen
        ? macCapsule === null
        : expectMacCapsule
          ? macCapsule instanceof HTMLElement &&
            macCapsule.checkVisibility() &&
            macTransparentSpacer &&
            macRect !== undefined &&
            Math.abs(macRect.width - 72) <= 1 &&
            Math.abs(macRect.height - 32) <= 1 &&
            Math.abs(macRect.left - windowEdge) <= 1.5
          : headerPaddingLeft >= 68)
  }
  const noFloatingCapsule =
    floatingCapsuleCount === 0 && standaloneNewTabCount === 0 && overviewTriggerCount === 0
  const dragStripReady =
    chromeRect !== undefined &&
    Math.abs(chromeRect.height - 32) <= 1 &&
    dragStripRect !== undefined &&
    (fullscreen ? dragStripRegion === 'no-drag' : dragStripRegion === 'drag') &&
    dragStripRect.width >= 120 &&
    dragStripRect.height >= 28 &&
    Math.abs(dragStripRect.top - windowEdge) <= 1.5
  const triggerReady = !expectWindowMenu
    ? triggers.length === 0
    : triggers.length === 1 &&
      trigger instanceof HTMLButtonElement &&
      !trigger.disabled &&
      trigger.checkVisibility() &&
      triggerRect !== undefined &&
      triggerRect.width >= 27 &&
      triggerRect.height >= 27 &&
      region === 'no-drag'
  const ready =
    stateSynced &&
    legacyChromes.length === 0 &&
    triggerReady &&
    placementReady &&
    platformControlsReady &&
    noFloatingCapsule &&
    dragStripReady
  return {
    ready,
    platform,
    stateSynced,
    collapsed,
    tabsVisible,
    placementReady,
    platformControlsReady,
    noFloatingCapsule,
    dragStripReady,
    dragStripRegion,
    legacyCount: legacyChromes.length,
    triggerCount: triggers.length,
    region,
    trigger: triggerRect?.toJSON(),
    dragStrip: dragStripRect?.toJSON(),
  }
})()`

async function runForegroundWindowMenuChecks(win: BrowserWindow): Promise<void> {
  if (process.platform !== 'win32') return
  const normal = win.getBounds()
  await clickTrustedElement(win, '.window-controls-capsule [data-window-action="toggle-maximize"]')
  await waitFor(() => win.isMaximized())

  const maximizeLabel = await pollRenderer<string | null>(win, {
    probe: `document.querySelector('.window-controls-capsule [data-window-action="toggle-maximize"]')?.getAttribute('aria-label') ?? null`,
    condition: `state === '还原窗口'`,
    timeoutMs: 2_000,
  })
  if (!maximizeLabel.ok) {
    throw new Error(`最大化后右上角胶囊未呈现还原态：${JSON.stringify(maximizeLabel)}`)
  }
  await clickTrustedElement(win, '.window-controls-capsule [data-window-action="toggle-maximize"]')
  await waitFor(() => !win.isMaximized())

  await clickTrustedElement(win, '.window-controls-capsule [data-window-action="minimize"]')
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

/** 前台验收覆盖真正的系统窗口变化；后台验收检查左上角工作台菜单、顶栏拖拽槽与平台窗口控制胶囊，避免抢占用户焦点。 */
export async function verifyWindowControls(
  win: BrowserWindow,
  foreground: boolean,
): Promise<boolean> {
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
    throw new Error('工作台菜单、顶栏拖拽槽或平台窗口控制胶囊位置无效')
  }
  if (foreground) await runForegroundWindowMenuChecks(win)
  return true
}
