/**
 * 主进程工作台会话分屏、拖拽重排与请求恢复阶段验收器：被 `workspace-tabs-verifier.ts` 编排调用，
 * 负责核实单标签自动收起、批量创建打开 3 个会话标签、拖拽预览取消与成对分屏、分屏组原子排序、
 * 独立草稿与 35 段长对话恢复重试提示、分屏比例调整、满员分屏拒收以及组外切换复原。
 * 不持有独立系统资源，退出恢复检查时重置媒体仿真。
 */
import { emulateVerificationMedia } from './desktop-verifier.ts'
import { pollRenderer, waitForMediaFeature, waitForViewportSettled } from './verification-wait.ts'
import { workPanelSelector, type WorkspaceTabsDriver } from './workspace-tabs-driver.ts'

const SEED_SESSION_TITLES = ['第一份独立草稿', '第二份独立草稿', '第三个独立标签'] as const

const SPLIT_VIEWPORTS = [
  [1280, 'dark'],
  [1280, 'light'],
  [1800, 'dark'],
  [1800, 'light'],
] as const

/** 验证启动初始单标签收起态，并在隔离项目下创建与打开 3 个验收会话标签。 */
export async function verifySingleTabHideAndSeedSessions(
  driver: WorkspaceTabsDriver,
): Promise<string[]> {
  await emulateVerificationMedia(driver.win)
  await driver.win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', {
    enabled: true,
  })
  driver.win.webContents.setBackgroundThrottling(false)
  await driver.wait(`document.querySelector('.app-shell')`)
  // 启动初始态仅有 0 或 1 个标签且侧栏展开：顶栏胶囊应自动收起且不渲染冗余浮动入口，同时保留顶部渐进模糊。
  await driver.wait(
    `document.querySelector('.app-shell')?.dataset.sessionTabsVisible === 'false' && document.querySelector('.session-tabs-frame')?.getAttribute('aria-hidden') === 'true' && document.querySelector('.session-tabs-frame')?.inert === true && document.querySelector('[data-floating-tab-actions="true"]') === null && document.querySelectorAll('[aria-label="平铺选择标签"], [data-tab-overview-trigger="true"]').length === 0 && document.querySelectorAll('[aria-label="新建工作标签"]').length === 0 && document.querySelector('.main-island [data-top-progressive-blur="true"]') !== null`,
  )
  const sessions = await driver.js<string[]>(`(async () => {
    const { workspace } = await window.dshDesktop.host.call('createWorkspace', { path: ${JSON.stringify(process.env.MYDSH_VERIFY_PROJECT)} })
    const ids = []
    for (const title of ${JSON.stringify(SEED_SESSION_TITLES)}) {
      const result = await window.dshDesktop.host.call('createSessionForWorkspace', { workspaceId: workspace.workspaceId })
      await window.dshDesktop.host.call('renameSession', { sessionId: result.sessionId, title })
      ids.push(result.sessionId)
    }
    return ids
  })()`)
  /* oxlint-disable no-await-in-loop -- 依次通过搜索弹窗打开每个会话标签并核对标签栏展开时机。 */
  for (const [index, sessionId] of sessions.entries()) {
    await driver.click('.session-search-trigger')
    const title = SEED_SESSION_TITLES[index]!
    await driver.wait(
      `[...document.querySelectorAll('.session-search-result')].some(node => node.textContent.includes(${JSON.stringify(title)}))`,
    )
    await driver.js(`(() => {
      const result = [...document.querySelectorAll('.session-search-result')]
        .find(node => node.textContent.includes(${JSON.stringify(title)}))
      if (result) result.id = 'verify-open-work-tab'
    })()`)
    await driver.click('#verify-open-work-tab')
    await driver.wait(
      `document.querySelector('.session-tab[aria-selected="true"]')?.dataset.sessionTab === ${JSON.stringify(sessionId)}`,
    )
    if (index === 1) {
      await driver.wait(
        `document.querySelectorAll('.session-tab').length >= 2 && document.querySelector('.app-shell')?.dataset.sessionTabsVisible === 'true' && document.querySelector('.session-tabs-frame')?.getAttribute('aria-hidden') === 'false' && document.querySelector('.session-tabs-frame')?.inert === false && document.querySelector('[data-floating-tab-actions="true"]') === null && document.querySelectorAll('[aria-label="平铺选择标签"], [data-tab-overview-trigger="true"]').length === 0 && document.querySelectorAll('[aria-label="新建工作标签"]').length === 0`,
      )
    }
  }
  /* oxlint-enable no-await-in-loop */
  return sessions
}

