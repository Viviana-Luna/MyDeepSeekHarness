/**
 * 主进程工作区审查验收器：在隔离 Electron 窗口内依次验收轨迹虚拟表与检查器、
 * 独立沙箱内置浏览器工作标签（含弹层遮挡避让与菜单退出联动）以及 Git 比较范围与提交分区。
 * 退出浏览器子阶段时注销临时 `https` 协议处理器并关闭浏览器工作标签，避免影响后续标签计数。
 */
import { session, WebContentsView, type BrowserWindow } from 'electron'
import type { DesktopSessionFrame } from '../../shared/session-live.ts'
import { clickTrustedElement, emulateVerificationMedia } from './desktop-verifier.ts'
import { verifySourceControlSections } from './source-control-sections-verifier.ts'
import {
  pollCondition,
  pollRenderer,
  waitForMediaFeature,
  waitForViewportSettled,
} from './verification-wait.ts'
import {
  verifyBrowserMenuExit,
  verifyWorkspacePickers,
  waitForGuestVisibility,
} from './workspace-picker-verifier.ts'

interface TrajectorySample {
  readonly width: number
  readonly height: number
  readonly scheme: 'light' | 'dark'
}

const TRAJECTORY_SAMPLES: readonly TrajectorySample[] = [
  { width: 1280, height: 800, scheme: 'dark' },
  { width: 1280, height: 800, scheme: 'light' },
  { width: 1800, height: 1000, scheme: 'dark' },
  { width: 1800, height: 1000, scheme: 'light' },
]

const BROWSER_PARTITION_NAME = 'persist:mydsh-browser-v1'
const BROWSER_TEST_ORIGIN = 'https://mydsh-browser-verify.invalid/'

function settleWindow(win: BrowserWindow): Promise<unknown> {
  return win.webContents.executeJavaScript('new Promise(resolve => setTimeout(resolve, 250))')
}

function buildTrajectoryFixtureEvents(): Array<{
  type: string
  seq: number
  time: number
  data: unknown
}> {
  const events: Array<{ type: string; seq: number; time: number; data: unknown }> = []
  const push = (type: string, data: unknown): void => {
    events.push({ type, seq: events.length, time: 1_700_000_000_000 + events.length * 100, data })
  }
  push('turn/start', { turn: 1 })
  push('step/start', { turn: 1, step: 1 })
  push('request/header', {
    header: {
      tools: [
        {
          name: 'exec_command',
          description: '运行命令',
          parameters: { type: 'object', properties: { cmd: { type: 'string' } } },
        },
      ],
    },
  })
  push('user/message', {
    content: [{ type: 'text', text: '检查项目，保留全部改动' }],
    source: { kind: 'user' },
  })
  push('assistant/message', {
    turn: 1,
    step: 1,
    message: { content: [{ type: 'text', text: '先检查项目入口与构建配置。' }] },
  })
  for (let index = 0; index < 220; index += 1) {
    push('tool/call', {
      turn: 1,
      step: 1,
      callId: `verify-${String(index)}`,
      name: 'exec_command',
      arguments: JSON.stringify({
        cmd: `读取项目文件 ${String(index)}`,
        detail: '保留长参数原文。'.repeat(100),
      }),
    })
    push('tool/result', {
      turn: 1,
      step: 1,
      message: {
        source: { callId: `verify-${String(index)}` },
        content: [
          {
            type: 'tool-result',
            isError: false,
            content: [
              {
                type: 'text',
                text: `文件 ${String(index)} 读取完成\n${'这是一行实际结果。\n'.repeat(80)}`,
              },
            ],
          },
        ],
      },
    })
  }
  push('turn/end', { turn: 1 })
  return events
}

