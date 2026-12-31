/**
 * 主进程数据库模型权限配置验收器：核实对话输入区不存在遗留的数据库授权按钮，
 * 并在数据库工作区中验证「Agent 权限配置」弹窗的表单交互、多尺寸明暗主题排版、
 * 无障碍降级、持久化生效及初始权限恢复。不持有需额外释放的系统资源。
 */
import type { BrowserWindow } from 'electron'
import { clickTrustedElement, emulateVerificationMedia } from './desktop-verifier.ts'
import { pollRenderer, waitForMediaFeature, waitForViewportSettled } from './verification-wait.ts'

interface DatabaseAccessOptions {
  readonly win: BrowserWindow
  appearance(scheme: 'light' | 'dark'): void
  capture(name: string): Promise<string>
}

interface DatabaseConnectionRecord {
  readonly id: string
  readonly revision: number
  readonly agentAccess: {
    readonly enabled: boolean
    readonly mode: 'readonly' | 'readwrite' | 'full'
    readonly tableRules: ReadonlyArray<{ readonly schema: string; readonly table: string }>
  }
  credentialConfigured?: boolean
}

interface DatabaseAccessDriver {
  js<T = unknown>(source: string): Promise<T>
  wait(expression: string): Promise<void>
  click(selector: string): Promise<void>
  fill(selector: string, value: string): Promise<void>
}

const MODAL_VIEWPORTS = [
  [1280, 'dark'],
  [1280, 'light'],
  [1800, 'dark'],
  [1800, 'light'],
] as const

function createAccessDriver(win: BrowserWindow): DatabaseAccessDriver {
  const js = <T = unknown>(source: string) =>
    win.webContents.executeJavaScript(source) as Promise<T>
  const wait = async (expression: string): Promise<void> => {
    const result = await pollRenderer<boolean>(win, {
      probe: `Boolean(${expression})`,
      condition: 'state === true',
      timeoutMs: 11_000,
      intervalMs: 50,
    })
    if (!result.ok) {
      const snippet = await js<string>('document.body.innerText.slice(-1200)')
      throw new Error(`数据库模型权限界面等待失败：${expression}；${snippet}`)
    }
  }
  const click = (selector: string) => clickTrustedElement(win, selector)
  const fill = async (selector: string, value: string): Promise<void> => {
    await js(`(() => {
      const input = document.querySelector(${JSON.stringify(selector)})
      if (!(input instanceof HTMLInputElement)) return
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(input, ${JSON.stringify(value)})
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new Event('change', { bubbles: true }))
    })()`)
  }
  return { js, wait, click, fill }
}

async function prepareDatabaseModeAndReadInitialAccess(
  driver: DatabaseAccessDriver,
): Promise<unknown> {
  await driver.click('[data-view="conversation"]')
  await driver.wait(`document.querySelector('[aria-label="消息输入"]')`)
  const legacyButtonPresent = await driver.js<boolean>(
    `Boolean(document.querySelector('[aria-label="授权数据库连接"]'))`,
  )
  if (legacyButtonPresent) {
    throw new Error('聊天输入区仍残留旧的数据库授权按钮')
  }
  await driver.click('[data-view="database"]')
  await driver.wait(`document.querySelector('[aria-label="刷新数据库连接"]:not([disabled])')`)
  await driver.click('[aria-label="刷新数据库连接"]')
  await driver.js('new Promise(resolve => setTimeout(resolve, 150))')
  await driver.wait(`document.querySelector('[aria-label="连接 真实 MySQL 验收 操作"]')`)
  const legacyHeaderPills = await driver.js<boolean>(
    `Boolean(document.querySelector('.database-readonly, .database-agent-pill'))`,
  )
  if (legacyHeaderPills) {
    throw new Error('数据库主区头部仍残留只读或模型开放胶囊按钮')
  }
  const status = await driver.js<{ connections: Array<{ agentAccess: unknown }> }>(
    `window.dshDesktop.remote.call('mydshDatabase/status', {})`,
  )
  return status.connections[0]?.agentAccess
}

async function openAndConfigureTableRule(driver: DatabaseAccessDriver): Promise<void> {
  await driver.click('[aria-label="连接 真实 MySQL 验收 操作"]')
  await driver.wait(
    `[...document.querySelectorAll('[role="menuitem"]')].some(node => node.textContent.includes('Agent 权限配置') && node.checkVisibility())`,
  )
  await driver.js(
    `[...document.querySelectorAll('[role="menuitem"]')].find(node => node.textContent.includes('Agent 权限配置') && node.checkVisibility())?.click()`,
  )
  await driver.wait(`document.querySelector('[aria-label="向模型开放此连接"]')?.checkVisibility()`)
  const enabledAlready = await driver.js<boolean>(
    `document.querySelector('[aria-label="向模型开放此连接"]')?.getAttribute('aria-checked') === 'true'`,
  )
  if (!enabledAlready) {
    await driver.click('[aria-label="向模型开放此连接"]')
  }
  await driver.wait(`document.querySelector('[data-mode="readwrite"]')`)
  await driver.wait(`document.querySelector('[aria-label="表级细粒度规则"]')`)
  await driver.click('[data-mode="readwrite"]')
  await driver.js(
    `[...document.querySelectorAll('button')].find(item => item.textContent.includes('添加表规则'))?.click()`,
  )
  await driver.wait(`document.querySelector('[aria-label="第 1 条规则数据库名"]')`)
  await driver.fill('[aria-label="第 1 条规则数据库名"]', 'mydsh_probe')
  await driver.fill('[aria-label="第 1 条规则表名"]', 'samples')
}