async function verifyCancelledDragLiftPreview(
  driver: WorkspaceTabsDriver,
  secondSessionId: string,
  images: string[],
): Promise<void> {
  await driver.click(`[data-session-tab=${JSON.stringify(secondSessionId)}]`)
  await driver.wait(
    `document.querySelector(${JSON.stringify(workPanelSelector(secondSessionId))})?.checkVisibility()`,
  )
  await driver.fill(
    `${workPanelSelector(secondSessionId)} textarea`,
    '乙会话：保留中文、多行与独立草稿\n第二行',
  )
  const liftOrigin = await driver.js<{ x: number; y: number }>(`(() => {
    const tab = document.querySelector('[data-session-tab=' + JSON.stringify(${JSON.stringify(secondSessionId)}) + ']').getBoundingClientRect()
    return { x: Math.round(tab.left + 40), y: Math.round(tab.top + tab.height / 2) }
  })()`)
  driver.win.webContents.sendInputEvent({
    type: 'mouseDown',
    ...liftOrigin,
    button: 'left',
    clickCount: 1,
  })
  driver.win.webContents.sendInputEvent({
    type: 'mouseMove',
    x: liftOrigin.x + 3,
    y: liftOrigin.y + 18,
  })
  await driver.wait(`document.querySelector('.tab-drag-card[data-preview-kind="session"]')`)
  const previewHasDraft = await driver.js<boolean>(
    `document.querySelector('.tab-drag-snapshot textarea')?.value.includes('乙会话') === true`,
  )
  if (!previewHasDraft) {
    throw new Error('拖出标签后没有保留当前草稿的内容预览')
  }
  images.push(await driver.context.capture('verify-workbench-drag-lift.png'))
  driver.win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
  driver.win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
  driver.win.webContents.sendInputEvent({
    type: 'mouseUp',
    ...liftOrigin,
    button: 'left',
    clickCount: 1,
  })
  await driver.wait(
    `!document.querySelector('.tab-drag-card') && !document.body.hasAttribute('data-workbench-dragging')`,
  )
  if (
    await driver.js<boolean>(
      `document.querySelector('.workbench-surface').hasAttribute('data-workbench-split')`,
    )
  ) {
    throw new Error('取消拖拽改变了分屏布局')
  }
}

async function verifyDragToRightSplitPlacement(
  driver: WorkspaceTabsDriver,
  firstSessionId: string,
  images: string[],
): Promise<void> {
  const splitDrag = await driver.js<{ x: number; y: number; toX: number; toY: number }>(`(() => {
    const tab = document.querySelector('[data-session-tab=' + JSON.stringify(${JSON.stringify(firstSessionId)}) + ']').getBoundingClientRect()
    const surface = document.querySelector('.workbench-surface').getBoundingClientRect()
    return {
      x: Math.round(tab.left + tab.width / 2),
      y: Math.round(tab.top + tab.height / 2),
      toX: Math.round(surface.right - 50),
      toY: Math.round(surface.top + 140),
    }
  })()`)
  driver.win.webContents.sendInputEvent({ type: 'mouseMove', x: splitDrag.x, y: splitDrag.y })
  driver.win.webContents.sendInputEvent({
    type: 'mouseDown',
    x: splitDrag.x,
    y: splitDrag.y,
    button: 'left',
    clickCount: 1,
  })
  driver.win.webContents.sendInputEvent({
    type: 'mouseMove',
    x: splitDrag.x + 12,
    y: splitDrag.y + 12,
  })
  driver.win.webContents.sendInputEvent({ type: 'mouseMove', x: splitDrag.toX, y: splitDrag.toY })
  await driver.wait(`document.querySelector('.tab-split-preview')`)
  await driver.wait(
    `document.querySelectorAll('.tab-split-preview > div').length === 2 && document.querySelector('.workbench-surface[data-drop-side="right"]')`,
  )
  images.push(await driver.context.capture('verify-workbench-drag-placement.png'))
  driver.win.webContents.sendInputEvent({
    type: 'mouseUp',
    x: splitDrag.toX,
    y: splitDrag.toY,
    button: 'left',
    clickCount: 1,
  })
  await driver.wait(`document.querySelector('.workbench-surface[data-workbench-split]')`)
  await driver.wait(`!document.querySelector('.tab-drag-card')`)
}