const TRAJECTORY_LAYOUT_PROBE = `(() => {
  const table = document.querySelector('[aria-label="轨迹记录表"]')
  const inspector = document.querySelector('[aria-label="轨迹记录检查器"]')
  if (!table || !inspector) return { mounted: false }
  const rows = [...table.querySelectorAll('[data-record-id]')]
  const tableBox = table.getBoundingClientRect()
  const inspectorBox = inspector.getBoundingClientRect()
  const tabs = inspector.querySelector('[role="tablist"]')
  const tabPanel = inspector.querySelector('[role="tabpanel"]')
  return {
    dense: rows.length > 10 && rows.every(row => Math.abs(row.getBoundingClientRect().height - 30) < 1),
    noSideTools: !document.querySelector('.conversation-tools'),
    noHeader: !document.querySelector('.conversation-header'),
    virtual: rows.length < 100 && Number(table.getAttribute('aria-rowcount')) > 220,
    separated:
      inspectorBox.left >= tableBox.right - 1 &&
      inspectorBox.right <= innerWidth &&
      inspectorBox.bottom <= innerHeight,
    noInlineJson: !table.querySelector('pre, .cm-editor, details'),
    noComposer: !document.querySelector('.work-tab-panel:not([hidden]) .composer-dock'),
    wrapped: [...inspector.querySelectorAll('.cm-scroller')].every(
      node => node.scrollWidth <= node.clientWidth + 1,
    ),
    tabs: ['概述', '参数', '结果', 'Schema', '计时'].every(label =>
      [...inspector.querySelectorAll('[role="tab"]')].some(tab => tab.textContent === label),
    ),
    tabsFit: Boolean(tabs && tabs.scrollWidth <= tabs.clientWidth + 1),
    scroll: Boolean(tabPanel && tabPanel.scrollHeight > tabPanel.clientHeight),
    overflow: document.documentElement.scrollWidth === innerWidth,
  }
})()`

async function openTrajectoryWorkTab(win: BrowserWindow, sessionId: string): Promise<void> {
  const rowReady = await pollRenderer<boolean>(win, {
    probe: `Boolean(
      document.querySelector('.project-session-list .session-row-shell[data-session-id=' + ${JSON.stringify(JSON.stringify(sessionId))} + ']') ??
      document.querySelector('.pinned-session-group .session-row-shell[data-session-id=' + ${JSON.stringify(JSON.stringify(sessionId))} + ']') ??
      document.querySelector('.session-tab[data-session-tab=' + ${JSON.stringify(JSON.stringify(sessionId))} + ']'),
    )`,
    condition: 'state === true',
    timeoutMs: 3_000,
  })
  if (!rowReady.ok) {
    throw new Error('工作区审查验收未找到目标原生会话行或工作标签')
  }
  const opened = (await win.webContents.executeJavaScript(`(async () => {
    const id = ${JSON.stringify(sessionId)}
    const target =
      document.querySelector('.project-session-list .session-row-shell[data-session-id=' + JSON.stringify(id) + ']') ??
      document.querySelector('.pinned-session-group .session-row-shell[data-session-id=' + JSON.stringify(id) + ']') ??
      document.querySelector('.session-tab[data-session-tab=' + JSON.stringify(id) + ']')?.closest('.session-tab-shell')
    if (!(target instanceof HTMLElement)) return { ok: false, reason: 'missing-target' }
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const rect = target.getBoundingClientRect()
    target.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: Math.round(rect.left + rect.width / 2),
      clientY: Math.round(rect.top + rect.height / 2),
    }))
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const items = [...document.querySelectorAll('[role="menuitem"]')]
      const item = items.find(node => node.textContent?.trim() === '查看轨迹')
      if (item instanceof HTMLElement) {
        item.click()
        return { ok: true }
      }
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    return {
      ok: false,
      reason: 'missing-menu-item',
      targetClass: target.className,
      menuItems: [...document.querySelectorAll('[role="menuitem"]')].map(node => node.textContent?.trim()),
    }
  })()`)) as { ok: boolean; reason?: string; targetClass?: string; menuItems?: string[] }
  if (!opened.ok) {
    throw new Error(`工作区审查验收无法经右键菜单打开轨迹新标签页：${JSON.stringify(opened)}`)
  }
  const mounted = await pollRenderer<boolean>(win, {
    probe: `document.querySelector('.work-tab-panel:not([hidden]) #trajectory-view') !== null && document.querySelector('[data-work-tab="trajectory"]') !== null`,
    condition: 'state === true',
    timeoutMs: 3_000,
  })
  if (!mounted.ok) {
    throw new Error('点击「查看轨迹」后未在顶栏打开独立轨迹标签页')
  }
}

