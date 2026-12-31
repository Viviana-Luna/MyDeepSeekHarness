/**
 * 主进程工作台四项调整补充验收器：覆盖空目录项目索引提示、本地 HTML/CSS/JS 与 PDF 浏览器预览、
 * 新建空白起草会话不占标签栏，以及重设计设置弹窗（通用设置、已归档会话与插件页 ChatGPT 订阅卡片）
 * 在多尺寸、明暗主题与无障碍降级下的视觉排版。仅写入隔离验收目录，结束时复位窗口尺寸与主题。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { WebContentsView, type BrowserWindow } from 'electron'
import { clickTrustedElement, emulateVerificationMedia } from './desktop-verifier.ts'
import { pollCondition, pollRenderer } from './verification-wait.ts'

/** 工作台调整项补充验收所需的窗口、外观切换与截图回调集合。 */
export interface WorkbenchAdjustmentsContext {
  win: BrowserWindow
  appearance: (scheme: 'light' | 'dark') => void
  capture: (name: string) => Promise<string>
}

interface SettingsViewportSpec {
  readonly width: number
  readonly height: number
  readonly scheme: 'light' | 'dark'
  readonly accessibleShot: boolean
}

interface AdjustmentsDriver {
  js<Result = unknown>(source: string): Promise<Result>
  wait(expression: string, description: string): Promise<void>
  click(selector: string): Promise<void>
}

const MINIMAL_PDF_DOCUMENT = [
  '%PDF-1.4',
  '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj',
  '2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj',
  '3 0 obj<</Type/Page/MediaBox[0 0 420 260]/Parent 2 0 R/Resources<<>>>>endobj',
  'xref',
  '0 4',
  '0000000000 65535 f ',
  '0000000009 00000 n ',
  '0000000052 00000 n ',
  '0000000101 00000 n ',
  'trailer<</Size 4/Root 1 0 R>>',
  'startxref',
  '176',
  '%%EOF',
  '',
].join('\n')

const SETTINGS_VIEWPORT_SPECS: readonly SettingsViewportSpec[] = [
  { width: 1280, height: 800, scheme: 'dark', accessibleShot: true },
  { width: 1280, height: 800, scheme: 'light', accessibleShot: false },
  { width: 1440, height: 900, scheme: 'dark', accessibleShot: false },
]

function createAdjustmentsDriver(win: BrowserWindow): AdjustmentsDriver {
  const js = <Result = unknown>(source: string) =>
    win.webContents.executeJavaScript(source) as Promise<Result>
  const wait = async (expression: string, description: string): Promise<void> => {
    const polled = await pollRenderer<boolean>(win, {
      probe: `Boolean(${expression})`,
      condition: 'state === true',
      timeoutMs: 8_000,
      intervalMs: 50,
    })
    if (!polled.ok) {
      const snippet = await js<string>('document.body.innerText.slice(-900)')
      throw new Error(`调整项验收等待超时（${description}）：${snippet}`)
    }
  }
  const click = (selector: string) => clickTrustedElement(win, selector)
  return { js, wait, click }
}

function listGuestViews(win: BrowserWindow): WebContentsView[] {
  return win.contentView.children.filter(
    (child): child is WebContentsView =>
      child instanceof WebContentsView && child.webContents !== win.webContents,
  )
}

async function waitHostPredicate(
  check: () => Promise<boolean>,
  description: string,
): Promise<void> {
  const matched = await pollCondition(check, { timeoutMs: 6_000, intervalMs: 50 })
  if (!matched) {
    throw new Error(`主进程轮询超时（${description}）`)
  }
}