/** 验证拖拽预览取消、成对分屏建立以及分屏组作为原子单元的顶栏排序约束。 */
export async function verifySessionDragSplitAndGroupReorder(
  driver: WorkspaceTabsDriver,
  sessions: readonly string[],
  images: string[],
): Promise<{ readonly pair: readonly [string, string]; readonly pairSelector: string }> {
  await verifyCancelledDragLiftPreview(driver, sessions[1]!, images)
  await verifyDragToRightSplitPlacement(driver, sessions[0]!, images)
  const pair: readonly [string, string] = [sessions[1]!, sessions[0]!]
  const pairSelector = `[data-split-group=${JSON.stringify(JSON.stringify(pair))}]`
  await driver.wait(
    `document.querySelector(${JSON.stringify(pairSelector)})?.querySelectorAll('.session-tab').length === 2`,
  )
  const moves = [
    { id: sessions[2]!, target: pairSelector, expected: [sessions[2]!, ...pair], toEdge: false },
    {
      id: sessions[0]!,
      target: `[data-session-tab=${JSON.stringify(sessions[2])}]`,
      expected: [...pair, sessions[2]!],
      toEdge: true,
    },
  ] as const
  /* oxlint-disable no-await-in-loop -- 连续两次重排依赖前一次排序后的标签位置。 */
  for (const step of moves) {
    const move = await driver.js<{ x: number; y: number; toX: number }>(`(() => {
      const source = document.querySelector('[data-session-tab=' + JSON.stringify(${JSON.stringify(step.id)}) + ']').getBoundingClientRect()
      const dest = document.querySelector(${JSON.stringify(step.target)}).getBoundingClientRect()
      const root = document.querySelector('.session-tab-glass').getBoundingClientRect()
      return {
        x: Math.round(source.left + source.width / 2),
        y: Math.round(source.top + source.height / 2),
        toX: Math.round(${step.toEdge ? 'root.left + 1' : 'dest.left + dest.width / 2'}),
      }
    })()`)
    driver.win.webContents.sendInputEvent({
      type: 'mouseDown',
      x: move.x,
      y: move.y,
      button: 'left',
      clickCount: 1,
    })
    driver.win.webContents.sendInputEvent({ type: 'mouseMove', x: move.toX, y: move.y })
    await driver.wait(`document.querySelector('[data-tab-unit][data-dragging]')`)
    const withinTrack = await driver.js<boolean>(`(() => {
      const unit = document.querySelector('[data-tab-unit][data-dragging]').getBoundingClientRect()
      const root = document.querySelector('.session-tab-glass').getBoundingClientRect()
      return unit.left >= root.left - 1 && unit.right <= root.right + 1
    })()`)
    if (!withinTrack) {
      throw new Error('宽标签组拖到边缘时越出标签轨道')
    }
    driver.win.webContents.sendInputEvent({
      type: 'mouseUp',
      x: move.toX,
      y: move.y,
      button: 'left',
      clickCount: 1,
    })
    await driver.wait(
      `JSON.stringify([...document.querySelectorAll('.session-tab')].map(node => node.dataset.sessionTab).filter(id => ${JSON.stringify(sessions)}.includes(id))) === ${JSON.stringify(JSON.stringify(step.expected))}`,
    )
    const pairIntact = await driver.js<boolean>(
      `document.querySelector(${JSON.stringify(pairSelector)})?.querySelectorAll('.session-tab').length === 2`,
    )
    if (!pairIntact) {
      throw new Error('标签重排拆散了分屏组')
    }
  }
  /* oxlint-enable no-await-in-loop */
  await driver.wait(
    `(() => { const units = [...document.querySelectorAll('[data-tab-unit]')].map(node => node.getBoundingClientRect()); return units.every((unit, index) => index === 0 || unit.left >= units[index - 1].right - 1) })()`,
  )
  await driver.js(
    'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))',
  )
  images.push(await driver.context.capture('verify-workbench-group-reorder.png'))
  return { pair, pairSelector }
}