async function closeTrajectoryWorkTab(win: BrowserWindow, sessionId: string): Promise<void> {
  const tabKey = `trajectory:${sessionId}`
  await win.webContents.executeJavaScript(`(() => {
    const tab = document.querySelector('[data-session-tab=' + ${JSON.stringify(JSON.stringify(tabKey))} + ']')
    tab?.closest('.session-tab-shell')?.querySelector('.session-tab-close')?.click()
  })()`)
  await pollRenderer<boolean>(win, {
    probe: `document.querySelector('[data-session-tab=' + ${JSON.stringify(JSON.stringify(tabKey))} + ']') === null`,
    condition: 'state === true',
    timeoutMs: 2_000,
  })
}

async function verifyTrajectorySample(
  win: BrowserWindow,
  sample: TrajectorySample,
  appearance: (scheme: 'light' | 'dark') => void,
  capture: (name: string) => Promise<void>,
): Promise<void> {
  win.setSize(sample.width, sample.height)
  appearance(sample.scheme)
  await waitForViewportSettled(win, { scheme: sample.scheme })
  await pollRenderer<boolean>(win, {
    probe: `document.querySelector('[aria-label="轨迹记录表"] [data-kind="tool"]') !== null`,
    condition: 'state === true',
    timeoutMs: 3_000,
  })
  await win.webContents.executeJavaScript(
    `document.querySelector('[aria-label="轨迹记录表"] [data-kind="tool"]:last-child')?.click()`,
  )
  const polled = await pollRenderer<Record<string, unknown>>(win, {
    probe: TRAJECTORY_LAYOUT_PROBE,
    condition: `Object.values(state).every(value => value === true)`,
    timeoutMs: 3_000,
  })
  console.log('desktop-shell-verify-local: trajectory-review', sample, polled.value)
  if (!polled.ok) {
    throw new Error(
      `轨迹记录表、虚拟列表或独立检查器验收失败：${JSON.stringify({ sample, polled })}`,
    )
  }
  await capture(`verify-trajectory-${String(sample.width)}-${sample.scheme}.png`)
}

async function verifyTrajectoryHighContrast(
  win: BrowserWindow,
  capture: (name: string) => Promise<void>,
): Promise<void> {
  await emulateVerificationMedia(win, [
    { name: 'forced-colors', value: 'active' },
    { name: 'prefers-reduced-motion', value: 'reduce' },
  ])
  await waitForMediaFeature(win, '(forced-colors: active)')
  const accessible = await pollRenderer<Record<string, unknown>>(win, {
    probe: `(() => {
      const overview = document.querySelector('[aria-label="轨迹概览"]')
      const input = document.querySelector('[aria-label="搜索轨迹"]')
      const selected = document.querySelector('[aria-label="轨迹记录表"] [aria-selected="true"]')
      if (!(overview instanceof HTMLElement) || !(input instanceof HTMLInputElement) || !(selected instanceof HTMLElement)) {
        return { ok: false, missing: true }
      }
      input.focus()
      const forced = matchMedia('(forced-colors: active)').matches
      const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches
      const overviewBorder = Number.parseFloat(getComputedStyle(overview).borderTopWidth)
      const inputOutline = Number.parseFloat(getComputedStyle(input.parentElement).outlineWidth)
      const selectedOutline = Number.parseFloat(getComputedStyle(selected).outlineWidth)
      return {
        ok: forced && reduced && overviewBorder > 0 && inputOutline > 0 && selectedOutline > 0,
        forced,
        reduced,
        overviewBorder,
        inputOutline,
        selectedOutline,
      }
    })()`,
    condition: 'state.ok === true',
    timeoutMs: 1_500,
  })
  if (!accessible.ok) {
    throw new Error(`轨迹高对比度或键盘焦点降级未生效：${JSON.stringify(accessible)}`)
  }
  await capture('verify-trajectory-accessible.png')
  await emulateVerificationMedia(win, [])
}