function writeLocalPreviewFixture(projectDirectory: string): void {
  const demoDir = join(projectDirectory, 'preview-demo')
  mkdirSync(demoDir, { recursive: true, mode: 0o700 })
  writeFileSync(
    join(demoDir, 'style.css'),
    [
      'body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, sans-serif; background: rgb(18, 42, 74); color: rgb(245, 248, 255); }',
      '.card { margin: 28px; padding: 20px 24px; border-radius: 14px; background: rgba(255, 255, 255, 0.08); border: 1px solid rgba(255, 255, 255, 0.22); }',
      '.badge { display: inline-block; padding: 4px 10px; border-radius: 999px; background: rgba(96, 165, 250, 0.22); color: #93c5fd; font-size: 12px; }',
      'a { color: #7dd3fc; text-decoration: none; font-weight: 600; }',
    ].join('\n'),
    { mode: 0o600 },
  )
  writeFileSync(
    join(demoDir, 'app.js'),
    "document.getElementById('js-output').textContent = 'JS_EXECUTED_OK';\n",
    { mode: 0o600 },
  )
  writeFileSync(
    join(demoDir, 'about.html'),
    '<!doctype html><html><head><meta charset="utf-8"><title>关于本地预览</title><link rel="stylesheet" href="./style.css"></head><body><main class="card"><span class="badge">子页面导航</span><h1>ABOUT_PAGE_OK</h1></main></body></html>\n',
    { mode: 0o600 },
  )
  writeFileSync(
    join(demoDir, 'index.html'),
    [
      '<!doctype html><html><head><meta charset="utf-8"><title>本地预览示例</title><link rel="stylesheet" href="./style.css"></head>',
      '<body><main class="card"><span class="badge">MyDSH 内置预览</span><h1>本地 HTML / CSS / JS 渲染</h1>',
      '<p id="js-output">pending</p>',
      '<p><a id="sub-link" href="./about.html">打开关于页面</a></p>',
      '</main><script src="./app.js"></script></body></html>',
      '',
    ].join('\n'),
    { mode: 0o600 },
  )
  writeFileSync(join(demoDir, 'sample.pdf'), MINIMAL_PDF_DOCUMENT, { mode: 0o600 })
}

async function captureGuestViewPng(
  win: BrowserWindow,
  guest: WebContentsView,
): Promise<Buffer | null> {
  /* oxlint-disable no-await-in-loop -- 隐藏 guest 视图可能短暂抛出 UnknownVizError，需有界串行重试。 */
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      const image = await guest.webContents.capturePage(undefined, {
        stayHidden: !win.isVisible(),
        stayAwake: true,
      })
      return image.toPNG()
    } catch (error) {
      const isTransientViz = error instanceof Error && error.message === 'UnknownVizError'
      if (!isTransientViz || attempt === 4) return null
      await new Promise(resolve => {
        setTimeout(resolve, 180)
      })
    }
  }
  /* oxlint-enable no-await-in-loop */
  return null
}

async function switchWorkspaceProject(
  driver: AdjustmentsDriver,
  projectName: string,
  targetId: string,
): Promise<void> {
  await driver.click('.project-selector')
  await driver.wait(
    `[...document.querySelectorAll('[role="menu"][aria-label="切换项目"] [role="menuitemradio"]')].some(item => item.querySelector('strong')?.textContent?.trim() === ${JSON.stringify(projectName)})`,
    `项目菜单出现 ${projectName}`,
  )
  await driver.js(`(() => {
    const item = [...document.querySelectorAll('[role="menu"][aria-label="切换项目"] [role="menuitemradio"]')]
      .find(node => node.querySelector('strong')?.textContent?.trim() === ${JSON.stringify(projectName)})
    if (item) item.id = ${JSON.stringify(targetId)}
  })()`)
  await driver.click(`#${targetId}`)
  await driver.wait(
    `document.querySelector('.project-selector__title')?.textContent?.trim() === ${JSON.stringify(projectName)} && !document.querySelector('.project-focus-menu[data-menu-motion="closing"]')`,
    `切换到项目 ${projectName}`,
  )
}