async function seedSplitDraftsAndLongSnapshot(
  driver: WorkspaceTabsDriver,
  sessions: readonly string[],
): Promise<string> {
  const firstPanel = workPanelSelector(sessions[0]!)
  const secondPanel = workPanelSelector(sessions[1]!)
  await driver.fill(`${firstPanel} textarea`, '甲会话：只发送到甲')
  const draftsIntact = await driver.js<boolean>(
    `document.querySelector(${JSON.stringify(`${firstPanel} textarea`)})?.value === '甲会话：只发送到甲' && document.querySelector(${JSON.stringify(`${secondPanel} textarea`)})?.value.includes('乙会话') === true`,
  )
  if (!draftsIntact) {
    throw new Error('分屏聊天草稿发生串用')
  }
  const events = Array.from({ length: 35 }, (_, index) => ({
    type: 'assistant/message',
    seq: index + 1,
    time: 1_700_000_000_000 + index,
    data: {
      turn: index + 1,
      step: 1,
      message: {
        content: [
          {
            type: 'text',
            text: `第 ${String(index + 1)} 段：检查实际阅读布局。\n\n${'正文应保持可读，底部输入区不遮挡最后的消息。'.repeat(8)}`,
          },
        ],
      },
    },
  }))
  driver.context.emit({
    type: 'session/snapshot',
    sessionId: sessions[0]!,
    events,
    lastSeq: 35,
    hasMore: false,
  })
  await driver.wait(
    `document.querySelector(${JSON.stringify(firstPanel)})?.textContent.includes('第 35 段')`,
  )
  await driver.wait(
    `(() => { const pane = document.querySelector(${JSON.stringify(firstPanel)}); const view = pane?.querySelector('[aria-label="会话对话"]'); return Boolean(view) && Math.abs(view.scrollHeight - view.clientHeight - view.scrollTop) < 2 && Math.abs(view.getBoundingClientRect().bottom - pane.getBoundingClientRect().bottom) < 3 })()`,
  )
  return firstPanel
}

/** 验证双窗格草稿隔离、35 段长对话滚动与网络重试恢复提示在多主题/无障碍下的布局表现。 */
export async function verifySplitDraftsAndRequestRecovery(
  driver: WorkspaceTabsDriver,
  sessions: readonly string[],
  images: string[],
): Promise<void> {
  const firstPanel = await seedSplitDraftsAndLongSnapshot(driver, sessions)
  let seq = 36
  const emitRecovery = (type: string, data: Record<string, unknown>): void => {
    driver.context.emit({
      type: 'session/event',
      sessionId: sessions[0]!,
      event: { type, seq, time: Date.now(), data },
    })
    seq += 1
  }
  driver.context.running(sessions[0]!, true)
  emitRecovery('turn/start', { turn: 36 })
  emitRecovery('step/start', { turn: 36, step: 1 })
  emitRecovery('user/message', {
    source: { kind: 'user' },
    content: [{ type: 'text', text: '断线后保留已有工具结果并继续' }],
  })
  emitRecovery('llm/retry', {
    turn: 36,
    step: 1,
    retryId: 'verify-recovery',
    retry: 3,
    maxRetries: 5,
    delayMs: 30_000,
    failure: {
      code: 'NETWORK',
      message: 'ChatGPT 发送请求或等待响应失败：other side closed (UND_ERR_SOCKET)',
    },
  })
  await driver.wait(`document.querySelector('[data-model-retry="waiting"]')`)
  await driver.click('[data-model-retry] summary')
  await verifyRecoveryViewports(driver, firstPanel, images)
  emitRecovery('llm/retry-started', { turn: 36, step: 1, retryId: 'verify-recovery', retry: 3 })
  await driver.wait(
    `document.querySelector('[data-model-retry="requesting"]')?.textContent.includes('正在等待响应')`,
  )
  emitRecovery('assistant/chunk', {
    turn: 36,
    step: 1,
    chunk: { type: 'text-delta', index: 0, text: '连接已恢复' },
  })
  await driver.wait(
    `!document.querySelector('[data-model-retry]') && document.querySelector(${JSON.stringify(firstPanel)})?.textContent.includes('连接已恢复')`,
  )
  emitRecovery('turn/end', { turn: 36, reason: { kind: 'completed' } })
  driver.context.running(sessions[0]!, false)
  console.log('desktop-shell-verify-local: request-recovery', {
    waiting: true,
    requesting: true,
    resumed: true,
    themes: 2,
    sizes: 2,
    accessible: true,
  })
}