async function openBrowserWorkTab(win: BrowserWindow): Promise<string> {
  win.webContents.send('mydsh:workspace:tab-action', { action: 'new-browser' })
  const polled = await pollRenderer<string | null>(win, {
    probe: `document.querySelector('[data-work-tab="browser"]')?.dataset.sessionTab?.replace(/^browser:/, '') ?? null`,
    condition: 'state !== null',
    timeoutMs: 4_000,
    intervalMs: 50,
  })
  if (!polled.ok || polled.value === null) {
    throw new Error('无法通过桌面菜单动作打开浏览器')
  }
  return polled.value
}

async function waitForIsolatedGuestView(
  win: BrowserWindow,
  browserRequest: (fields: string) => string,
): Promise<{ guest: WebContentsView; isolated: boolean }> {
  let guest: WebContentsView | undefined
  let isolated = false
  await pollCondition(
    async () => {
      guest = win.contentView.children.find(
        (child): child is WebContentsView =>
          child instanceof WebContentsView && child.webContents !== win.webContents,
      )
      if (!guest || !guest.getVisible()) return false
      isolated = (await guest.webContents
        .executeJavaScript(
          `typeof window.dshDesktop === 'undefined' && typeof require === 'undefined' && document.querySelector('h1')?.textContent === '项目预览'`,
        )
        .catch(() => false)) as boolean
      return isolated
    },
    { timeoutMs: 4_000, intervalMs: 40 },
  )
  if (!guest || !guest.getVisible()) {
    const diagnostic = await win.webContents.executeJavaScript(`(async () => ({
      state: await ${browserRequest(`action:'read'`)},
      viewport: document.querySelector('.browser-viewport')?.getBoundingClientRect().toJSON(),
      visible: document.querySelector('.browser-panel')?.checkVisibility(),
      text: document.querySelector('.browser-panel')?.textContent,
      overlays: [...document.querySelectorAll('[role="dialog"],[role="menu"],.ant-tooltip')]
        .filter(node => node.checkVisibility())
        .map(node => node.outerHTML.slice(0, 200)),
    }))()`)
    throw new Error(
      `浏览器网页没有出现在工作标签中：${JSON.stringify({ diagnostic, bounds: guest?.getBounds() })}`,
    )
  }
  if (!isolated) {
    throw new Error('远程网页拥有桌面桥或页面未加载')
  }
  return { guest, isolated }
}

async function verifyBrowserOverlayAndClose(
  win: BrowserWindow,
  guest: WebContentsView,
): Promise<void> {
  await win.webContents.executeJavaScript(`(() => {
    const dialog = document.createElement('div')
    dialog.id = 'verify-browser-overlay'
    dialog.setAttribute('role', 'dialog')
    dialog.style.cssText = 'position:fixed;inset:0;z-index:999;background:#222'
    dialog.textContent = '验收遮挡层'
    document.body.append(dialog)
  })()`)
  if (!(await waitForGuestVisibility(guest, false, 1_500))) {
    throw new Error('浏览器遮挡了页面弹层')
  }
  await win.webContents.executeJavaScript(
    `document.getElementById('verify-browser-overlay')?.remove()`,
  )
  if (!(await waitForGuestVisibility(guest, true, 1_500))) {
    throw new Error('关闭弹层后浏览器未恢复')
  }
  await verifyBrowserMenuExit(win, guest)
  await settleWindow(win)
  await clickTrustedElement(win, '[data-work-tab="session"]')
  if (!(await waitForGuestVisibility(guest, false, 1_500)) || guest.webContents.isDestroyed()) {
    throw new Error('切换工作标签未正确隐藏并保留网页')
  }
  await clickTrustedElement(win, '[data-work-tab="browser"]')
  await waitForGuestVisibility(guest, true, 1_500)
  const guestContents = guest.webContents
  await clickTrustedElement(win, '[aria-label="关闭网页"]')
  if (!(await pollCondition(() => guestContents.isDestroyed(), { timeoutMs: 2_000 }))) {
    throw new Error('关闭网页未释放网页进程')
  }
}