async function verifyEmptyDirectoryIndex(
  driver: AdjustmentsDriver,
  verifyHome: string,
  mainProjectName: string,
  capture: (name: string) => Promise<string>,
): Promise<void> {
  const emptyDirectory = join(verifyHome, 'empty-project')
  mkdirSync(emptyDirectory, { recursive: true, mode: 0o700 })
  await driver.js(
    `window.dshDesktop.host.call('createWorkspace', { path: ${JSON.stringify(emptyDirectory)} })`,
  )
  await switchWorkspaceProject(driver, 'empty-project', 'verify-pick-empty-project')
  await driver.click('[data-view="files"]')
  await driver.wait(
    `document.querySelector('.navigation-empty')?.textContent?.includes('当前项目目录为空。') === true`,
    '空目录提示文案',
  )
  const hasPermissionError = await driver.js<boolean>(
    `document.body.innerText.includes('无法建立项目文件索引')`,
  )
  if (hasPermissionError) {
    throw new Error('空目录错误地显示了无法建立项目文件索引')
  }
  await capture('verify-adjustments-empty-files.png')
  await switchWorkspaceProject(driver, mainProjectName, 'verify-pick-main-project')
}

async function revealPreviewFile(
  driver: AdjustmentsDriver,
  refreshTree: boolean,
  targetPath: string,
): Promise<void> {
  await driver.click('[data-view="files"]')
  if (refreshTree) {
    await driver.wait(
      `document.querySelector('button[aria-label="刷新项目文件"]:not([disabled])') !== null`,
      '刷新项目文件按钮可用',
    )
    await driver.click('button[aria-label="刷新项目文件"]')
    await driver.wait(
      `document.querySelector('button.tree-row[title="preview-demo"]') !== null && document.querySelector('button[aria-label="刷新项目文件"]:not([disabled])') !== null`,
      '刷新后出现 preview-demo 目录',
    )
  } else {
    await driver.wait(
      `document.querySelector('button.tree-row[title="preview-demo"]') !== null`,
      'preview-demo 目录',
    )
  }
  const expanded = await driver.js<boolean>(
    `document.querySelector('button.tree-row[title="preview-demo"]')?.getAttribute('aria-expanded') === 'true'`,
  )
  if (!expanded) {
    await driver.click('button.tree-row[title="preview-demo"]')
  }
  await driver.wait(
    `document.querySelector('button.tree-row[title=' + JSON.stringify(${JSON.stringify(targetPath)}) + ']') !== null`,
    `文件行 ${targetPath}`,
  )
}

