/**
 * 主进程数据库工作区全流程验收器：在隔离 Electron 窗口与临时 MySQL/SSH 夹具上，
 * 依次验证连接表单、明文/TLS 连接测试、对象树检索、表数据精度与分页、SQL 只读保护/取消/超时、
 * 错误 TLS 拒绝、SSH 通道转发、Agent 权限配置、首页/工作区多主题排版及删除与主密钥权限清理。
 * 所有测试连接均在退出前删除，不修改用户真实连接配置。
 */
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { app, type BrowserWindow } from 'electron'
import type { DatabaseProfile } from '../../../packages/connections/database/types.d.ts'
import { verifyDatabaseAccess } from './database-access-verifier.ts'
import { verifyDatabaseHome } from './database-home-verifier.ts'
import { clickTrustedElement, emulateVerificationMedia } from './desktop-verifier.ts'
import { pollRenderer, waitForMediaFeature, waitForViewportSettled } from './verification-wait.ts'

interface DatabaseFixtureConfig {
  readonly port: number
  readonly password: string
  readonly ca: string
  readonly sshPort: number
  readonly sshFingerprint: string
}

interface SshTunnelRecord {
  readonly id: string
  readonly revision: number
}

interface DatabaseDriver {
  readonly win: BrowserWindow
  js<T = unknown>(source: string): Promise<T>
  wait(expression: string, maxAttempts?: number): Promise<void>
  click(selector: string): Promise<void>
  clickButtonText(label: string): Promise<void>
  connectionAction(label: string): Promise<void>
  fill(selector: string, value: string): Promise<void>
  selectTable(name: string): Promise<void>
  runQuery(sql: string): Promise<void>
}

const WORKSPACE_VIEWPORTS = [
  [1280, 'dark'],
  [1280, 'light'],
  [1800, 'dark'],
  [1800, 'light'],
] as const

const SAMPLE_QUERY = 'SELECT id, amount, payload, NULL AS missing FROM samples'

function readDatabaseFixture(): DatabaseFixtureConfig {
  const fixturePath = process.env.MYDSH_DATABASE_FIXTURE
  if (!fixturePath) {
    throw new Error('缺少数据库验收夹具环境变量 MYDSH_DATABASE_FIXTURE')
  }
  return JSON.parse(readFileSync(fixturePath, 'utf8')) as DatabaseFixtureConfig
}

function createDatabaseDriver(win: BrowserWindow): DatabaseDriver {
  const js = <T = unknown>(source: string) =>
    win.webContents.executeJavaScript(source) as Promise<T>
  const wait = async (expression: string, maxAttempts = 220): Promise<void> => {
    const result = await pollRenderer<boolean>(win, {
      probe: `Boolean(${expression})`,
      condition: 'state === true',
      timeoutMs: maxAttempts * 50,
      intervalMs: 50,
    })
    if (!result.ok) {
      const snippet = await js<string>('document.body.innerText.slice(-1600)')
      throw new Error(`数据库界面等待失败：${expression}；界面：${snippet}`)
    }
  }
  const click = (selector: string) => clickTrustedElement(win, selector)
  const clickButtonText = async (label: string): Promise<void> => {
    const compact = label.replaceAll(' ', '')
    const matcher = `node.checkVisibility() && !node.disabled && node.textContent.replaceAll(' ', '') === ${JSON.stringify(compact)}`
    await wait(
      `[...document.querySelectorAll('button, [role="tab"], [role="menuitem"]')].some(node => ${matcher})`,
    )
    await js(
      `[...document.querySelectorAll('button, [role="tab"], [role="menuitem"]')].find(node => ${matcher})?.click()`,
    )
  }
  const connectionAction = async (label: string): Promise<void> => {
    await click('[aria-label="数据库连接操作"]')
    await clickButtonText(label)
  }
  const fill = async (selector: string, value: string): Promise<void> => {
    await js(`(() => {
      const input = document.querySelector(${JSON.stringify(selector)})
      if (!(input instanceof HTMLInputElement) && !(input instanceof HTMLTextAreaElement)) return
      const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(input, ${JSON.stringify(value)})
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new Event('change', { bubbles: true }))
    })()`)
  }
  const selectTable = async (name: string): Promise<void> => {
    const selector = `[data-database-table=${JSON.stringify(name)}]`
    await wait(
      `document.querySelector(${JSON.stringify(selector)})?.checkVisibility() && !document.querySelector('.database-operation')?.textContent.includes('正在')`,
    )
    await click(selector)
  }
  const runQuery = async (sql: string): Promise<void> => {
    await fill('[aria-label="SQL 查询内容"]', sql)
    await clickButtonText('运行查询')
  }
  return { win, js, wait, click, clickButtonText, connectionAction, fill, selectTable, runQuery }
}