async function verifyRecoveryViewports(
  driver: WorkspaceTabsDriver,
  firstPanel: string,
  images: string[],
): Promise<void> {
  /* oxlint-disable no-await-in-loop -- 同一窗口按尺寸与主题顺序验收双窗格与重试卡片。 */
  for (const [width, scheme] of SPLIT_VIEWPORTS) {
    driver.win.setSize(width, width === 1280 ? 800 : 1000)
    driver.context.appearance(scheme)
    await waitForViewportSettled(driver.win, { scheme })
    const layoutPolled = await pollRenderer<boolean>(driver.win, {
      probe: `(() => {
        const view = document.querySelector(${JSON.stringify(firstPanel)})?.querySelector('[aria-label="会话对话"]')
        if (view) view.scrollTop = view.scrollHeight
        const panes = [...document.querySelectorAll('.work-tab-panel:not([hidden])')]
          .map(node => node.getBoundingClientRect())
          .sort((a, b) => a.left - b.left)
        const root = getComputedStyle(document.documentElement)
        return (
          panes.length === 2 &&
          panes.every(box => box.width > 300 && box.height > 450 && box.bottom <= innerHeight) &&
          panes[0].right < panes[1].left &&
          root.getPropertyValue('--window-edge') === root.getPropertyValue('--window-gap') &&
          document.documentElement.scrollWidth === innerWidth
        )
      })()`,
      condition: 'state === true',
      timeoutMs: 3_000,
    })
    if (!layoutPolled.ok) {
      const detail = await driver.js(
        `({ panes: [...document.querySelectorAll('.work-tab-panel:not([hidden])')].map(node => node.getBoundingClientRect().toJSON()), width: innerWidth, height: innerHeight, scroll: document.documentElement.scrollWidth, edge: getComputedStyle(document.documentElement).getPropertyValue('--window-edge'), gap: getComputedStyle(document.documentElement).getPropertyValue('--window-gap') })`,
      )
      throw new Error(`双窗格尺寸、间距或根滚动验收失败：${JSON.stringify(detail)}`)
    }
    images.push(await driver.context.capture(`verify-workbench-${String(width)}-${scheme}.png`))
    const recoveryPolled = await pollRenderer<Record<string, unknown>>(driver.win, {
      probe: `(() => {
        const view = document.querySelector(${JSON.stringify(firstPanel)})?.querySelector('[aria-label="会话对话"]')
        if (view) view.scrollTop = view.scrollHeight
        const row = document.querySelector('[data-model-retry]')
        const style = row ? getComputedStyle(row) : null
        const box = row?.getBoundingClientRect()
        const composer = row?.closest('.work-tab-panel')?.querySelector('.composer-card')?.getBoundingClientRect()
        return {
          visible: row?.checkVisibility() === true,
          count: row?.textContent.includes('3 / 5') === true,
          reason: row?.textContent.includes('UND_ERR_SOCKET') === true,
          fits: Boolean(row && box && composer && row.scrollWidth <= row.clientWidth + 1 && box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= composer.top),
          border: Boolean(style && ['Top', 'Right', 'Bottom', 'Left'].every(side => Number.parseFloat(style['border' + side + 'Width']) > 0)),
          background: style?.backgroundColor,
          stop: Boolean(document.querySelector('button[aria-label="停止运行"]')),
          rect: box?.toJSON(),
        }
      })()`,
      condition: `state.visible && state.count && state.reason && state.fits && state.border && state.background !== 'rgba(0, 0, 0, 0)' && state.stop`,
      timeoutMs: 2_500,
    })
    if (!recoveryPolled.ok) {
      throw new Error(`恢复提示布局验收失败：${JSON.stringify(recoveryPolled)}`)
    }
  }
  /* oxlint-enable no-await-in-loop */
  await emulateVerificationMedia(driver.win, [
    { name: 'forced-colors', value: 'active' },
    { name: 'prefers-reduced-motion', value: 'reduce' },
    { name: 'prefers-reduced-transparency', value: 'reduce' },
  ])
  await waitForMediaFeature(driver.win, '(forced-colors: active)')
  await driver.wait(`document.querySelector('[data-model-retry]')?.checkVisibility()`)
  images.push(await driver.context.capture('verify-workbench-retry-accessible.png'))
  await emulateVerificationMedia(driver.win)
}

