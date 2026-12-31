/**
 * 主进程工作台资源标签与归档批量操作阶段验收器：被 `workspace-tabs-verifier.ts` 编排调用，
 * 负责核实双终端分屏 PTY 身份复用与混合分屏左右交换、双独立浏览器沙箱视图拖拽避让、
 * 项目外文件拖放附件字节一致性、双文件分屏未保存整组关闭防护，以及归档会话搜索多选与永久删除。
 * 在浏览器子阶段结束时注销临时 `https` 协议处理器，文件未保存验收结束时恢复自动保存开关。
 */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { session, WebContentsView } from 'electron'
import { emulateVerificationMedia } from './desktop-verifier.ts'
import { pollCondition } from './verification-wait.ts'
import { waitForGuestVisibility } from './workspace-picker-verifier.ts'
import {
  assertConversationSidebarUnchanged,
  workPanelSelector,
  type WorkspaceTabsDriver,
} from './workspace-tabs-driver.ts'

async function verifyMixedPaneFocusStability(
  driver: WorkspaceTabsDriver,
  sessionTabId: string,
  terminalTabId: string,
): Promise<string> {
  await driver.click(`[data-session-tab=${JSON.stringify(sessionTabId)}]`)
  await driver.splitTab(terminalTabId)
  await driver.wait(`!document.querySelector('.workbench-surface[data-layout-moving]')`)
  await driver.js('new Promise(resolve => setTimeout(resolve, 350))')
  const navigationHtml = await driver.js<string>(
    `document.querySelector('.navigation-island').innerHTML`,
  )
  /* oxlint-disable no-await-in-loop -- 在聊天与终端窗格间来回点击并逐次校验无全局位移动画。 */
  for (const id of [sessionTabId, terminalTabId, sessionTabId, terminalTabId]) {
    const focusTarget = id === sessionTabId ? 'textarea' : '.xterm-screen'
    await driver.click(`${workPanelSelector(id)} ${focusTarget}`)
    await driver.wait(
      `document.querySelector('.session-tab[aria-selected="true"]')?.dataset.sessionTab === ${JSON.stringify(id)} && document.querySelector('.work-tab-panel[data-focused]')?.dataset.workPanel === ${JSON.stringify(id)}`,
    )
    const focusCheck = await driver.js<{ navEqual: boolean; translateYAnims: unknown[] }>(`(() => {
      const currentNav = document.querySelector('.navigation-island')?.innerHTML ?? ''
      const translateYAnims = document.getAnimations()
        .filter(anim => anim.playState === 'running' && anim.effect?.getKeyframes().some(frame => String(frame.transform).includes('translateY')))
        .map(anim => ({
          target: anim.effect && 'target' in anim.effect ? anim.effect.target?.className ?? anim.effect.target?.tagName : null,
          playState: anim.playState,
          name: 'animationName' in anim ? anim.animationName : ('transitionProperty' in anim ? anim.transitionProperty : null),
        }))
      return { navEqual: currentNav === ${JSON.stringify(navigationHtml)}, translateYAnims }
    })()`)
    if (!focusCheck.navEqual || focusCheck.translateYAnims.length > 0) {
      throw new Error(
        `终端与聊天之间切换焦点仍触发全局模式动画或改变侧栏：${JSON.stringify({ id, ...focusCheck })}`,
      )
    }
  }
  /* oxlint-enable no-await-in-loop */
  return navigationHtml
}

async function adjustMixedSplitRatioByKeyboard(
  driver: WorkspaceTabsDriver,
  terminalTabId: string,
): Promise<string> {
  await driver.click(`[data-session-tab=${JSON.stringify(terminalTabId)}]`)
  await driver.wait(
    `document.querySelector('.session-tab[aria-selected="true"]')?.dataset.sessionTab === ${JSON.stringify(terminalTabId)}`,
  )
  const previousRatio = await driver.js<string>(
    `document.querySelector('[aria-label="调整分屏比例"]').getAttribute('aria-valuenow')`,
  )
  await driver.js(
    `document.querySelector('[aria-label="调整分屏比例"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))`,
  )
  await driver.wait(
    `document.querySelector('[aria-label="调整分屏比例"]')?.getAttribute('aria-valuenow') !== ${JSON.stringify(previousRatio)}`,
  )
  return driver.js<string>(
    `document.querySelector('[aria-label="调整分屏比例"]').getAttribute('aria-valuenow')`,
  )
}

