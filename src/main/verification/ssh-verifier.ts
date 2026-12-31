/**
 * 主进程 SSH 工作区全流程验收器：连接临时隔离 SSH 夹具，依次验证新增连接弹窗排版、
 * 首次主机指纹确认与目标绑定、错误认证修复、左侧主机列表多尺寸主题布局、真实终端输入与切换隐藏保留、
 * 取消外链导航不中断终端、关闭与删除连接、单 SSH 顶栏收口及本地主密钥文件权限。
 * 退出时有意保留一条「退出清理验收」活动通道，供外层验收脚本核实进程退出后的服务端归零清理。
 */
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { app, type BrowserWindow } from 'electron'
import { clickTrustedElement, emulateVerificationMedia } from './desktop-verifier.ts'
import {
  sshShellTabSelector,
  verifySoleSshTopbar,
  verifySshDialogLayout,
} from './ssh-topbar-verifier.ts'
import { pollRenderer, waitForMediaFeature, waitForViewportSettled } from './verification-wait.ts'

interface SshFixtureConfig {
  readonly port: number
  readonly password: string
}

interface SshDriver {
  readonly win: BrowserWindow
  readonly fixture: SshFixtureConfig
  js<T = unknown>(source: string): Promise<T>
  wait(expression: string): Promise<void>
  click(selector: string): Promise<void>
  clickButtonText(label: string): Promise<void>
  fillField(id: string, value: string): Promise<void>
  hostAction(name: string, action: string): Promise<void>
  fingerprintExpr(name: string): string
}

const SSH_HOME_SELECTOR = '[data-view="connections"]'

const SSH_VIEWPORTS = [
  [1280, 'dark'],
  [1280, 'light'],
  [1800, 'dark'],
  [1800, 'light'],
] as const

function hostCardSelector(name: string): string {
  return `[aria-label="全部主机"] [aria-label=${JSON.stringify(`连接 ${name}`)}]`
}

function readSshFixture(): SshFixtureConfig {
  const fixturePath = process.env.MYDSH_SSH_FIXTURE
  if (!fixturePath) {
    throw new Error('缺少 SSH 验收夹具环境变量 MYDSH_SSH_FIXTURE')
  }
  return JSON.parse(readFileSync(fixturePath, 'utf8')) as SshFixtureConfig
}

