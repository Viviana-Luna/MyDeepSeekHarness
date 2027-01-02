/**
 * 主进程工作台导航安全验收器：在真实 Chromium 窗口中触发鼠标侧键、浏览快捷键、
 * History API 与启动页跳转，确认受信任工作台、草稿与实时订阅均不被破坏。
 * 按需附着页面 debugger 发送底层输入事件，并在结束时恢复草稿与临时标记属性。
 */
import type { BrowserWindow, WebContents } from 'electron'

const NAVIGATION_DRAFT = '回退验收：保留未发送内容'
const NAVIGATION_SETTLE_MS = 150

const BROWSER_NAV_SHORTCUTS = [
  { key: 'BrowserBack', code: 'BrowserBack', windowsVirtualKeyCode: 166 },
  { key: 'BrowserForward', code: 'BrowserForward', windowsVirtualKeyCode: 167 },
  { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37, modifiers: 1 },
  { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39, modifiers: 1 },
] as const

interface NavigationStabilityContext {
  readonly contents: WebContents
  readonly expectedUrl: string
  readonly expectedDraft: string
  readonly streamsAlive: () => boolean
}

function assertSingleHistoryEntry(contents: WebContents): void {
  const history = contents.navigationHistory
  if (history.canGoBack() || history.canGoForward() || history.getAllEntries().length !== 1) {
    const entries = history.getAllEntries().map(entry => entry.url)
    throw new Error(`工作台历史仍包含启动页：${JSON.stringify(entries)}`)
  }
}

async function seedComposerDraftProbe(contents: WebContents, draft: string): Promise<string> {
  return (await contents.executeJavaScript(`(() => {
    const input = document.querySelector('.main-island .composer-card textarea')
    if (!(input instanceof HTMLTextAreaElement)) throw new Error('工作台输入框未就绪')
    const previous = input.value
    document.documentElement.dataset.navigationProbe = 'ready'
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
    setter?.call(input, ${JSON.stringify(draft)})
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return previous
  })()`)) as string
}

async function restoreComposerDraftProbe(contents: WebContents, previous: string): Promise<void> {
  await contents.executeJavaScript(`(() => {
    delete document.documentElement.dataset.navigationProbe
    const input = document.querySelector('.main-island .composer-card textarea')
    if (!(input instanceof HTMLTextAreaElement)) return
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
    setter?.call(input, ${JSON.stringify(previous)})
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
}

async function assertWorkbenchIntact(context: NavigationStabilityContext): Promise<void> {
  const { contents, expectedUrl, expectedDraft, streamsAlive } = context
  await contents.executeJavaScript(
    `new Promise(resolve => setTimeout(resolve, ${String(NAVIGATION_SETTLE_MS)}))`,
  )
  const intact = (await contents.executeJavaScript(
    `document.documentElement.dataset.navigationProbe === 'ready'
      && document.querySelector('.main-island .composer-card textarea')?.value === ${JSON.stringify(expectedDraft)}`,
  )) as boolean
  const currentUrl = contents.getURL()
  const alive = streamsAlive()
  if (currentUrl !== expectedUrl || !intact || !alive) {
    throw new Error(
      `回退操作破坏工作台、草稿或会话订阅：${JSON.stringify({
        url: currentUrl,
        expectedUrl,
        intact,
        alive,
      })}`,
    )
  }
}

async function exerciseNavigationVectors(
  context: NavigationStabilityContext,
  startupUrl: string,
): Promise<void> {
  const { contents } = context
  /* oxlint-disable no-await-in-loop -- 每种导航尝试必须串行触发并单独确认窗口未被重置。 */
  for (const button of ['back', 'forward'] as const) {
    await contents.debugger.sendCommand('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      button,
      x: 600,
      y: 300,
      clickCount: 1,
    })
    await contents.debugger.sendCommand('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      button,
      x: 600,
      y: 300,
      clickCount: 1,
    })
    await assertWorkbenchIntact(context)
  }
  for (const shortcut of BROWSER_NAV_SHORTCUTS) {
    await contents.debugger.sendCommand('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      ...shortcut,
    })
    await contents.debugger.sendCommand('Input.dispatchKeyEvent', {
      type: 'keyUp',
      ...shortcut,
    })
    await assertWorkbenchIntact(context)
  }
  await contents.executeJavaScript('history.back(); history.forward()')
  await assertWorkbenchIntact(context)
  await contents.executeJavaScript(
    `setTimeout(() => location.assign(${JSON.stringify(startupUrl)}), 0)`,
  )
  await assertWorkbenchIntact(context)
  /* oxlint-enable no-await-in-loop */
}

async function assertClipboardPermissions(contents: WebContents): Promise<void> {
  const result = (await contents.executeJavaScript(`(async () => {
    if (!navigator.permissions || typeof navigator.permissions.query !== 'function') {
      return { supported: false }
    }
    const write = await navigator.permissions.query({ name: 'clipboard-write' })
    const read = await navigator.permissions.query({ name: 'clipboard-read' })
    return { supported: true, write: write.state, read: read.state }
  })()`)) as { readonly supported: boolean; readonly write?: string; readonly read?: string }
  if (!result.supported) return
  if (result.write !== 'granted' || result.read !== 'denied') {
    throw new Error(`受信任本地页面剪贴板权限异常：${JSON.stringify(result)}`)
  }
}

/**
 * 验证工作台历史已剥离启动页，且鼠标侧键、浏览快捷键与显式跳转均无法离开当前页面或破坏草稿与实时流。
 * @throws 历史条目不干净、页面发生跳转、草稿丢失、剪贴板权限异常或实时流被中止时抛出。
 */
export async function verifyWorkspaceNavigation(
  win: BrowserWindow,
  startupUrl: string,
  streamsAlive: () => boolean,
): Promise<void> {
  const contents = win.webContents
  const rendererUrl = contents.getURL()
  assertSingleHistoryEntry(contents)
  await assertClipboardPermissions(contents)
  const previousDraft = await seedComposerDraftProbe(contents, NAVIGATION_DRAFT)
  if (!contents.debugger.isAttached()) {
    contents.debugger.attach('1.3')
  }
  const stability: NavigationStabilityContext = {
    contents,
    expectedUrl: rendererUrl,
    expectedDraft: NAVIGATION_DRAFT,
    streamsAlive,
  }
  try {
    await exerciseNavigationVectors(stability, startupUrl)
    console.log('desktop-shell-verify-local: workspace-navigation', {
      startupHistoryRemoved: true,
      sideButtons: true,
      keyboard: true,
      blockedStartup: true,
      draftPreserved: true,
      streamsPreserved: true,
    })
  } finally {
    if (!contents.isDestroyed() && contents.getURL() === rendererUrl) {
      await restoreComposerDraftProbe(contents, previousDraft)
    }
  }
}