async function verifyMixedChatAndTerminalSwap(
  driver: WorkspaceTabsDriver,
  sessionTabId: string,
  terminalTabId: string,
  terminalPtyId: string,
): Promise<string[]> {
  const images: string[] = []
  const navigationHtml = await verifyMixedPaneFocusStability(driver, sessionTabId, terminalTabId)
  await driver.fill(
    `${workPanelSelector(sessionTabId)} textarea`,
    '混合分屏：焦点、左右交换后保留草稿',
  )
  const mixedRatio = await adjustMixedSplitRatioByKeyboard(driver, terminalTabId)
  const swap = await driver.js<{ x: number; y: number; toX: number; toY: number }>(`(() => {
    const source = document.querySelector('[data-session-tab=' + JSON.stringify(${JSON.stringify(terminalTabId)}) + ']').getBoundingClientRect()
    const target = document.querySelector(${JSON.stringify(workPanelSelector(sessionTabId))}).getBoundingClientRect()
    return {
      x: Math.round(source.left + 40),
      y: Math.round(source.top + source.height / 2),
      toX: Math.round(target.left + target.width / 2),
      toY: Math.round(target.top + 120),
    }
  })()`)
  driver.win.webContents.sendInputEvent({
    type: 'mouseDown',
    x: swap.x,
    y: swap.y,
    button: 'left',
    clickCount: 1,
  })
  driver.win.webContents.sendInputEvent({ type: 'mouseMove', x: swap.toX, y: swap.toY })
  await driver.wait(`document.querySelector('.tab-split-preview[data-drop-action="swap"]')`)
  images.push(await driver.context.capture('verify-workbench-swap-preview.png'))
  driver.win.webContents.sendInputEvent({
    type: 'mouseUp',
    x: swap.toX,
    y: swap.toY,
    button: 'left',
    clickCount: 1,
  })
  await driver.wait(
    `!document.querySelector('.tab-drag-card') && !document.querySelector('.workbench-surface[data-layout-moving]')`,
  )
  const swappedOk = await driver.js<boolean>(`(() => {
    const terminal = document.querySelector(${JSON.stringify(workPanelSelector(terminalTabId))})
    const chat = document.querySelector(${JSON.stringify(workPanelSelector(sessionTabId))})
    const groupAttr = document.querySelector('[data-session-tab=' + JSON.stringify(${JSON.stringify(terminalTabId)}) + ']')?.closest('[data-split-group]')?.dataset.splitGroup
    return (
      terminal.getBoundingClientRect().left < chat.getBoundingClientRect().left &&
      terminal.querySelector('[data-terminal-id]')?.dataset.terminalId === ${JSON.stringify(terminalPtyId)} &&
      chat.querySelector('textarea')?.value.includes('混合分屏') === true &&
      document.querySelector('[aria-label="调整分屏比例"]')?.getAttribute('aria-valuenow') === ${JSON.stringify(mixedRatio)} &&
      document.querySelector('.navigation-island')?.innerHTML === ${JSON.stringify(navigationHtml)} &&
      groupAttr === ${JSON.stringify(JSON.stringify([terminalTabId, sessionTabId]))}
    )
  })()`)
  if (!swappedOk) {
    throw new Error('左右交换没有同步顶部成员顺序，或改变了资源、比例与模式')
  }
  images.push(await driver.context.capture('verify-workbench-mixed-focus-swap.png'))
  await driver.click('[aria-label="合并分屏"]')
  await driver.wait(
    `document.querySelectorAll('.work-tab-panel:not([hidden])').length === 1 && document.querySelector('.work-tab-panel:not([hidden])').dataset.workPanel === ${JSON.stringify(terminalTabId)}`,
  )
  return images
}