async function verifyDividerResizeAndFullGroupRejection(
  driver: WorkspaceTabsDriver,
  thirdSessionId: string,
  group: { readonly pair: readonly [string, string]; readonly pairSelector: string },
  images: string[],
): Promise<string> {
  const divider = await driver.js<{ x: number; y: number }>(`(() => {
    const bar = document.querySelector('[aria-label="调整分屏比例"]').getBoundingClientRect()
    return { x: Math.round(bar.left + bar.width / 2), y: Math.round(bar.top + 100) }
  })()`)
  driver.win.webContents.sendInputEvent({
    type: 'mouseDown',
    ...divider,
    button: 'left',
    clickCount: 1,
  })
  driver.win.webContents.sendInputEvent({ type: 'mouseMove', x: divider.x + 130, y: divider.y })
  await driver.wait(
    `Number(document.querySelector('[aria-label="调整分屏比例"]').getAttribute('aria-valuenow')) > 55`,
  )
  driver.win.webContents.sendInputEvent({
    type: 'mouseUp',
    x: divider.x + 130,
    y: divider.y,
    button: 'left',
    clickCount: 1,
  })
  images.push(await driver.context.capture('verify-workbench-resized-split.png'))
  const groupedRatio = await driver.js<string>(
    `document.querySelector('[aria-label="调整分屏比例"]').getAttribute('aria-valuenow')`,
  )
  const rejectedDrag = await driver.js<{ x: number; y: number; toX: number; toY: number }>(`(() => {
    const tab = document.querySelector('[data-session-tab=' + JSON.stringify(${JSON.stringify(thirdSessionId)}) + ']').getBoundingClientRect()
    const surface = document.querySelector('.workbench-surface').getBoundingClientRect()
    return {
      x: Math.round(tab.left + 40),
      y: Math.round(tab.top + tab.height / 2),
      toX: Math.round(surface.right - 60),
      toY: Math.round(surface.top + 160),
    }
  })()`)
  driver.win.webContents.sendInputEvent({
    type: 'mouseDown',
    x: rejectedDrag.x,
    y: rejectedDrag.y,
    button: 'left',
    clickCount: 1,
  })
  driver.win.webContents.sendInputEvent({
    type: 'mouseMove',
    x: rejectedDrag.toX,
    y: rejectedDrag.toY,
  })
  await driver.wait(`document.querySelector('.tab-drag-card[data-drop-invalid]')`)
  if (
    await driver.js<boolean>(
      `Boolean(document.querySelector('.tab-split-preview, .workbench-surface[data-drop-side]'))`,
    )
  ) {
    throw new Error('满员分屏组仍显示可接纳第三标签的落点')
  }
  images.push(await driver.context.capture('verify-workbench-full-group-rejected.png'))
  driver.win.webContents.sendInputEvent({
    type: 'mouseUp',
    x: rejectedDrag.toX,
    y: rejectedDrag.toY,
    button: 'left',
    clickCount: 1,
  })
  await driver.wait(
    `!document.querySelector('.tab-drag-card') && !document.body.hasAttribute('data-workbench-dragging')`,
  )
  const groupUnchanged = await driver.js<boolean>(
    `document.querySelector(${JSON.stringify(group.pairSelector)})?.querySelectorAll('.session-tab').length === 2 && document.querySelectorAll('.work-tab-panel:not([hidden])').length === 2 && [...document.querySelectorAll('.work-tab-panel:not([hidden])')].every(node => ${JSON.stringify(group.pair)}.includes(node.dataset.workPanel)) && document.querySelector('[aria-label="调整分屏比例"]').getAttribute('aria-valuenow') === ${JSON.stringify(groupedRatio)}`,
  )
  if (!groupUnchanged) {
    throw new Error('无效拖入改变了原分屏成员、焦点或比例')
  }
  return groupedRatio
}