async function verifyLocalHtmlAndPdfPreview(
  win: BrowserWindow,
  driver: AdjustmentsDriver,
  verifyProject: string,
  capture: (name: string) => Promise<string>,
): Promise<void> {
  writeLocalPreviewFixture(verifyProject)
  await revealPreviewFile(driver, true, 'preview-demo/index.html')
  await driver.click('button.tree-row[title="preview-demo/index.html"]')
  await driver.wait(
    `document.querySelector('[data-file-path="preview-demo/index.html"] .file-preview-browser-button') !== null`,
    'FileViewer 浏览器打开按钮',
  )
  await driver.click('[data-file-path="preview-demo/index.html"] .file-preview-browser-button')
  await driver.wait(
    `document.querySelector('.work-tab-panel:not([hidden]) .browser-preview-badge')?.textContent?.includes('本地预览') === true && document.querySelector('.work-tab-panel:not([hidden]) [aria-label="网页地址"]')?.value === 'preview-demo/index.html'`,
    'HTML 本地预览标签与地址栏',
  )
  let htmlGuest: WebContentsView | undefined
  await waitHostPredicate(async () => {
    const visible = listGuestViews(win).filter(view => view.getVisible())
    if (visible.length !== 1) return false
    const candidate = visible[0]!
    if (!candidate.webContents.getURL().startsWith('mydsh-preview://')) return false
    const ready = (await candidate.webContents
      .executeJavaScript(
        `getComputedStyle(document.body).backgroundColor === 'rgb(18, 42, 74)' && document.getElementById('js-output')?.textContent === 'JS_EXECUTED_OK'`,
      )
      .catch(() => false)) as boolean
    if (!ready) return false
    htmlGuest = candidate
    return true
  }, '等待内置浏览器渲染本地 HTML 与样式脚本')
  await driver.js('new Promise(resolve => setTimeout(resolve, 150))')
  const hostCapturePath = await capture('verify-adjustments-html-preview-dark.png')
  if (htmlGuest !== undefined) {
    const guestPng = await captureGuestViewPng(win, htmlGuest)
    if (guestPng !== null) {
      writeFileSync(join(dirname(hostCapturePath), 'verify-adjustments-html-guest.png'), guestPng)
    }
    await htmlGuest.webContents.executeJavaScript(`document.getElementById('sub-link')?.click()`)
  }
  await driver.wait(
    `document.querySelector('.work-tab-panel:not([hidden]) [aria-label="网页地址"]')?.value === 'preview-demo/about.html'`,
    '子页面跳转地址栏更新为 preview-demo/about.html',
  )
  await waitHostPredicate(async () => {
    if (htmlGuest === undefined) return false
    return (await htmlGuest.webContents
      .executeJavaScript(`document.body?.textContent?.includes('ABOUT_PAGE_OK') === true`)
      .catch(() => false)) as boolean
  }, '子页面正文 ABOUT_PAGE_OK')
  await revealPreviewFile(driver, false, 'preview-demo/sample.pdf')
  await driver.click('button.tree-row[title="preview-demo/sample.pdf"]')
  await driver.wait(
    `document.querySelectorAll('[data-work-tab="browser"]').length === 2 && document.querySelector('.work-tab-panel:not([hidden]) [aria-label="网页地址"]')?.value === 'preview-demo/sample.pdf'`,
    'PDF 单击直开浏览器标签',
  )
  await waitHostPredicate(
    async () =>
      listGuestViews(win).some(
        view => view.getVisible() && view.webContents.getURL().endsWith('/preview-demo/sample.pdf'),
      ),
    '等待 PDF 预览 URL 生效',
  )
  await driver.click('.session-tab-shell:has([data-work-tab="browser"]) .session-tab-close')
  await driver.wait(
    `document.querySelectorAll('[data-work-tab="browser"]').length === 1`,
    '关闭首个浏览器标签',
  )
  await driver.click('.session-tab-shell:has([data-work-tab="browser"]) .session-tab-close')
  await driver.wait(
    `document.querySelectorAll('[data-work-tab="browser"]').length === 0`,
    '关闭全部浏览器标签',
  )
  await waitHostPredicate(
    async () => listGuestViews(win).length === 0,
    '关闭浏览标签后清理 WebContentsView',
  )
}

async function verifyNewSessionDraftShortcut(
  win: BrowserWindow,
  driver: AdjustmentsDriver,
  capture: (name: string) => Promise<string>,
): Promise<void> {
  const hadSessionTab = await driver.js<boolean>(
    `document.querySelector('.session-tab-shell:has([data-work-tab="session"])') !== null`,
  )
  if (hadSessionTab) {
    const tabsVisible = await driver.js<boolean>(
      `document.querySelector('.app-shell')?.dataset.sessionTabsVisible === 'true'`,
    )
    if (tabsVisible) {
      await driver.click('.session-tab-shell:has([data-work-tab="session"]) .session-tab-close')
    } else {
      win.webContents.send('mydsh:workspace:tab-action', { action: 'close' })
    }
    await driver.wait(
      `document.querySelector('.session-tab-shell:has([data-work-tab="session"])') === null`,
      '前置清理已有会话标签以验证新建标签',
    )
  }
  await driver.js(
    `Promise.allSettled((document.querySelector('.app-shell')?.getAnimations({ subtree: true }) ?? []).filter(a => a.effect?.getComputedTiming().iterations !== Infinity).map(a => a.finished))`,
  )
  const beforeTabs = await driver.js<number>(`document.querySelectorAll('.session-tab').length`)
  await driver.wait(
    `document.querySelector('[data-window-menu-trigger="true"]') === null && document.querySelector('[data-tab-overview-trigger="true"]') === null && document.querySelector('.main-island #composer') === null`,
    '双端不再渲染左上角工作台菜单与已移除的平铺选择标签入口，且发送新聊天指令前仍处于文件预览视图',
  )
  win.webContents.send('mydsh:workspace:tab-action', { action: 'new-session' })
  // 空白新会话进入起草欢迎态且不占用顶部标签栏，标签总数应保持不变。
  await driver.wait(
    `document.querySelectorAll('.session-tab').length === ${String(beforeTabs)} && document.querySelector('.main-island #composer') !== null`,
    '通过应用菜单/快捷键指令进入空白新会话起草态且不新增空白标签',
  )
  await capture('verify-adjustments-new-tab-menu.png')
}