async function exerciseBrowserHistoryOverlayAndClose(
  win: BrowserWindow,
  guest: WebContentsView,
  browserRequest: (fields: string) => string,
  capture: (name: string) => Promise<void>,
): Promise<void> {
  const hostUrl = win.webContents.getURL()
  await win.webContents.executeJavaScript(
    `setTimeout(() => location.assign(${JSON.stringify(new URL('../startup.html', hostUrl).href)}), 0)`,
  )
  await settleWindow(win)
  if (
    win.webContents.getURL() !== hostUrl ||
    guest.webContents.isDestroyed() ||
    !guest.getVisible()
  ) {
    throw new Error('主页面拒绝回退时错误地释放了内置网页')
  }
  await capture('verify-browser-tab.png')
  // 离屏验收窗口不接收网页鼠标事件，必须带用户手势触发跳转以避免 Chromium 忽略历史记录。
  await guest.webContents.executeJavaScript(`document.querySelector('a').click()`, true)
  const historyReady = await pollRenderer<boolean>(win, {
    probe: `document.querySelector('[aria-label="网页后退"]')?.disabled === false`,
    condition: 'state === true',
    timeoutMs: 2_000,
    intervalMs: 50,
  })
  if (!historyReady.ok) {
    throw new Error(
      `网页导航后历史未更新：${JSON.stringify({
        url: guest.webContents.getURL(),
        entries: guest.webContents.navigationHistory.getAllEntries().map(entry => entry.url),
        state: await win.webContents.executeJavaScript(browserRequest(`action:'read'`)),
      })}`,
    )
  }
  await win.webContents.executeJavaScript(
    `document.querySelector('[aria-label="网页后退"]').click()`,
    true,
  )
  const returned = (await win.webContents.executeJavaScript(`(async () => {
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const state = await ${browserRequest(`action:'read'`)}
      if (state.url === ${JSON.stringify(BROWSER_TEST_ORIGIN)} && !state.loading) return true
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    return false
  })()`)) as boolean
  if (!returned || !guest.webContents.getURL().endsWith('/')) {
    throw new Error('浏览器后退失败')
  }
  await verifyBrowserOverlayAndClose(win, guest)
}

async function verifyBrowserTabLifecycle(
  win: BrowserWindow,
  capture: (name: string) => Promise<void>,
): Promise<void> {
  const browserTabId = await openBrowserWorkTab(win)
  const browserRequest = (fields: string) =>
    `window.dshDesktop.browser.request({tabId:${JSON.stringify(browserTabId)},${fields}})`
  const partition = session.fromPartition(BROWSER_PARTITION_NAME)
  await partition.protocol.handle('https', request => {
    const title = request.url.endsWith('/second') ? '第二页' : '浏览器验收'
    return new Response(
      `<!doctype html><html lang="zh-CN"><title>${title}</title><body style="font:16px system-ui;padding:24px;background:#f6f7f9"><h1>项目预览</h1><p>内置浏览器正在独立的沙箱中运行。</p><a href="${BROWSER_TEST_ORIGIN}second">下一页</a></body></html>`,
      { headers: { 'content-type': 'text/html; charset=utf-8' } },
    )
  })
  try {
    await win.webContents.executeJavaScript(
      browserRequest(`action:'navigate', url:${JSON.stringify(BROWSER_TEST_ORIGIN)}`),
    )
    const { guest, isolated } = await waitForIsolatedGuestView(win, browserRequest)
    await exerciseBrowserHistoryOverlayAndClose(win, guest, browserRequest, capture)
    console.log('desktop-shell-verify-local: browser-review', {
      isolated,
      history: true,
      overlay: true,
      menuExit: true,
      hiddenPreserved: true,
      closed: true,
    })
  } finally {
    partition.protocol.unhandle('https')
    // 关闭网页仅销毁 guest 进程；必须连同顶部工作标签一并关闭，避免改变后续标签数量基线。
    const sessionTabKey = `browser:${browserTabId}`
    await win.webContents.executeJavaScript(`(() => {
      const tab = document.querySelector('[data-session-tab=' + JSON.stringify(${JSON.stringify(sessionTabKey)}) + ']')
      tab?.closest('.session-tab-shell')?.querySelector('.session-tab-close')?.click()
    })()`)
    await pollRenderer<boolean>(win, {
      probe: `document.querySelector('[data-session-tab=' + JSON.stringify(${JSON.stringify(sessionTabKey)}) + ']') === null`,
      condition: 'state === true',
      timeoutMs: 2_000,
    })
  }
}