async function createInitialConnectionAndTestTls(
  driver: DatabaseDriver,
  fixture: DatabaseFixtureConfig,
  appearance: (scheme: 'light' | 'dark') => void,
  capture: (name: string) => Promise<string>,
): Promise<string[]> {
  const images: string[] = []
  await emulateVerificationMedia(driver.win)
  await driver.wait(
    `document.querySelector('[data-view="database"]') && document.querySelector('[data-view="connections"]')`,
  )
  await driver.click('[data-view="database"]')
  if (await driver.js<boolean>(`Boolean(document.querySelector('.connections-groups'))`)) {
    throw new Error('数据库仍使用共用的二级分组入口')
  }
  await driver.wait(`document.querySelector('[aria-label="新增数据库连接"]:not([disabled])')`)
  await driver.wait(`document.querySelector('[data-database-home] [aria-label="快速开始"]')`)
  if (await driver.js<boolean>(`Boolean(document.querySelector('.database-heading'))`)) {
    throw new Error('数据库启动时未停留在未选择连接的首页')
  }
  await driver.click('[aria-label="新增数据库连接"]')
  await driver.wait(`document.getElementById('host')`)
  await driver.fill('#name', '真实 MySQL 验收')
  await driver.fill('#host', '127.0.0.1')
  await driver.fill('#port', String(fixture.port))
  await driver.fill('#username', 'mydsh_local')
  await driver.fill('#password', fixture.password)
  await driver.fill('#database', 'mydsh_probe')
  if (await driver.js<boolean>(`Boolean(document.getElementById('tlsServerName'))`)) {
    throw new Error('普通数据库连接仍要求填写 TLS 身份')
  }
  await driver.js('new Promise(resolve => setTimeout(resolve, 350))')
  images.push(await capture('verify-database-connection-form.png'))
  await driver.clickButtonText('TLS/SSL')
  await driver.clickButtonText('连接信息')
  const passwordPreserved = await driver.js<boolean>(
    `document.getElementById('password')?.value === ${JSON.stringify(fixture.password)}`,
  )
  if (!passwordPreserved) {
    throw new Error('切换连接设置标签丢失了密码')
  }
  await driver.clickButtonText('保存连接')
  await driver.wait(
    `!document.querySelector('.ant-modal-wrap')?.checkVisibility() && document.querySelector('.connections-heading h2')?.textContent === '真实 MySQL 验收'`,
  )
  await driver.click('[aria-label="返回数据库首页"]')
  await driver.wait(`document.querySelector('[data-database-home]')?.checkVisibility()`)
  appearance('dark')
  await driver.js('new Promise(resolve => setTimeout(resolve, 350))')
  images.push(await capture('verify-database-home-empty.png'))
  await driver.click('[aria-label="打开连接 真实 MySQL 验收"]')
  await driver.wait(`document.querySelector('.database-operation')?.hidden`)
  await driver.connectionAction('测试连接')
  await driver.wait(
    `document.querySelector('.app-alert--floating')?.textContent.includes('连接测试成功')`,
  )
  const tlsDisabledSaved = await driver.js<boolean>(
    `(async () => (await window.dshDesktop.remote.call('mydshDatabase/status', {})).connections[0].tlsEnabled === false)()`,
  )
  if (!tlsDisabledSaved) {
    throw new Error('普通数据库连接未保存关闭 TLS 的选择')
  }
  await driver.connectionAction('编辑连接')
  await driver.wait(`document.getElementById('host')?.checkVisibility()`)
  await driver.clickButtonText('TLS/SSL')
  await driver.click('#tlsEnabled')
  await driver.wait(`document.getElementById('tlsCa')?.checkVisibility()`)
  await driver.fill('#tlsCa', fixture.ca)
  if (await driver.js<boolean>(`Boolean(document.getElementById('tlsServerName')?.value)`)) {
    throw new Error('TLS 身份未保持自动使用数据库地址')
  }
  images.push(await capture('verify-database-tls-form.png'))
  await driver.clickButtonText('保存连接')
  await driver.wait(`!document.querySelector('.ant-modal-wrap')?.checkVisibility()`)
  await driver.connectionAction('测试连接')
  await driver.wait(
    `document.querySelector('.app-alert--floating')?.textContent.includes('连接测试成功')`,
  )
  return images
}