/** 验证终端标签双分屏 PTY 身份保持、终端几何对齐及聊天与终端混合分屏焦点与左右交换。 */
export async function verifyTerminalSplitAndMixedSwap(
  driver: WorkspaceTabsDriver,
  sessions: readonly string[],
  conversationNavigation: string,
  images: string[],
): Promise<void> {
  await assertConversationSidebarUnchanged(driver, conversationNavigation, '切换顶部标签前')
  await driver.createWorkTab('terminal')
  await driver.wait(`document.querySelector('[data-terminal-id]')`)
  await assertConversationSidebarUnchanged(driver, conversationNavigation, '新建并切换到终端标签')
  await driver.createWorkTab('terminal')
  await driver.wait(`document.querySelectorAll('[data-terminal-id]').length === 2`)
  const terminalTabs = await driver.js<string[]>(
    `[...document.querySelectorAll('[data-work-tab="terminal"]')].map(node => node.dataset.sessionTab)`,
  )
  await driver.splitTab(terminalTabs[0]!)
  const terminalIds = await driver.js<string[]>(
    `[...document.querySelectorAll('[data-terminal-id]')].map(node => node.dataset.terminalId)`,
  )
  /* oxlint-disable no-await-in-loop -- 依次向两个终端写入标识输出。 */
  for (const [index, id] of terminalIds.entries()) {
    await driver.js(
      `window.dshDesktop.terminal.write(${JSON.stringify(id)}, ${JSON.stringify(`printf '终端-${String(index + 1)}\\n'; sleep 20\n`)})`,
    )
  }
  /* oxlint-enable no-await-in-loop */
  await driver.wait(
    `[...document.querySelectorAll('[data-terminal-id]')].every(node => node.checkVisibility() && node.querySelector('.xterm-screen'))`,
  )
  await driver.js('new Promise(resolve => setTimeout(resolve, 400))')
  await driver.click('[aria-label="合并分屏"]')
  await driver.splitTab(terminalTabs[1]!)
  const preservedPty = await driver.js<boolean>(
    `[...document.querySelectorAll('[data-terminal-id]')].every(node => ${JSON.stringify(terminalIds)}.includes(node.dataset.terminalId))`,
  )
  if (!preservedPty) {
    throw new Error('分屏或合并重建了终端 PTY')
  }
  await driver.wait(
    `[...document.querySelectorAll('[data-terminal-id]')].every(node => node.checkVisibility())`,
  )
  await driver.wait(`!document.querySelector('.workbench-surface[data-layout-moving]')`)
  const terminalsFit = await driver.js<boolean>(`(() => {
    const surface = document.querySelector('.workbench-surface[data-workbench-split]')
    const bounds = surface.getBoundingClientRect()
    const panes = [...surface.querySelectorAll(':scope > .work-tab-panel:not([hidden])')]
      .map(node => node.getBoundingClientRect())
      .sort((left, right) => left.left - right.left)
    return (
      panes.length === 2 &&
      panes[0].right <= panes[1].left &&
      panes.every(pane => pane.left >= bounds.left - 1 && pane.right <= bounds.right + 1)
    )
  })()`)
  if (!terminalsFit) {
    throw new Error('终端分屏在动画结束后仍重叠或越出工作台')
  }
  images.push(await driver.context.capture('verify-workbench-terminals.png'))
  await driver.js(
    `document.querySelector('[data-session-tab=' + JSON.stringify(${JSON.stringify(terminalTabs[0])}) + ']').parentElement.querySelector('.session-tab-close').click()`,
  )
  await driver.wait(`document.querySelectorAll('[data-terminal-id]').length === 1`)
  const swapImages = await verifyMixedChatAndTerminalSwap(
    driver,
    sessions[1]!,
    terminalTabs[1]!,
    terminalIds[1]!,
  )
  images.push(...swapImages)
}