async function verifyGitReviewAndSections(
  win: BrowserWindow,
  capture: (name: string) => Promise<void>,
  openRight: (id: string) => Promise<void>,
): Promise<void> {
  await openRight('git-history')
  const gitReady = (await win.webContents.executeJavaScript(`(async () => {
    const select = document.querySelector('[aria-label="Git 比较范围"]')
    if (!(select instanceof HTMLSelectElement) || select.options.length !== 3) return false
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
    const applyRange = value => {
      setter?.call(select, value)
      select.dispatchEvent(new Event('change', { bubbles: true }))
    }
    const waitMatch = async predicate => {
      for (let attempt = 0; attempt < 80; attempt += 1) {
        if (predicate()) return true
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      return false
    }
    applyRange('turn')
    if (!(await waitMatch(() => document.querySelector('.git-review-files')?.textContent.includes('尚无完整文件快照')))) {
      return false
    }
    applyRange('branch')
    if (!(await waitMatch(() => document.querySelector('.git-review-caption')?.textContent.includes('分支对比')))) {
      return false
    }
    const ready =
      !document.querySelector('.git-review-files [role="alert"]') &&
      Boolean(document.querySelector('[aria-label="比较基准分支"] option'))
    applyRange('working')
    return ready
  })()`)) as boolean
  if (!gitReady) {
    throw new Error('Git 比较范围、旧轮次缺失说明或分支 Remote 契约验收失败')
  }
  await settleWindow(win)
  await verifySourceControlSections(win, capture, 'right')
  await verifyWorkspacePickers(win, capture)
  console.log('desktop-shell-verify-local: git-review', {
    ranges: true,
    branch: true,
    missingSnapshot: true,
    fullHistory: true,
  })
}

/**
 * 依次验收长轨迹虚拟表与检查器、独立沙箱内置浏览器标签及 Git 审查范围与分区交互。
 * 参数采用具名元组保留既有 6 参数调用契约；结束时自动复位窗口尺寸与深色外观。
 */
export async function verifyWorkspaceReview(
  ...args: [
    win: BrowserWindow,
    sessionId: string,
    emit: (frame: DesktopSessionFrame) => void,
    appearance: (scheme: 'light' | 'dark') => void,
    capture: (name: string) => Promise<void>,
    openRight: (id: string) => Promise<void>,
  ]
): Promise<void> {
  const [win, sessionId, emit, appearance, capture, openRight] = args
  const events = buildTrajectoryFixtureEvents()
  await openTrajectoryWorkTab(win, sessionId)
  emit({ type: 'session/snapshot', sessionId, events, lastSeq: events.length - 1, hasMore: false })
  /* oxlint-disable no-await-in-loop -- 同一窗口按尺寸与明暗主题串行校验轨迹表。 */
  for (const sample of TRAJECTORY_SAMPLES) {
    await verifyTrajectorySample(win, sample, appearance, capture)
  }
  /* oxlint-enable no-await-in-loop */
  await verifyTrajectoryHighContrast(win, capture)
  await closeTrajectoryWorkTab(win, sessionId)
  emit({ type: 'session/snapshot', sessionId, events: [], lastSeq: 0, hasMore: false })
  win.setSize(1440, 900)
  await waitForViewportSettled(win)
  await verifyBrowserTabLifecycle(win, capture)
  await verifyGitReviewAndSections(win, capture, openRight)
  win.setSize(1280, 800)
  appearance('dark')
  await waitForViewportSettled(win, { scheme: 'dark' })
}