/** 验证分隔线拖拽调比、满员分屏组拒收第三标签、组外切换保留独立草稿、返回复原与合并分屏。 */
export async function verifySplitResizeRejectionAndGroupRestore(
  driver: WorkspaceTabsDriver,
  sessions: readonly string[],
  group: { readonly pair: readonly [string, string]; readonly pairSelector: string },
  images: string[],
): Promise<void> {
  const groupedRatio = await verifyDividerResizeAndFullGroupRejection(
    driver,
    sessions[2]!,
    group,
    images,
  )
  await driver.click(`[data-session-tab=${JSON.stringify(sessions[2])}]`)
  await driver.wait(
    `document.querySelectorAll('.work-tab-panel:not([hidden])').length === 1 && document.querySelector('.work-tab-panel:not([hidden])')?.dataset.workPanel === ${JSON.stringify(sessions[2])} && !document.querySelector('.workbench-surface[data-workbench-split]')`,
  )
  await driver.fill(
    `${workPanelSelector(sessions[2]!)} textarea`,
    '丙会话：这是独立标签，不替换甲乙',
  )
  images.push(await driver.context.capture('verify-workbench-outside-group.png'))
  await driver.click(`[data-session-tab=${JSON.stringify(sessions[0])}]`)
  await driver.wait(
    `document.querySelectorAll('.work-tab-panel:not([hidden])').length === 2 && [...document.querySelectorAll('.work-tab-panel:not([hidden])')].every(node => ${JSON.stringify(sessions.slice(0, 2))}.includes(node.dataset.workPanel))`,
  )
  const restoredGroupOk = await driver.js<boolean>(
    `document.querySelector('[aria-label="调整分屏比例"]').getAttribute('aria-valuenow') === ${JSON.stringify(groupedRatio)} && document.querySelector(${JSON.stringify(`${workPanelSelector(sessions[1]!)} textarea`)})?.value.includes('乙会话') === true`,
  )
  if (!restoredGroupOk) {
    throw new Error('返回分屏组后原成员、比例或草稿丢失')
  }
  await driver.click(`[data-session-tab=${JSON.stringify(sessions[2])}]`)
  await driver.wait(
    `document.querySelector(${JSON.stringify(`${workPanelSelector(sessions[2]!)} textarea`)})?.checkVisibility()`,
  )
  const thirdDraftIntact = await driver.js<boolean>(
    `document.querySelector(${JSON.stringify(`${workPanelSelector(sessions[2]!)} textarea`)})?.value.includes('丙会话') === true`,
  )
  if (!thirdDraftIntact) {
    throw new Error('独立标签草稿被分屏切换覆盖')
  }
  await driver.click(`[data-session-tab=${JSON.stringify(sessions[1])}]`)
  await driver.wait(`document.querySelectorAll('.work-tab-panel:not([hidden])').length === 2`)
  images.push(await driver.context.capture('verify-workbench-restored-group.png'))
  await driver.js(
    `document.querySelector('[aria-label="调整分屏比例"]').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`,
  )
  await driver.wait(
    `document.querySelector('[aria-label="调整分屏比例"]').getAttribute('aria-valuenow') === '50'`,
  )
  await driver.click(`[data-session-tab=${JSON.stringify(sessions[1])}]`)
  await driver.click('[aria-label="合并分屏"]')
  await driver.wait(`document.querySelectorAll('.work-tab-panel:not([hidden])').length === 1`)
}