async function waitForDualBrowserGuests(driver: WorkspaceTabsDriver): Promise<WebContentsView[]> {
  let guests: WebContentsView[] = []
  await pollCondition(
    () => {
      guests = driver.win.contentView.children.filter(
        (child): child is WebContentsView =>
          child instanceof WebContentsView && child.webContents !== driver.win.webContents,
      )
      return (
        guests.length === 2 &&
        guests.every(guest => guest.getVisible()) &&
        new Set(guests.map(guest => guest.webContents.getURL())).size === 2
      )
    },
    { timeoutMs: 4_000, intervalMs: 50 },
  )
  if (
    guests.length !== 2 ||
    guests.some(guest => !guest.getVisible()) ||
    new Set(guests.map(guest => guest.webContents.getURL())).size !== 2
  ) {
    const diagnostics = {
      contentSize: driver.win.getContentSize(),
      zoomFactor: driver.win.webContents.getZoomFactor(),
      guests: guests.map(guest => ({
        visible: guest.getVisible(),
        url: guest.webContents.getURL(),
        bounds: guest.getBounds(),
      })),
      viewports: await driver.js(
        `[...document.querySelectorAll('.work-tab-panel:not([hidden]) .browser-viewport')].map(node => node.getBoundingClientRect().toJSON())`,
      ),
      layoutMoving: await driver.js(`Boolean(document.querySelector('[data-layout-moving]'))`),
    }
    throw new Error(`两个浏览器没有呈现独立网页：${JSON.stringify(diagnostics)}`)
  }
  return guests
}

async function verifyBrowserDragHidesAndRestoresGuests(
  driver: WorkspaceTabsDriver,
  firstBrowserTab: string,
  guests: readonly WebContentsView[],
  images: string[],
): Promise<void> {
  const dragOrigin = await driver.js<{ x: number; y: number }>(`(() => {
    const tab = document.querySelector('[data-session-tab=' + JSON.stringify(${JSON.stringify(firstBrowserTab)}) + ']').getBoundingClientRect()
    return { x: Math.round(tab.left + 30), y: Math.round(tab.top + tab.height / 2) }
  })()`)
  driver.win.webContents.sendInputEvent({
    type: 'mouseDown',
    ...dragOrigin,
    button: 'left',
    clickCount: 1,
  })
  driver.win.webContents.sendInputEvent({
    type: 'mouseMove',
    x: dragOrigin.x + 30,
    y: dragOrigin.y + 120,
  })
  await driver.wait(`document.querySelector('.tab-drag-card[data-preview-kind="browser"]')`)
  const hiddenAll = (
    await Promise.all(guests.map(guest => waitForGuestVisibility(guest, false, 2_000)))
  ).every(Boolean)
  if (!hiddenAll) throw new Error('原生网页遮挡拖拽预览')
  images.push(await driver.context.capture('verify-workbench-browser-drag.png'))
  driver.win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
  driver.win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
  driver.win.webContents.sendInputEvent({
    type: 'mouseUp',
    ...dragOrigin,
    button: 'left',
    clickCount: 1,
  })
  await driver.wait(`!document.querySelector('.tab-drag-card')`)
  const restoredAll = (
    await Promise.all(guests.map(guest => waitForGuestVisibility(guest, true, 2_000)))
  ).every(Boolean)
  if (!restoredAll) throw new Error('取消拖拽后原生网页没有恢复')
  images.push(await driver.context.capture('verify-workbench-browsers.png'))
}