async function waitSettingsAnimationsAndWorm(driver: AdjustmentsDriver): Promise<void> {
  await driver.js(
    `Promise.allSettled((document.querySelector('.settings-dialog')?.getAnimations({ subtree: true }) ?? []).filter(a => a.effect?.getComputedTiming().iterations !== Infinity).map(a => a.finished))`,
  )
  await driver.wait(
    `(() => { const worm = document.querySelector('.settings-dialog .settings-nav__worm'); const h = worm?.getBoundingClientRect().height ?? 0; return worm instanceof HTMLElement && !worm.hidden && h >= 12 && h <= 22 })()`,
    '设置侧栏蓝色选中指示条停稳',
  )
}

async function verifyGeneralAndArchivedSettingsPages(
  driver: AdjustmentsDriver,
  spec: SettingsViewportSpec,
  capture: (name: string) => Promise<string>,
): Promise<void> {
  const onGeneral = await driver.js<boolean>(
    `document.querySelector('#settings-general-title')?.checkVisibility() === true`,
  )
  if (!onGeneral) {
    await driver.click('.settings-nav__items [data-menu-id*="general"]')
    await driver.wait(
      `document.querySelector('#settings-general-title')?.checkVisibility() === true`,
      '切换通用设置',
    )
  }
  await waitSettingsAnimationsAndWorm(driver)
  const audit = await driver.js<{
    hasWorm: boolean
    hasHeading: boolean
    hasRawPermission: boolean
    noChatgptInSettings: boolean
    noOverflow: boolean
  }>(`(() => {
    const dialog = document.querySelector('.settings-dialog[role="dialog"]')
    const content = dialog?.querySelector('.settings-content')
    const worm = dialog?.querySelector('.settings-nav__worm')
    const heading = dialog?.querySelector('#settings-general-title')
    const wormRect = worm?.getBoundingClientRect()
    return {
      hasWorm: worm instanceof HTMLElement && !worm.hidden && (wormRect?.height ?? 0) > 10,
      hasHeading: heading instanceof HTMLElement && heading.checkVisibility() && heading.textContent.trim() === '通用设置',
      hasRawPermission: (content?.textContent ?? '').includes('Workspace Write'),
      noChatgptInSettings: dialog?.querySelector('.settings-nav__items [data-menu-id*="chatgpt"]') === null,
      noOverflow: Boolean(dialog && content && dialog.scrollWidth <= dialog.clientWidth + 1 && content.scrollWidth <= content.clientWidth + 1),
    }
  })()`)
  if (
    !audit.hasWorm ||
    !audit.hasHeading ||
    audit.hasRawPermission ||
    !audit.noChatgptInSettings ||
    !audit.noOverflow
  ) {
    throw new Error(`通用设置首次展开视觉断言失败：${JSON.stringify(audit)}`)
  }
  await capture(`verify-adjustments-settings-general-${String(spec.width)}-${spec.scheme}.png`)
  await driver.click('.settings-nav__items [data-menu-id*="archived-sessions"]')
  await driver.wait(
    `document.querySelectorAll('.settings-archive-list > li').length >= 2`,
    '已归档会话列表',
  )
  const checkedAlready = await driver.js<boolean>(
    `document.querySelector('.settings-archive-list input[type="checkbox"]')?.checked === true`,
  )
  if (!checkedAlready) {
    await driver.click('.settings-archive-list input[type="checkbox"]')
  }
  await driver.wait(
    `document.querySelector('.settings-archive-selection')?.textContent?.includes('已选 1 项') === true`,
    '已归档勾选计数',
  )
  const archiveOverflow = await driver.js<boolean>(
    `(() => { const c = document.querySelector('.settings-content'); return Boolean(c && c.scrollWidth > c.clientWidth + 1) })()`,
  )
  if (archiveOverflow) {
    throw new Error(`已归档会话页存在水平溢出（${String(spec.width)} ${spec.scheme}）`)
  }
  await capture(`verify-adjustments-settings-archived-${String(spec.width)}-${spec.scheme}.png`)
}