async function verifyBrowseStructureAndPagination(driver: DatabaseDriver): Promise<void> {
  await driver.click('[data-database-connection]')
  await driver.wait(
    `document.querySelector('[aria-label="数据库表列表"]')?.textContent.includes('samples')`,
  )
  await driver.fill('[aria-label="搜索数据库对象"]', 'samples')
  await driver.wait(
    `document.querySelector('[data-database-table="samples"]') && !document.querySelector('[data-database-table="pages"]')`,
  )
  await driver.fill('[aria-label="搜索数据库对象"]', '')
  await driver.selectTable('samples')
  await driver.wait(
    `document.querySelector('[aria-label="数据库查询结果"]')?.textContent.includes('18446744073709551615')`,
  )
  const exactTypes = await driver.js<boolean>(`(() => {
    const text = document.querySelector('[aria-label="数据库查询结果"]')?.textContent ?? ''
    return text.includes('12345678901234567890.1234567890') && text.includes('0x00ff')
  })()`)
  if (!exactTypes) {
    throw new Error('数据库大整数、Decimal 或二进制展示失真')
  }
  await driver.clickButtonText('字段结构')
  await driver.wait(
    `document.querySelector('[aria-label="字段结构表"]')?.textContent.includes('payload')`,
  )
  await driver.clickButtonText('表数据')
  await driver.selectTable('pages')
  await driver.wait(
    `document.querySelectorAll('[aria-label="数据库查询结果"] tbody tr').length === 100`,
  )
  const firstPage = await driver.js<string | undefined>(
    `document.querySelector('[aria-label="数据库查询结果"] tbody')?.textContent`,
  )
  await driver.click('[aria-label="下一页数据"]')
  await driver.wait(
    `document.querySelector('.database-result-footer')?.textContent.includes('第 2 页')`,
  )
  const secondPage = await driver.js<string | undefined>(
    `document.querySelector('[aria-label="数据库查询结果"] tbody')?.textContent`,
  )
  if (secondPage === firstPage) {
    throw new Error('数据库下一页没有改变结果')
  }
}

async function verifySqlExecutionCancellationAndTimeout(driver: DatabaseDriver): Promise<void> {
  await driver.clickButtonText('SQL 查询')
  await driver.runQuery(SAMPLE_QUERY)
  await driver.wait(
    `document.querySelector('[aria-label="数据库查询结果"] .database-null')?.textContent === 'NULL'`,
  )
  await driver.runQuery('SELECT * FROM pages ORDER BY id')
  await driver.wait(
    `document.querySelector('.database-result-footer')?.textContent.includes('500 行') && document.querySelector('.database-result-footer')?.textContent.includes('结果上限')`,
  )
  await driver.runQuery('DELETE FROM samples')
  await driver.wait(`document.querySelector('.app-alert--floating.app-alert--error')`)
  await driver.runQuery('SELECT * FROM slow_view')
  await driver.wait(
    `document.querySelector('.database-operation')?.textContent.includes('正在执行')`,
  )
  await driver.clickButtonText('取消')
  await driver.wait(
    `document.querySelector('.app-alert--floating.app-alert--info')?.textContent.includes('操作已取消')`,
  )
  const timeoutStartedAt = Date.now()
  await driver.runQuery('SELECT * FROM slow_view')
  await driver.wait(
    `document.querySelector('.database-operation')?.textContent.includes('正在执行')`,
  )
  await driver.wait(
    `/20 秒|超时|execution time|interrupted/i.test(document.querySelector('.app-alert--floating.app-alert--error')?.textContent ?? '')`,
    650,
  )
  if (Date.now() - timeoutStartedAt < 15_000) {
    throw new Error('慢查询没有实际进入服务端时限验证')
  }
  await driver.runQuery(SAMPLE_QUERY)
  await driver.wait(
    `document.querySelector('[aria-label="数据库查询结果"]')?.textContent.includes('18446744073709551615')`,
  )
}