function createSshDriver(win: BrowserWindow, fixture: SshFixtureConfig): SshDriver {
  const js = <T = unknown>(source: string) =>
    win.webContents.executeJavaScript(source) as Promise<T>
  const wait = async (expression: string): Promise<void> => {
    const result = await pollRenderer<boolean>(win, {
      probe: `Boolean(${expression})`,
      condition: 'state === true',
      timeoutMs: 8_000,
      intervalMs: 50,
    })
    if (!result.ok) {
      const snippet = await js<string>('document.body.innerText.slice(-1200)')
      throw new Error(`SSH 界面等待失败：${expression}；界面：${snippet}`)
    }
  }
  const click = (selector: string) => clickTrustedElement(win, selector)
  const clickButtonText = async (label: string): Promise<void> => {
    const compact = label.replace(/\s/gu, '')
    await wait(
      `[...document.querySelectorAll('button')].some(el => el.checkVisibility() && !el.disabled && el.textContent.replaceAll(' ', '') === ${JSON.stringify(compact)})`,
    )
    await js(`(() => {
      const button = [...document.querySelectorAll('button')].find(
        el => el.checkVisibility() && el.textContent.replaceAll(' ', '') === ${JSON.stringify(compact)},
      )
      if (!button) throw new Error('按钮不存在')
      button.click()
    })()`)
  }
  const fillField = async (id: string, value: string): Promise<void> => {
    await js(`(() => {
      const input = document.querySelector(${JSON.stringify(`#${id}`)})
      if (!(input instanceof HTMLInputElement)) return
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(input, ${JSON.stringify(value)})
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new Event('change', { bubbles: true }))
    })()`)
  }
  const hostAction = async (name: string, action: string): Promise<void> => {
    await click(`[aria-label="全部主机"] [aria-label=${JSON.stringify(`${name} 的连接操作`)}]`)
    await wait(
      `[...document.querySelectorAll('[role="menuitem"]')].some(el => el.checkVisibility() && el.textContent.trim() === ${JSON.stringify(action)})`,
    )
    await js(
      `[...document.querySelectorAll('[role="menuitem"]')].find(el => el.checkVisibility() && el.textContent.trim() === ${JSON.stringify(action)})?.click()`,
    )
  }
  const fingerprintExpr = (name: string) =>
    `[...document.querySelectorAll('.connections-fingerprint')].some(node => node.checkVisibility() && node.textContent.startsWith('SHA256:') && node.parentElement.textContent.includes(${JSON.stringify(`目标：${name} · 127.0.0.1:${String(fixture.port)}`)}))`
  return { win, fixture, js, wait, click, clickButtonText, fillField, hostAction, fingerprintExpr }
}

async function setupHostsAndVerifyFingerprintBinding(
  driver: SshDriver,
  appearance: (scheme: 'light' | 'dark') => void,
  capture: (name: string) => Promise<string>,
): Promise<{ id: string; revision: number }> {
  await driver.wait(`document.querySelector('[data-view="connections"]')`)
  await driver.click('[data-view="connections"]')
  await driver.wait(`document.querySelector('[aria-label="新增 SSH 连接"]:not([disabled])')`)
  await driver.click('[aria-label="新增 SSH 连接"]')
  await driver.wait(`document.getElementById('name')`)
  await verifySshDialogLayout(driver.win, appearance, capture)
  await driver.fillField('name', '集成验收服务器')
  await driver.fillField('host', '127.0.0.1')
  await driver.fillField('port', String(driver.fixture.port))
  await driver.fillField('username', 'tester')
  await driver.fillField('password', '错误的测试密码')
  await driver.fillField('environment', '隔离测试')
  await driver.clickButtonText('保存连接')
  await driver.wait(
    `document.querySelector(${JSON.stringify(hostCardSelector('集成验收服务器'))}) && !document.querySelector('.ant-modal-wrap')?.checkVisibility()`,
  )
  const peerHost = await driver.js<{
    id: string
    revision: number
  }>(`window.dshDesktop.remote.call('mydshSsh/save', { request: {
    id: null, revision: null, name: '切换目标验收', host: '127.0.0.1', port: ${String(driver.fixture.port)}, username: 'tester',
    auth: 'password', environment: '隔离测试', projectId: null, disabled: false, password: ${JSON.stringify(driver.fixture.password)}
  } })`)
  await driver.click('[aria-label="刷新连接列表"]')
  await driver.wait(
    `document.querySelectorAll('[aria-label="全部主机"] .ssh-host-card').length === 2`,
  )
  await driver.click(hostCardSelector('切换目标验收'))
  await driver.wait(driver.fingerprintExpr('切换目标验收'))
  await driver.clickButtonText('指纹一致，信任并继续')
  await driver.wait(
    `document.querySelector('[data-ssh-terminal]:not([hidden]) .xterm-screen')?.textContent.includes('MyDSH SSH')`,
  )
  await driver.click(SSH_HOME_SELECTOR)
  await driver.click('[aria-label="最近连接"] [aria-label="连接 切换目标验收"]')
  await driver.wait(
    `document.querySelector(${JSON.stringify(sshShellTabSelector('切换目标验收'))})?.getAttribute('aria-selected') === 'true'`,
  )
  await driver.click(SSH_HOME_SELECTOR)
  await driver.wait(`!document.querySelector('[aria-label="刷新连接列表"]').disabled`)
  // 发起新主机探测后立刻切回已有终端，验证指纹确认弹窗仍严格绑定发起连接的主机。
  await driver.js(`(() => {
    document.querySelector(${JSON.stringify(hostCardSelector('集成验收服务器'))})?.click()
    document.querySelector(${JSON.stringify(sshShellTabSelector('切换目标验收'))})?.click()
  })()`)
  await driver.wait(driver.fingerprintExpr('集成验收服务器'))
  const binding = await driver.js<{ terminal: boolean; target: boolean }>(`({
    terminal: document.querySelector(${JSON.stringify(sshShellTabSelector('切换目标验收'))})?.getAttribute('aria-selected') === 'true',
    target: ${driver.fingerprintExpr('集成验收服务器')},
  })`)
  if (!binding.terminal || !binding.target) {
    throw new Error(`切换终端后，指纹确认目标未绑定发起连接：${JSON.stringify(binding)}`)
  }
  await driver.clickButtonText('指纹一致，信任并继续')
  await driver.wait(
    `document.querySelector('.app-alert--floating.app-alert--error')?.textContent.includes('authentication')`,
  )
  await driver.click(SSH_HOME_SELECTOR)
  await driver.wait(`!document.querySelector('[aria-label="刷新连接列表"]').disabled`)
  await driver.hostAction('集成验收服务器', '编辑连接')
  await driver.wait(`document.getElementById('password')`)
  await driver.fillField('password', driver.fixture.password)
  await driver.clickButtonText('保存连接')
  await driver.wait(`!document.querySelector('.ant-modal-wrap')?.checkVisibility()`)
  await driver.wait(`!document.querySelector('[aria-label="刷新连接列表"]').disabled`)
  return peerHost
}

async function verifyHostListViewports(
  driver: SshDriver,
  appearance: (scheme: 'light' | 'dark') => void,
  capture: (name: string) => Promise<string>,
  images: string[],
): Promise<void> {
  /* oxlint-disable no-await-in-loop -- 同一窗口按尺寸与主题顺序验收左侧 SSH 主机列表。 */
  for (const [width, scheme] of SSH_VIEWPORTS) {
    driver.win.setSize(width, width === 1280 ? 800 : 1000)
    appearance(scheme)
    await waitForViewportSettled(driver.win, { scheme })
    const polled = await pollRenderer<Record<string, unknown>>(driver.win, {
      probe: `(() => {
        const panel = document.querySelector('[data-connections-workspace]')
        const home = document.querySelector('[aria-label="SSH 导航"] .ssh-home')
        const search = home?.querySelector('.ssh-home__search')?.getBoundingClientRect()
        const actions = home?.querySelector('.ssh-home__toolbar-actions')?.getBoundingClientRect()
        const cards = [...(home?.querySelectorAll('[aria-label="全部主机"] .ssh-host-card') ?? [])]
        return {
          visible: Boolean(home?.checkVisibility()),
          toolbarInline: Boolean(search && actions) && Math.abs(search.top - actions.top) < 6 && search.right <= actions.left,
          count: cards.length === 2,
          fits: Boolean(home) && home.scrollWidth <= home.clientWidth + 1 && document.documentElement.scrollWidth === innerWidth,
          cards: cards.every(card => getComputedStyle(card).borderTopStyle === 'solid' && card.getBoundingClientRect().width > 200),
          recentInMain:
            Boolean(panel?.querySelector('[aria-label="最近连接"] [data-ssh-host]')) &&
            !home?.querySelector('[aria-label="最近连接"]'),
          navigationOpen: document.querySelector('.app-shell')?.dataset.navigationCollapsed !== 'true',
          homeWidth: home?.clientWidth ?? 0,
          cardWidths: cards.map(card => card.getBoundingClientRect().width),
        }
      })()`,
      condition:
        'state.visible && state.toolbarInline && state.count && state.fits && state.cards && state.recentInMain && state.navigationOpen',
    })
    if (!polled.ok) {
      throw new Error(`SSH 主机列表的尺寸、卡片或描边验收失败：${JSON.stringify(polled)}`)
    }
    images.push(await capture(`verify-ssh-hosts-${String(width)}-${scheme}.png`))
  }
  /* oxlint-enable no-await-in-loop */
}

async function verifyInteractiveTerminalAndViewports(
  driver: SshDriver,
  appearance: (scheme: 'light' | 'dark') => void,
  capture: (name: string) => Promise<string>,
  images: string[],
): Promise<string> {
  await driver.click(hostCardSelector('集成验收服务器'))
  await driver.wait(
    `document.querySelector('[data-ssh-terminal]:not([hidden]) .xterm-screen')?.textContent.includes('MyDSH SSH')`,
  )
  await driver.js(`document.querySelector('[data-ssh-terminal]:not([hidden]) textarea')?.focus()`)
  await driver.win.webContents.insertText('echo 确认真实终端输入')
  driver.win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
  driver.win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
  await driver.wait(
    `document.querySelector('[data-ssh-terminal]:not([hidden]) .xterm-screen')?.textContent.includes('确认真实终端输入')`,
  )
  const terminalId = await driver.js<string>(
    `document.querySelector('[data-ssh-terminal]:not([hidden])').dataset.sshTerminal`,
  )
  await driver.click('[data-view="database"]')
  await driver.click(SSH_HOME_SELECTOR)
  await driver.wait(
    `document.querySelector('[aria-label="最近连接"]')?.checkVisibility() && !document.querySelector('[data-ssh-terminal]:not([hidden])')`,
  )
  await driver.click(sshShellTabSelector('集成验收服务器'))
  await driver.wait(
    `document.querySelector('[data-ssh-terminal]:not([hidden])')?.dataset.sshTerminal === ${JSON.stringify(terminalId)}`,
  )
  await driver.click('[data-view="conversation"]')
  await driver.click(sshShellTabSelector('集成验收服务器'))
  await driver.wait(
    `document.querySelector('[data-ssh-terminal]:not([hidden])')?.dataset.sshTerminal === ${JSON.stringify(terminalId)}`,
  )
  // 被拦截的外部协议链接不应中断正在运行的 SSH 终端输入输出。
  await driver.js(`(() => {
    const link = document.createElement('a')
    link.href = 'mailto:review@example.invalid'
    document.body.append(link)
    link.click()
    link.remove()
  })()`)
  await driver.js(`document.querySelector('[data-ssh-terminal]:not([hidden]) textarea')?.focus()`)
  await driver.win.webContents.insertText('取消导航后仍有远程输出')
  driver.win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
  driver.win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
  await driver.wait(
    `document.querySelector('[data-ssh-terminal]:not([hidden]) .xterm-screen')?.textContent.includes('取消导航后仍有远程输出')`,
  )
  await verifyTerminalViewportsAndAccessible({ driver, terminalId, appearance, capture, images })
  return terminalId
}

async function verifyTerminalViewportsAndAccessible(params: {
  readonly driver: SshDriver
  readonly terminalId: string
  readonly appearance: (scheme: 'light' | 'dark') => void
  readonly capture: (name: string) => Promise<string>
  readonly images: string[]
}): Promise<void> {
  const { driver, terminalId, appearance, capture, images } = params
  /* oxlint-disable no-await-in-loop -- 同一窗口按尺寸与主题顺序验收 SSH 终端排版。 */
  for (const [width, scheme] of SSH_VIEWPORTS) {
    driver.win.setSize(width, width === 1280 ? 800 : 1000)
    appearance(scheme)
    await waitForViewportSettled(driver.win, { scheme })
    const layout = await pollRenderer<Record<string, unknown>>(driver.win, {
      probe: `(() => {
        const terminal = document.querySelector('[data-ssh-terminal]:not([hidden])')
        const panel = terminal?.closest('.work-tab-panel')
        const tab = document.querySelector(${JSON.stringify(sshShellTabSelector('集成验收服务器'))})
        const bounds = panel?.getBoundingClientRect()
        const ok =
          Boolean(bounds && panel && terminal && tab) &&
          bounds.width > 450 &&
          bounds.height > 500 &&
          panel.scrollWidth <= panel.clientWidth + 1 &&
          terminal.clientHeight > 300 &&
          tab.checkVisibility() &&
          tab.getAttribute('aria-selected') === 'true' &&
          document.querySelector('.app-shell')?.dataset.navigationCollapsed !== 'true' &&
          !panel.querySelector('[role="tablist"], .ssh-host-card') &&
          document.documentElement.scrollWidth === innerWidth
        return { ok, bounds: bounds?.toJSON() ?? null, terminalHeight: terminal?.clientHeight ?? 0, innerWidth }
      })()`,
      condition: 'state.ok === true',
    })
    if (!layout.ok) {
      throw new Error(`SSH 界面布局、描边或终端区域验收失败：${JSON.stringify(layout)}`)
    }
    images.push(await capture(`verify-ssh-${String(width)}-${scheme}.png`))
  }
  /* oxlint-enable no-await-in-loop */
  await driver.wait(
    `document.querySelector('[data-ssh-terminal]:not([hidden]) .xterm-screen')?.textContent.includes('列')`,
  )
  await emulateVerificationMedia(driver.win, [
    { name: 'forced-colors', value: 'active' },
    { name: 'prefers-reduced-motion', value: 'reduce' },
    { name: 'prefers-reduced-transparency', value: 'reduce' },
  ])
  await waitForMediaFeature(driver.win, '(forced-colors: active)')
  await driver.wait(
    `document.querySelector('[data-ssh-terminal]:not([hidden])')?.dataset.sshTerminal === ${JSON.stringify(terminalId)}`,
  )
  await capture('verify-ssh-accessible.png')
  await emulateVerificationMedia(driver.win)
}

async function deleteTestHostsAndOpenExitChannel(
  driver: SshDriver,
  terminalId: string,
  peerHostId: string,
): Promise<void> {
  await driver.click('[aria-label="关闭 SSH 终端 集成验收服务器"]')
  await driver.wait(`!document.querySelector('[data-ssh-terminal=${JSON.stringify(terminalId)}]')`)
  await driver.wait(`!document.querySelector('[aria-label="关闭 SSH 终端 切换目标验收"]').disabled`)
  await driver.click('[aria-label="关闭 SSH 终端 切换目标验收"]')
  await driver.wait(`!document.querySelector('[data-ssh-terminal]')`)
  await driver.click(SSH_HOME_SELECTOR)
  await driver.wait(`document.querySelector('[aria-label="刷新连接列表"]')?.disabled === false`)
  await driver.hostAction('集成验收服务器', '删除连接')
  await driver.wait(
    `[...document.querySelectorAll('.ant-modal-confirm-btns')].some(el => el.checkVisibility())`,
  )
  await driver.js(
    `[...document.querySelectorAll('.ant-modal-confirm-btns .ant-btn-primary')].find(el => el.checkVisibility())?.click()`,
  )
  await driver.wait(
    `!document.querySelector(${JSON.stringify(hostCardSelector('集成验收服务器'))})`,
  )
  await driver.wait(
    `[...document.querySelectorAll('.ant-modal-confirm')].every(el => !el.checkVisibility()) && !document.querySelector('[aria-label="刷新连接列表"]').disabled`,
  )
  await driver.hostAction('切换目标验收', '删除连接')
  await driver.wait(
    `[...document.querySelectorAll('.ant-modal-confirm-btns')].some(el => el.checkVisibility())`,
  )
  await driver.js(
    `[...document.querySelectorAll('.ant-modal-confirm-btns .ant-btn-primary')].find(el => el.checkVisibility())?.click()`,
  )
  await driver.wait(`!document.querySelector('[data-ssh-host=${JSON.stringify(peerHostId)}]')`)
  await driver.wait(
    `[...document.querySelectorAll('.ant-modal-wrap')].every(node => !node.checkVisibility()) && !document.querySelector('[aria-label="新增 SSH 连接"]').disabled`,
  )
  // 有意保留一条活动通道随进程退出，供外层验收脚本核实服务端连接数自动归零。
  await driver.click('[aria-label="新增 SSH 连接"]')
  await driver.wait(`document.getElementById('name')`)
  await driver.fillField('name', '退出清理验收')
  await driver.fillField('host', '127.0.0.1')
  await driver.fillField('port', String(driver.fixture.port))
  await driver.fillField('username', 'tester')
  await driver.fillField('password', driver.fixture.password)
  await driver.clickButtonText('保存连接')
  await driver.wait(
    `document.querySelector(${JSON.stringify(hostCardSelector('退出清理验收'))}) && !document.querySelector('.ant-modal-wrap')?.checkVisibility()`,
  )
  await driver.click(hostCardSelector('退出清理验收'))
  await driver.wait(driver.fingerprintExpr('退出清理验收'))
  await driver.clickButtonText('指纹一致，信任并继续')
  await driver.wait(
    `document.querySelector('[data-ssh-terminal]:not([hidden]) .xterm-screen')?.textContent.includes('MyDSH SSH')`,
  )
}

function assertLocalSecretKeyFile(): void {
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
    throw new Error('SSH 本地主密钥文件缺失或权限无效')
  }
}

/**
 * 运行完整 SSH 工作区验收：表单、首次主机确认与目标绑定、错误认证修复、终端交互、
 * 隐藏恢复、多尺寸主题与无障碍降级、连接删除及仅剩单 SSH 顶栏收口校验。
 */
export async function verifySshWorkspace(
  win: BrowserWindow,
  appearance: (scheme: 'light' | 'dark') => void,
  capture: (name: string) => Promise<string>,
): Promise<void> {
  const driver = createSshDriver(win, readSshFixture())
  const peerHost = await setupHostsAndVerifyFingerprintBinding(driver, appearance, capture)
  const images: string[] = []
  await verifyHostListViewports(driver, appearance, capture, images)
  const terminalId = await verifyInteractiveTerminalAndViewports(
    driver,
    appearance,
    capture,
    images,
  )
  console.log(`MYDSH_SSH_VISUAL_READY ${JSON.stringify(images)}`)
  if (process.env.MYDSH_SSH_VISUAL_PAUSE === '1') {
    await new Promise(resolve => {
      setTimeout(resolve, 30_000)
    })
  }
  await deleteTestHostsAndOpenExitChannel(driver, terminalId, peerHost.id)
  await verifySoleSshTopbar(win, appearance, capture, '退出清理验收')
  assertLocalSecretKeyFile()
  console.log('mydsh-ssh-verify: complete', {
    form: true,
    hostConfirmation: true,
    hostTargetBound: true,
    cancelledNavigationPreserved: true,
    authenticationFailure: true,
    terminal: true,
    resize: true,
    hiddenPreserved: true,
    themes: true,
    accessible: true,
    deleted: true,
    localSecretKey: true,
  })
}