async function auditAccessModalLayouts(options: DatabaseAccessOptions): Promise<string[]> {
  const { win, appearance, capture } = options
  const images: string[] = []
  /* oxlint-disable no-await-in-loop -- 同一窗口按尺寸与主题顺序截图，避免相互覆盖。 */
  for (const [width, scheme] of MODAL_VIEWPORTS) {
    win.setSize(width, width === 1280 ? 800 : 1000)
    appearance(scheme)
    await waitForViewportSettled(win, { scheme })
    const fits = await pollRenderer<Record<string, unknown>>(win, {
      probe: `(() => {
        const panel = document.querySelector('.database-connection-modal-container, .ant-modal-container, .ant-modal-content')
        if (!panel) return { ok: false, missing: true }
        const bounds = panel.getBoundingClientRect()
        return {
          ok:
            bounds.left >= 0 &&
            bounds.right <= innerWidth &&
            bounds.bottom <= innerHeight &&
            panel.scrollWidth <= panel.clientWidth + 1,
          bounds: bounds.toJSON(),
          innerWidth,
          innerHeight,
          scrollWidth: panel.scrollWidth,
          clientWidth: panel.clientWidth,
        }
      })()`,
      condition: 'state.ok === true',
    })
    if (!fits.ok) {
      throw new Error(`数据库 Agent 权限弹窗超出窗口或发生横向溢出：${JSON.stringify(fits)}`)
    }
    images.push(await capture(`verify-database-access-${String(width)}-${scheme}.png`))
  }
  /* oxlint-enable no-await-in-loop */
  await emulateVerificationMedia(win, [
    { name: 'forced-colors', value: 'active' },
    { name: 'prefers-reduced-motion', value: 'reduce' },
    { name: 'prefers-reduced-transparency', value: 'reduce' },
  ])
  await waitForMediaFeature(win, '(forced-colors: active)')
  images.push(await capture('verify-database-access-accessible.png'))
  await emulateVerificationMedia(win)
  win.setSize(1280, 800)
  appearance('dark')
  await waitForViewportSettled(win, { scheme: 'dark' })
  return images
}

async function saveVerifyAndRestoreAccess(
  driver: DatabaseAccessDriver,
  initialAccess: unknown,
): Promise<void> {
  await driver.js(
    `[...document.querySelectorAll('.ant-modal button')].find(item => item.textContent.includes('保存连接'))?.click()`,
  )
  await driver.wait(`!document.querySelector('.ant-modal-wrap')?.checkVisibility()`)
  const afterSave = await driver.js<{ connections: DatabaseConnectionRecord[] }>(
    `window.dshDesktop.remote.call('mydshDatabase/status', {})`,
  )
  const saved = afterSave.connections[0]
  const persisted =
    saved !== undefined &&
    saved.agentAccess.enabled &&
    saved.agentAccess.mode === 'readwrite' &&
    saved.agentAccess.tableRules[0]?.schema === 'mydsh_probe' &&
    saved.agentAccess.tableRules[0]?.table === 'samples'
  if (!persisted) {
    throw new Error('数据库模式保存的表级权限策略未生效')
  }
  if (initialAccess !== undefined) {
    const restorePayload = { ...saved, agentAccess: initialAccess }
    delete restorePayload.credentialConfigured
    await driver.js(
      `window.dshDesktop.remote.call('mydshDatabase/save', { request: ${JSON.stringify(restorePayload)} })`,
    )
    const restored = await driver.js<{ connections: Array<{ agentAccess: unknown }> }>(
      `window.dshDesktop.remote.call('mydshDatabase/status', {})`,
    )
    if (JSON.stringify(restored.connections[0]?.agentAccess) !== JSON.stringify(initialAccess)) {
      throw new Error('数据库 Agent 权限验收后未恢复初始状态')
    }
    await driver.click('[aria-label="刷新数据库连接"]')
    await driver.js('new Promise(resolve => setTimeout(resolve, 150))')
  }
}

/**
 * 验收会话区不含旧版数据库授权入口，并在数据库工作区完成表级 Agent 权限弹窗布局、持久化与复原校验。
 * @returns 本次验收生成的截图文件路径列表。
 */
export async function verifyDatabaseAccess(options: DatabaseAccessOptions): Promise<string[]> {
  const driver = createAccessDriver(options.win)
  const initialAccess = await prepareDatabaseModeAndReadInitialAccess(driver)
  await openAndConfigureTableRule(driver)
  const images = await auditAccessModalLayouts(options)
  await saveVerifyAndRestoreAccess(driver, initialAccess)
  await driver.click('[data-database-connection]')
  await driver.wait(`document.querySelector('[data-database-table="samples"]')?.checkVisibility()`)
  await driver.js(
    `[...document.querySelectorAll('.database-view-tabs button')].find(item => item.textContent.includes('SQL 查询'))?.click()`,
  )
  await driver.wait(`document.querySelector('[aria-label="SQL 查询内容"]')`)
  console.log('mydsh-database-access-verify: complete')
  return images
}