async function verifySettingsViewportSample(
  context: WorkbenchAdjustmentsContext,
  driver: AdjustmentsDriver,
  spec: SettingsViewportSpec,
): Promise<void> {
  const { win, appearance, capture } = context
  win.setSize(spec.width, spec.height)
  appearance(spec.scheme)
  await driver.js('new Promise(resolve => setTimeout(resolve, 240))')
  await driver.click('#open-settings')
  await driver.wait(
    `document.querySelector('.settings-dialog[role="dialog"]')?.checkVisibility() === true && document.querySelector('.settings-nav__items [data-menu-id*="general"]') !== null`,
    `打开设置 ${String(spec.width)} ${spec.scheme}`,
  )
  await verifyGeneralAndArchivedSettingsPages(driver, spec, capture)
  if (spec.accessibleShot) {
    await emulateVerificationMedia(win, [
      { name: 'forced-colors', value: 'active' },
      { name: 'prefers-reduced-motion', value: 'reduce' },
      { name: 'prefers-reduced-transparency', value: 'reduce' },
    ])
    await driver.js('new Promise(resolve => setTimeout(resolve, 120))')
    await capture('verify-adjustments-settings-accessible.png')
    await emulateVerificationMedia(win)
  }
  await driver.click('.settings-dialog button[aria-label="关闭设置"]')
  await driver.wait(
    `document.querySelector('.settings-dialog[role="dialog"]')?.checkVisibility() !== true`,
    '关闭设置弹窗',
  )
  await driver.click('[data-view="plugins"]')
  await driver.wait(
    `document.querySelector('.plugin-manager--standalone [aria-label="配置 ChatGPT 订阅"]')?.checkVisibility() === true`,
    '插件管理页内置 ChatGPT 卡片',
  )
  await driver.click('.plugin-manager--standalone [aria-label="配置 ChatGPT 订阅"]')
  await driver.wait(
    `document.querySelector('.chatgpt-hero-card')?.checkVisibility() === true && !document.querySelector('.chatgpt-hero-card')?.textContent?.includes('读取中')`,
    'ChatGPT 订阅详情页',
  )
  const chatgptAudit = await driver.js<{ overflow: boolean; wrappedPill: boolean }>(
    `(() => {
      const page = document.querySelector('.plugin-manager--standalone')
      const container = document.querySelector('[data-chatgpt-settings]')
      const pills = [...document.querySelectorAll('.chatgpt-link-pill')]
      return {
        overflow: Boolean((page && page.scrollWidth > page.clientWidth + 1) || (container && container.scrollWidth > container.clientWidth + 1)),
        wrappedPill: pills.some(pill => pill.getBoundingClientRect().height > 38 || pill.scrollHeight > pill.clientHeight + 1),
      }
    })()`,
  )
  if (chatgptAudit.overflow || chatgptAudit.wrappedPill) {
    throw new Error(
      `ChatGPT 订阅页排版异常（${String(spec.width)} ${spec.scheme}）：${JSON.stringify(chatgptAudit)}`,
    )
  }
  await capture(`verify-adjustments-settings-chatgpt-${String(spec.width)}-${spec.scheme}.png`)
  await driver.click('.plugin-manager__back')
  await driver.click('[data-view="conversation"]')
  await driver.wait(
    `document.querySelector('[data-view="conversation"]')?.getAttribute('aria-current') === 'page'`,
    '返回对话视图',
  )
}