/** 验证双独立内置浏览器工作标签并排渲染与拖拽预览期间原生 WebContentsView 的隐藏和恢复。 */
export async function verifyDualBrowsersAndDragVisibility(
  driver: WorkspaceTabsDriver,
  conversationNavigation: string,
  images: string[],
): Promise<void> {
  await driver.createWorkTab('browser')
  await driver.wait(`document.querySelector('[data-work-tab="browser"]')`)
  await assertConversationSidebarUnchanged(driver, conversationNavigation, '新建并切换到浏览器标签')
  await driver.createWorkTab('browser')
  await driver.wait(`document.querySelectorAll('[data-work-tab="browser"]').length === 2`)
  const browsers = await driver.js<string[]>(
    `[...document.querySelectorAll('[data-work-tab="browser"]')].map(node => node.dataset.sessionTab)`,
  )
  await driver.splitTab(browsers[0]!)
  await driver.wait(
    `document.querySelectorAll('.work-tab-panel:not([hidden]) [aria-label="网页地址"]').length === 2`,
  )
  const partition = session.fromPartition('persist:mydsh-browser-v1')
  await partition.protocol.handle('https', request => {
    const title = request.url.endsWith('one') ? '独立网页甲' : '独立网页乙'
    return new Response(
      `<html><title>${title}</title><body><h1>${request.url}</h1></body></html>`,
      {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      },
    )
  })
  try {
    /* oxlint-disable no-await-in-loop -- 分别让两个浏览器标签导航到不同测试页面。 */
    for (const [index, tabKey] of browsers.entries()) {
      const targetUrl = `https://mydsh-tabs-verify.invalid/${index === 0 ? 'one' : 'two'}`
      await driver.js(
        `window.dshDesktop.browser.request({ action: 'navigate', tabId: ${JSON.stringify(tabKey.slice(8))}, url: ${JSON.stringify(targetUrl)} })`,
      )
    }
    /* oxlint-enable no-await-in-loop */
    await driver.wait(
      `!document.querySelector('.workbench-surface[data-layout-moving]') && [...document.querySelectorAll('.work-tab-panel:not([hidden]) .browser-caption')].map(node => node.textContent ?? '').filter(text => text.includes('独立网页甲') || text.includes('独立网页乙')).length === 2`,
    )
    const guests = await waitForDualBrowserGuests(driver)
    await verifyBrowserDragHidesAndRestoresGuests(driver, browsers[0]!, guests, images)
  } finally {
    partition.protocol.unhandle('https')
  }
}

/** 验证项目外文件拖放附件存储字节完整性、消息发送与无障碍降级截图。 */
export async function verifyExternalAttachmentAndAccessible(
  driver: WorkspaceTabsDriver,
  sessionId: string,
  images: string[],
): Promise<void> {
  const targetPanel = workPanelSelector(sessionId)
  await driver.click(`[data-session-tab=${JSON.stringify(sessionId)}]`)
  await driver.wait(`document.querySelector(${JSON.stringify(targetPanel)})?.checkVisibility()`)
  const externalPath = join(process.env.MYDSH_VERIFY_HOME!, '外部资料.md')
  writeFileSync(externalPath, '来自项目目录外的附件，保留中文和原始字节。\n', { mode: 0o600 })
  const externalBytes = readFileSync(externalPath)
  await driver.js(`(() => {
    const transfer = new DataTransfer()
    transfer.items.add(new File([new Uint8Array(${JSON.stringify([...externalBytes])})], '外部资料.md', { type: 'text/markdown' }))
    document.querySelector(${JSON.stringify(`${targetPanel} .composer-card`)})
      .dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }))
  })()`)
  await driver.wait(
    `document.querySelector(${JSON.stringify(`${targetPanel} [data-upload-status="ready"]`)})?.textContent.includes('外部资料.md')`,
  )
  const digest = createHash('sha256').update(externalBytes).digest('hex')
  const storedPath = join(
    process.env.MYDSH_HOME!,
    'data',
    'attachments',
    'v1',
    'files',
    digest.slice(0, 2),
    digest,
    '外部资料.md',
  )
  if (!readFileSync(storedPath).equals(externalBytes)) {
    throw new Error('普通附件没有按原始字节保存到会话附件存储')
  }
  await driver.fill(`${targetPanel} textarea`, '检查所附的项目外文件。')
  await driver.click(`${targetPanel} [aria-label="发送"]`)
  await driver.wait(
    `document.querySelector(${JSON.stringify(`${targetPanel} .message-file-attachment`)})?.textContent.includes('外部资料.md')`,
  )
  await driver.wait(
    `!document.querySelector(${JSON.stringify(`${targetPanel} .composer-file-attachments`)})`,
  )
  console.log('mydsh-workbench-verify: file-attachment', {
    storedBytes: externalBytes.length,
    history: true,
    projectBoundary: '附件独立于项目目录',
    modelReply: '未使用外部模型凭据验收',
  })
  images.push(await driver.context.capture('verify-workbench-file-attachment.png'))
  await emulateVerificationMedia(driver.win, [
    { name: 'forced-colors', value: 'active' },
    { name: 'prefers-reduced-motion', value: 'reduce' },
    { name: 'prefers-reduced-transparency', value: 'reduce' },
  ])
  images.push(await driver.context.capture('verify-workbench-accessible.png'))
  await emulateVerificationMedia(driver.win)
}