async function verifyTlsRejectionAndAttachSshTunnel(
  driver: DatabaseDriver,
  fixture: DatabaseFixtureConfig,
): Promise<SshTunnelRecord> {
  const profile = await driver.js<DatabaseProfile>(
    `(async () => (await window.dshDesktop.remote.call('mydshDatabase/status', {})).connections[0])()`,
  )
  const tlsRejected = await driver.js<boolean>(`(async () => {
    const { credentialConfigured: _ignored, ...request } = ${JSON.stringify(profile)}
    const changed = await window.dshDesktop.remote.call('mydshDatabase/save', {
      request: { ...request, tlsServerName: '127.0.0.2' },
    })
    let rejected = false
    try {
      await window.dshDesktop.remote.call('mydshDatabase/test', { id: changed.id })
    } catch (error) {
      rejected = /Hostname|certificate|证书|TLS/i.test(String(error))
    }
    await window.dshDesktop.remote.call('mydshDatabase/save', {
      request: { ...request, revision: changed.revision },
    })
    return rejected
  })()`)
  if (!tlsRejected) {
    throw new Error('错误数据库 TLS 身份未被拒绝')
  }
  return driver.js<SshTunnelRecord>(`(async () => {
    const saved = await window.dshDesktop.remote.call('mydshSsh/save', {
      request: {
        id: null,
        revision: null,
        name: '数据库隔离通道',
        host: '127.0.0.1',
        port: ${String(fixture.sshPort)},
        username: 'tester',
        auth: 'password',
        environment: '验收',
        projectId: null,
        disabled: false,
        password: ${JSON.stringify(fixture.password)},
      },
    })
    const challenge = await window.dshDesktop.remote.call('mydshSsh/connect', {
      id: saved.id,
      testOnly: true,
      columns: 80,
      rows: 24,
    })
    if (challenge.kind !== 'confirm-host' || challenge.fingerprint !== ${JSON.stringify(fixture.sshFingerprint)}) {
      throw new Error('隔离 SSH 身份不匹配')
    }
    const trusted = await window.dshDesktop.remote.call('mydshSsh/trustHost', {
      id: saved.id,
      revision: challenge.revision,
      fingerprint: challenge.fingerprint,
    })
    const state = await window.dshDesktop.remote.call('mydshDatabase/status', {})
    const { credentialConfigured: _ignored, ...request } = state.connections[0]
    await window.dshDesktop.remote.call('mydshDatabase/save', {
      request: { ...request, sshConnectionId: saved.id },
    })
    return { id: saved.id, revision: trusted.revision }
  })()`)
}

async function verifySshTunnelQueryAndDraftRetention(driver: DatabaseDriver): Promise<void> {
  await driver.click('[aria-label="刷新数据库连接"]')
  await driver.wait(
    `document.querySelector('.database-connection-note')?.textContent.includes('SSH 通道')`,
  )
  await driver.connectionAction('测试连接')
  await driver.wait(
    `document.querySelector('.app-alert--floating.app-alert--success')?.textContent.includes('连接测试成功')`,
  )
  await driver.runQuery(SAMPLE_QUERY)
  await driver.wait(
    `document.querySelector('[aria-label="数据库查询结果"]')?.textContent.includes('18446744073709551615')`,
  )
  await driver.click('[data-view="connections"]')
  await driver.click('[data-view="database"]')
  await driver.wait(
    `document.querySelector('[aria-label="SQL 查询内容"]')?.value.includes('SELECT id')`,
  )
  await driver.selectTable('samples')
  await driver.wait(
    `document.querySelector('[aria-label="数据库查询结果"]')?.textContent.includes('18446744073709551615')`,
  )
}

async function verifyWorkspaceViewportsAndAccessibility(
  driver: DatabaseDriver,
  appearance: (scheme: 'light' | 'dark') => void,
  capture: (name: string) => Promise<string>,
): Promise<string[]> {
  const images: string[] = []
  await driver.clickButtonText('表数据')
  /* oxlint-disable no-await-in-loop -- 同一窗口按尺寸与主题顺序检查数据库工作区布局。 */
  for (const [width, scheme] of WORKSPACE_VIEWPORTS) {
    driver.win.setSize(width, width === 1280 ? 800 : 1000)
    appearance(scheme)
    await waitForViewportSettled(driver.win, { scheme })
    const layout = await pollRenderer<Record<string, unknown>>(driver.win, {
      probe: `(() => {
        const main = document.querySelector('[data-database-workspace]')
        const nav = document.querySelector('.navigation-island .connections-navigation')
        if (!main || !nav) return { ok: false, missing: true }
        const mainBox = main.getBoundingClientRect()
        const navBox = nav.getBoundingClientRect()
        const grid = main.querySelector('.database-results')
        const notice = main.querySelector('[aria-label="数据库只读说明"]')
        const ok =
          Boolean(grid && notice) &&
          nav.checkVisibility() &&
          navBox.right < mainBox.left &&
          nav.querySelector('[data-database-table="samples"]')?.checkVisibility() === true &&
          !main.querySelector('.connections-list') &&
          !main.querySelector('.database-browse-controls') &&
          notice.checkVisibility() &&
          notice.textContent.includes('单条 SELECT') &&
          grid.clientHeight > 400 &&
          mainBox.width > 600 &&
          document.documentElement.scrollWidth === innerWidth
        return {
          ok,
          mainBounds: mainBox.toJSON(),
          navBounds: navBox.toJSON(),
          gridHeight: grid?.clientHeight ?? 0,
          innerWidth,
        }
      })()`,
      condition: 'state.ok === true',
    })
    if (!layout.ok) {
      throw new Error(`数据库导航没有位于左浮岛或主区发生溢出：${JSON.stringify(layout)}`)
    }
    images.push(await capture(`verify-database-${String(width)}-${scheme}.png`))
  }
  /* oxlint-enable no-await-in-loop */
  await emulateVerificationMedia(driver.win, [
    { name: 'forced-colors', value: 'active' },
    { name: 'prefers-reduced-motion', value: 'reduce' },
    { name: 'prefers-reduced-transparency', value: 'reduce' },
  ])
  await waitForMediaFeature(driver.win, '(forced-colors: active)')
  await capture('verify-database-accessible.png')
  await emulateVerificationMedia(driver.win)
  return images
}