async function verifyArchivedEmptyAndSeededSettings(
  context: WorkbenchAdjustmentsContext,
  driver: AdjustmentsDriver,
  verifyProject: string,
): Promise<void> {
  await driver.click('#open-settings')
  await driver.wait(
    `document.querySelector('.settings-dialog[role="dialog"]')?.checkVisibility() === true && document.querySelector('.settings-nav__items [data-menu-id*="archived-sessions"]') !== null`,
    '设置导航',
  )
  await driver.js('new Promise(resolve => setTimeout(resolve, 100))')
  await waitSettingsAnimationsAndWorm(driver)
  await driver.click('.settings-nav__items [data-menu-id*="archived-sessions"]')
  await driver.wait(
    `document.querySelector('.settings-page')?.textContent?.includes('暂无已归档会话') === true`,
    '归档空态',
  )
  await context.capture('verify-adjustments-settings-archived-empty.png')
  await driver.click('.settings-dialog button[aria-label="关闭设置"]')
  await driver.wait(
    `document.querySelector('.settings-dialog[role="dialog"]')?.checkVisibility() !== true`,
    '关闭归档空态设置',
  )
  const seeded = await driver.js<boolean>(`(async () => {
    const { workspace } = await window.dshDesktop.host.call('createWorkspace', { path: ${JSON.stringify(verifyProject)} })
    for (const title of ['设置弹窗视觉与对齐重构', 'ChatGPT 订阅卡片与模型目录']) {
      const created = await window.dshDesktop.host.call('createSessionForWorkspace', { workspaceId: workspace.workspaceId })
      await window.dshDesktop.host.call('renameSession', { sessionId: created.sessionId, title })
      await window.dshDesktop.host.call('archiveSession', { sessionId: created.sessionId })
    }
    return true
  })()`)
  if (!seeded) {
    throw new Error('未能播种已归档会话夹具')
  }
  /* oxlint-disable no-await-in-loop -- 同一窗口按尺寸与主题顺序验收设置弹窗和 ChatGPT 订阅页。 */
  for (const spec of SETTINGS_VIEWPORT_SPECS) {
    await verifySettingsViewportSample(context, driver, spec)
  }
  /* oxlint-enable no-await-in-loop */
}

/**
 * 顺序验收空目录索引提示、本地 HTML/PDF 预览、空白新会话起草态及设置重设计多主题多尺寸视觉效果。
 */
export async function verifyWorkbenchAdjustments(
  context: WorkbenchAdjustmentsContext,
): Promise<void> {
  const verifyHome = process.env.MYDSH_VERIFY_HOME
  const verifyProject = process.env.MYDSH_VERIFY_PROJECT
  if (!verifyHome || !verifyProject) {
    throw new Error('缺少隔离验收环境变量 MYDSH_VERIFY_HOME 或 MYDSH_VERIFY_PROJECT')
  }
  const driver = createAdjustmentsDriver(context.win)
  context.win.setSize(1280, 800)
  context.appearance('dark')
  await driver.js('new Promise(resolve => setTimeout(resolve, 180))')
  await verifyEmptyDirectoryIndex(driver, verifyHome, basename(verifyProject), context.capture)
  await verifyLocalHtmlAndPdfPreview(context.win, driver, verifyProject, context.capture)
  await verifyNewSessionDraftShortcut(context.win, driver, context.capture)
  await verifyArchivedEmptyAndSeededSettings(context, driver, verifyProject)
  context.win.setSize(1280, 800)
  context.appearance('dark')
  console.log('mydsh-adjustments-verify: complete', {
    emptyDirectoryIndex: true,
    htmlAndPdfPreview: true,
    newTabClickOnly: true,
    settingsVisuals: true,
  })
}