/** 验证双文件独立标签分屏、关闭自动保存后的未保存整组关闭取消与放弃流程。 */
export async function verifyDualFileTabsAndGroupCloseGuard(
  driver: WorkspaceTabsDriver,
  images: string[],
): Promise<void> {
  await driver.click('[data-view="files"]')
  /* oxlint-disable no-await-in-loop -- 依次单击预览并双击固定两个项目文件标签。 */
  for (const relativePath of ['README.md', 'package.json']) {
    await driver.wait(
      `document.querySelector('.tree-row[title=' + JSON.stringify(${JSON.stringify(relativePath)}) + ']')`,
    )
    await driver.click(`.tree-row[title=${JSON.stringify(relativePath)}]`)
    await driver.wait(
      `document.querySelector('[data-file-path=' + JSON.stringify(${JSON.stringify(relativePath)}) + ']')`,
    )
    if (relativePath.endsWith('.md')) {
      await driver.click('[data-file-path="README.md"] button[data-markdown-view="source"]')
    }
    await driver.wait(
      `document.querySelector('[data-file-path=' + JSON.stringify(${JSON.stringify(relativePath)}) + '] .cm-content')`,
    )
    await driver.js(
      `document.querySelector('.tree-row[title=' + JSON.stringify(${JSON.stringify(relativePath)}) + ']').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`,
    )
  }
  /* oxlint-enable no-await-in-loop */
  await driver.wait(`document.querySelectorAll('[data-work-tab="file"]').length === 2`)
  const fileTabs = await driver.js<string[]>(
    `[...document.querySelectorAll('[data-work-tab="file"]')].map(node => node.dataset.sessionTab)`,
  )
  if (fileTabs.length !== 2) throw new Error('两个文件没有保留独立标签')
  await driver.splitTab(fileTabs[0]!)
  await driver.wait(
    `document.querySelectorAll('.work-tab-panel:not([hidden]) [data-file-path]').length === 2`,
  )
  await driver.js(`window.dshDesktop.settings.update({ editorAutoSave: false })`)
  await driver.wait(`(await window.dshDesktop.settings.read()).editorAutoSave === false`)
  try {
    await driver.js(`document.querySelector('[data-file-path="README.md"] .cm-content').focus()`)
    await driver.win.webContents.insertText('未保存的双窗格正文\n')
    await driver.wait(
      `document.querySelector('[data-session-tab=' + JSON.stringify(${JSON.stringify(fileTabs[0])}) + ']')?.closest('.session-tab-shell')?.dataset.dirty === 'true'`,
    )
    const beforeClose = await driver.js<number>(`document.querySelectorAll('.session-tab').length`)
    const navigationWasExpanded = await driver.js<boolean>(
      `document.querySelector('.app-shell').dataset.navigationCollapsed !== 'true'`,
    )
    if (navigationWasExpanded)
      await driver.click('.panel-divider--navigation .panel-divider__capsule')
    await driver.wait(`document.querySelector('.session-group-switcher') === null`)
    await driver.closeActiveGroupViaContextMenu()
    await driver.wait(`document.querySelector('.unsaved-dialog[open]')`)
    await driver.click('[aria-label="取消离开文件"]')
    await driver.wait(`!document.querySelector('.unsaved-dialog[open]')`)
    const keptAfterCancel = await driver.js<boolean>(
      `document.querySelectorAll('.session-tab').length === ${String(beforeClose)} && document.querySelector('[data-file-path="README.md"] .cm-content')?.textContent.includes('未保存的双窗格正文') === true`,
    )
    if (!keptAfterCancel) throw new Error('取消整组关闭后标签或文件草稿丢失')
    images.push(await driver.context.capture('verify-workbench-files.png'))
    await driver.closeActiveGroupViaContextMenu()
    await driver.wait(`document.querySelector('.unsaved-dialog[open]')`)
    await driver.click('.unsaved-dialog__discard')
    await driver.wait(
      `document.querySelectorAll('.session-tab').length === 0 && !document.querySelector('[data-terminal-id]')`,
    )
    if (navigationWasExpanded)
      await driver.click('.panel-divider--navigation .panel-divider__capsule')
  } finally {
    await driver.js(`window.dshDesktop.settings.update({ editorAutoSave: true })`)
  }
}