async function cleanupConnectionsAndAssertSecretKey(
  driver: DatabaseDriver,
  tunnel: SshTunnelRecord,
): Promise<void> {
  await driver.connectionAction('删除连接')
  await driver.wait(`document.querySelector('.ant-modal-confirm-btns')`)
  await driver.click('.ant-modal-confirm-btns .ant-btn-primary')
  await driver.wait(`!document.querySelector('[data-database-connection]')`)
  await driver.js(`window.dshDesktop.remote.call('mydshSsh/remove', ${JSON.stringify(tunnel)})`)
  const keyPath = join(app.getPath('userData'), 'connection-secrets', 'secret.key')
  const keyStat = lstatSync(keyPath)
  const keyText = readFileSync(keyPath, 'utf8').trim()
  const invalidPermissions = process.platform !== 'win32' && (keyStat.mode & 0o777) !== 0o600
  if (
    keyStat.isSymbolicLink() ||
    !keyStat.isFile() ||
    invalidPermissions ||
    !/^[A-Za-z0-9_-]{43}$/u.test(keyText)
  ) {
    throw new Error('数据库本地主密钥文件缺失或权限无效')
  }
}

/**
 * 在隔离窗口中运行完整的数据库工作区验收，涵盖直连、TLS、查询与取消超时、SSH 通道、
 * 模型权限、首页导航、多主题多尺寸布局、无障碍降级与清理校验。
 */
export async function verifyDatabaseWorkspace(
  win: BrowserWindow,
  appearance: (scheme: 'light' | 'dark') => void,
  capture: (name: string) => Promise<string>,
): Promise<void> {
  const fixture = readDatabaseFixture()
  const driver = createDatabaseDriver(win)
  const images = await createInitialConnectionAndTestTls(driver, fixture, appearance, capture)
  await verifyBrowseStructureAndPagination(driver)
  await verifySqlExecutionCancellationAndTimeout(driver)
  const tunnel = await verifyTlsRejectionAndAttachSshTunnel(driver, fixture)
  images.push(...(await verifyDatabaseAccess({ win, appearance, capture })))
  await verifySshTunnelQueryAndDraftRetention(driver)
  images.push(...(await verifyDatabaseHome({ win, appearance, capture })))
  images.push(...(await verifyWorkspaceViewportsAndAccessibility(driver, appearance, capture)))
  console.log(`MYDSH_DATABASE_VISUAL_READY ${JSON.stringify(images)}`)
  if (process.env.MYDSH_DATABASE_VISUAL_PAUSE === '1') {
    await new Promise(resolve => {
      setTimeout(resolve, 30_000)
    })
  }
  await cleanupConnectionsAndAssertSecretKey(driver, tunnel)
  console.log('mydsh-database-verify: complete', {
    independentNavigation: true,
    objectTree: true,
    tableList: true,
    search: true,
    leftIsland: true,
    optionalTls: true,
    tlsIpIdentity: true,
    tls: true,
    tlsRejected: true,
    structure: true,
    pagination: true,
    preciseTypes: true,
    readOnly: true,
    truncation: true,
    cancellation: true,
    timeout: true,
    sshTunnel: true,
    draftsPreserved: true,
    themes: true,
    deleted: true,
  })
}