/** 验证会话归档后的搜索过滤、全选联动复位及批量永久删除流程。 */
export async function verifyArchivedSessionsBatchDelete(
  driver: WorkspaceTabsDriver,
  sessions: readonly string[],
  images: string[],
): Promise<void> {
  await driver.js(
    `window.dshDesktop.host.call('promptSession', { sessionId: ${JSON.stringify(sessions[0])}, mode: 'queue', content: [{ type: 'text', text: '归档多选验收正文' }] })`,
  )
  await driver.wait(
    `(await window.dshDesktop.host.call('listSessions', {})).items.some(item => item.sessionId === ${JSON.stringify(sessions[0])} && !item.blank)`,
  )
  // 离线验收注入了占位凭据，消息落盘后显式中止不可达端点的重试循环。
  await driver.js(
    `window.dshDesktop.host.call('cancelSession', { sessionId: ${JSON.stringify(sessions[0])} })`,
  )
  await driver.wait(
    `(await window.dshDesktop.host.call('listSessions', {})).items.some(item => item.sessionId === ${JSON.stringify(sessions[0])} && !item.blank && !item.running)`,
  )
  /* oxlint-disable no-await-in-loop -- 依次归档两个测试会话。 */
  for (const id of sessions.slice(0, 2)) {
    await driver.js(
      `window.dshDesktop.host.call('archiveSession', { sessionId: ${JSON.stringify(id)} })`,
    )
  }
  /* oxlint-enable no-await-in-loop */
  await driver.click('#open-settings')
  await driver.wait(
    `document.querySelector('.settings-nav__items [data-menu-id*="archived-sessions"]')`,
  )
  await driver.click('.settings-nav__items [data-menu-id*="archived-sessions"]')
  await driver.wait(`document.querySelectorAll('.settings-archive-list > li').length === 2`)
  await driver.fill('[aria-label="搜索已归档会话"]', '第二份')
  await driver.wait(`document.querySelectorAll('.settings-archive-list > li').length === 1`)
  await driver.click('.settings-archive-selection input[type="checkbox"]')
  await driver.wait(
    `document.querySelector('.settings-archive-selection')?.textContent.includes('已选 1 项')`,
  )
  await driver.fill('[aria-label="搜索已归档会话"]', '')
  await driver.wait(
    `document.querySelector('.settings-archive-selection')?.textContent.includes('已选 0 项')`,
  )
  await driver.click('.settings-archive-selection input[type="checkbox"]')
  await driver.js(
    `[...document.querySelectorAll('.settings-archive-selection button')].find(node => node.textContent.includes('删除所选'))?.click()`,
  )
  await driver.wait(
    `document.querySelector('.ant-modal:has(.settings-archive-delete-list)')?.textContent.includes('永久删除 2 个归档会话')`,
  )
  images.push(await driver.context.capture('verify-workbench-archive-selection.png'))
  await driver.click('.ant-modal:has(.settings-archive-delete-list) .ant-btn-dangerous')
  await driver.wait(
    `document.querySelector('.settings-page')?.textContent.includes('暂无已归档会话')`,
  )
  await driver.click('[aria-label="关闭设置"]')
}
