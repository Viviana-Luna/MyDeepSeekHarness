import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { app, type BrowserWindow } from 'electron'
import { clickTrustedElement, emulateVerificationMedia } from './desktop-verifier.ts'
import { pollRenderer, waitForMediaFeature, waitForViewportSettled } from './verification-wait.ts'

const hostCard = (name: string) =>
  `[aria-label="全部主机"] [aria-label=${JSON.stringify(`连接 ${name}`)}]`
const shellTab = (name: string) =>
  `.session-chrome [data-work-tab="ssh"][aria-label=${JSON.stringify(name)}]`
const sshHome = '[data-view="connections"]'

async function verifySshDialogLayout(
  win: BrowserWindow,
  appearance: (scheme: 'light' | 'dark') => void,
  capture: (name: string) => Promise<string>,
): Promise<void> {
  await emulateVerificationMedia(win)
  /* oxlint-disable no-await-in-loop -- 同一窗口按尺寸和主题顺序检查弹窗。 */
  for (const [width, scheme] of [
    [1280, 'dark'],
    [1280, 'light'],
    [1800, 'dark'],
    [1800, 'light'],
  ] as const) {
    win.setSize(width, width === 1280 ? 800 : 1000)
    appearance(scheme)
    await waitForViewportSettled(win, { scheme })
    const valid = await pollRenderer<Record<string, unknown>>(win, {
      probe: `(() => {
        const modal=document.querySelector('.ssh-connection-modal__container')
        const body=document.querySelector('.ssh-connection-modal__body')
        const footer=document.querySelector('.ssh-connection-modal__footer')
        const name=document.getElementById('name'), environment=document.getElementById('environment')
        if(!modal||!body||!footer||!name||!environment) return { ok: false, missing: true }
        const box=modal.getBoundingClientRect(), end=footer.getBoundingClientRect()
        const style=getComputedStyle(modal)
        const ok = box.top>=0 && box.bottom<=innerHeight && end.bottom<=innerHeight
          && body.scrollHeight<=body.clientHeight+1 && body.scrollWidth<=body.clientWidth+1
          && Math.abs(name.getBoundingClientRect().top-environment.getBoundingClientRect().top)<1
          && style.borderTopStyle==='solid' && Number.parseFloat(style.borderTopLeftRadius)>0
        return {
          ok, box: box.toJSON(), footerBottom: end.bottom, innerHeight,
          bodyScroll: { sw: body.scrollWidth, cw: body.clientWidth, sh: body.scrollHeight, ch: body.clientHeight },
          borderTopStyle: style.borderTopStyle, radius: style.borderTopLeftRadius,
        }
      })()`,
      condition: 'state.ok === true',
    })
    if (!valid.ok) {
      throw new Error(`SSH 连接弹窗的尺寸、字段布局或描边验收失败：${JSON.stringify(valid)}`)
    }
    await capture(`verify-ssh-dialog-${width}-${scheme}.png`)
  }
  /* oxlint-enable no-await-in-loop */
  await emulateVerificationMedia(win, [
    { name: 'forced-colors', value: 'active' },
    { name: 'prefers-reduced-motion', value: 'reduce' },
    { name: 'prefers-reduced-transparency', value: 'reduce' },
  ])
  await waitForMediaFeature(win, '(forced-colors: active)')
  const accessible = await pollRenderer<Record<string, unknown>>(win, {
    probe: `(() => {
      const icon=document.querySelector('.ssh-dialog-title__icon')
      const forced = matchMedia('(forced-colors: active)').matches
      const border = icon ? getComputedStyle(icon).borderTopStyle : ''
      const buttonVisible = document.querySelector('.ssh-connection-modal__footer button')?.checkVisibility() === true
      return { ok: forced && Boolean(icon) && border === 'solid' && buttonVisible, forced, border, buttonVisible }
    })()`,
    condition: 'state.ok === true',
    timeoutMs: 1_500,
  })
  if (!accessible.ok) {
    throw new Error(`SSH 连接弹窗的无障碍降级验收失败：${JSON.stringify(accessible)}`)
  }
  await capture('verify-ssh-dialog-accessible.png')
  await emulateVerificationMedia(win)
  appearance('dark')
}

async function verifySoleSshTopbar(
  win: BrowserWindow,
  appearance: (scheme: 'light' | 'dark') => void,
  capture: (name: string) => Promise<string>,
  tabName: string,
): Promise<void> {
  const js = (source: string) => win.webContents.executeJavaScript(source)
  // 1. 切换到左侧「全部项目」（selectedProjectId === null）。
  const currentProjectTitle = (await js(
    `document.querySelector('.project-selector__title')?.textContent?.trim() ?? ''`,
  )) as string
  if (currentProjectTitle !== '全部项目') {
    await clickTrustedElement(win, '.project-selector')
    const menuReady = await pollRenderer<boolean>(win, {
      probe: `[...document.querySelectorAll('.project-focus-menu [role="menuitemradio"]')].some(node => node.checkVisibility() && node.textContent.includes('全部项目'))`,
      condition: 'state === true',
      timeoutMs: 2_000,
    })
    if (!menuReady.ok) throw new Error('项目选择器菜单未显示「全部项目」选项')
    await js(
      `[...document.querySelectorAll('.project-focus-menu [role="menuitemradio"]')].find(node => node.checkVisibility() && node.textContent.includes('全部项目')).click()`,
    )
    const allProjectsReady = await pollRenderer<boolean>(win, {
      probe: `document.querySelector('.project-selector__title')?.textContent?.trim() === '全部项目'`,
      condition: 'state === true',
      timeoutMs: 2_000,
    })
    if (!allProjectsReady.ok) throw new Error('未能切换到「全部项目」模式')
  }
  // 先切到既有项目对话并将其关闭，使 selectedSessionId 与 selectedProject() 真正归空。
  const existingSession = (await js(
    `Boolean(document.querySelector('.session-chrome [data-work-tab="session"]'))`,
  )) as boolean
  if (existingSession) {
    await clickTrustedElement(win, '.session-chrome [data-work-tab="session"]')
    await pollRenderer<boolean>(win, {
      probe: `document.querySelector('.session-chrome [data-work-tab="session"]')?.getAttribute('aria-selected') === 'true'`,
      condition: 'state === true',
      timeoutMs: 2_000,
    })
    await js(`(() => {
      for (const tab of [...document.querySelectorAll('.session-chrome .session-tab:not([data-work-tab="ssh"])')]) {
        tab.parentElement?.querySelector('.session-tab-close')?.click()
      }
    })()`)
  }
  const onlySshBefore = await pollRenderer<Record<string, unknown>>(win, {
    probe: `(() => {
      const tabs = [...document.querySelectorAll('.session-chrome .session-tab')]
      const groupLabel = document.querySelector('.session-chrome .session-tab-group')?.getAttribute('aria-label') ?? null
      return { ok: tabs.length === 1 && groupLabel === 'SSH', count: tabs.length, groupLabel }
    })()`,
    condition: 'state.ok === true',
    timeoutMs: 3_000,
  })
  if (!onlySshBefore.ok) {
    throw new Error(`清空既有项目标签后未进入仅剩 SSH 标签状态：${JSON.stringify(onlySshBefore)}`)
  }
  // 2. 在「全部项目」下新建 1 个无项目对话标签并切回 SSH，构造「无项目对话 + SSH」双标签状态。
  if (process.platform === 'win32') {
    await clickTrustedElement(win, '[data-window-menu-trigger="true"]')
    const newMenuReady = await pollRenderer<boolean>(win, {
      probe: `[...document.querySelectorAll('[role="menuitem"]')].some(node => node.checkVisibility() && node.textContent.includes('新聊天'))`,
      condition: 'state === true',
      timeoutMs: 2_000,
    })
    if (!newMenuReady.ok) throw new Error('窗口开关菜单未显示「新聊天」入口')
    await js(
      `[...document.querySelectorAll('[role="menuitem"]')].find(node => node.checkVisibility() && node.textContent.includes('新聊天')).click()`,
    )
  } else {
    win.webContents.send('mydsh:workspace:tab-action', { action: 'new-session' })
  }
  const twoTabsReady = await pollRenderer<Record<string, unknown>>(win, {
    probe: `(() => {
      const count = document.querySelectorAll('.session-chrome .session-tab').length
      const groupLabel = document.querySelector('.session-chrome .session-tab-group')?.getAttribute('aria-label') ?? null
      const hasSession = Boolean(document.querySelector('.session-chrome [data-work-tab="session"]'))
      const hasSsh = Boolean(document.querySelector(${JSON.stringify(shellTab(tabName))}))
      return {
        ok: count === 2 && groupLabel === '无项目对话' && hasSession && hasSsh,
        count,
        groupLabel,
        hasSession,
        hasSsh,
      }
    })()`,
    condition: 'state.ok === true',
    timeoutMs: 4_000,
  })
  if (!twoTabsReady.ok) {
    throw new Error(`未能构造无项目对话与 SSH 共存的双标签状态：${JSON.stringify(twoTabsReady)}`)
  }
  await clickTrustedElement(win, shellTab(tabName))
  const sshActiveAgain = await pollRenderer<boolean>(win, {
    probe: `document.querySelector(${JSON.stringify(shellTab(tabName))})?.getAttribute('aria-selected') === 'true'`,
    condition: 'state === true',
    timeoutMs: 2_000,
  })
  if (!sshActiveAgain.ok) throw new Error('切回 SSH 标签后未能保持选中态')
  // 3. 关闭无项目对话标签，真实复现「全部项目下仅剩 1 个活跃 SSH 标签」路径。
  await js(`(() => {
    for (const tab of [...document.querySelectorAll('.session-chrome .session-tab:not([data-work-tab="ssh"])')]) {
      tab.parentElement?.querySelector('.session-tab-close')?.click()
    }
  })()`)
  const settled = await pollRenderer<Record<string, unknown>>(win, {
    probe: `(() => {
      const tabs = [...document.querySelectorAll('.session-chrome .session-tab')]
      const group = document.querySelector('.session-chrome .session-tab-group')
      const tab = document.querySelector(${JSON.stringify(shellTab(tabName))})
      return {
        ok: tabs.length === 1 && group?.getAttribute('aria-label') === 'SSH' && tab?.getAttribute('aria-selected') === 'true',
        count: tabs.length,
        groupLabel: group?.getAttribute('aria-label') ?? null,
        selected: tab?.getAttribute('aria-selected') ?? null,
      }
    })()`,
    condition: 'state.ok === true',
    timeoutMs: 3_000,
  })
  if (!settled.ok) {
    throw new Error(
      `关闭对话仅剩 SSH 标签后顶栏未保持 SSH 分组与选中态：${JSON.stringify(settled)}`,
    )
  }
  await emulateVerificationMedia(win)
  /* oxlint-disable no-await-in-loop -- 同一窗口按尺寸和主题顺序检查仅剩单个 SSH 标签时的顶栏铺满与透镜对齐。 */
  for (const [width, scheme] of [
    [1280, 'dark'],
    [1280, 'light'],
    [1800, 'dark'],
    [1800, 'light'],
  ] as const) {
    win.setSize(width, width === 1280 ? 800 : 1000)
    appearance(scheme)
    await waitForViewportSettled(win, { scheme })
    const polled = await pollRenderer<Record<string, unknown>>(win, {
      probe: `(() => {
        const chrome = document.querySelector('.session-chrome')
        const strip = document.querySelector('.session-tabs')
        const glass = document.querySelector('.session-tab-glass')
        const material = document.querySelector('.session-tab-material')
        const lens = document.querySelector('.session-tab-lens')
        const group = document.querySelector('.session-chrome .session-tab-group')
        const tab = document.querySelector(${JSON.stringify(shellTab(tabName))})
        const shell = tab?.closest('.session-tab-shell')
        if (!(chrome instanceof HTMLElement) || !(strip instanceof HTMLElement) || !(glass instanceof HTMLElement) || !(material instanceof HTMLElement) || !(lens instanceof HTMLElement) || !(group instanceof HTMLElement) || !(tab instanceof HTMLElement) || !(shell instanceof HTMLElement)) {
          return { ok: false, missing: true }
        }
        const stripStyle = getComputedStyle(strip)
        const available = strip.clientWidth - parseFloat(stripStyle.paddingLeft) - parseFloat(stripStyle.paddingRight)
        const shellRect = shell.getBoundingClientRect()
        const lensRect = lens.getBoundingClientRect()
        const border = getComputedStyle(lens)
        const materialFilter = getComputedStyle(material).filter
        const borderContinuous = ['borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth'].every(
          side => parseFloat(border[side]) > 0,
        )
        const ok =
          chrome.getAttribute('aria-hidden') === 'false' &&
          !chrome.inert &&
          group.getAttribute('aria-label') === 'SSH' &&
          document.querySelectorAll('.session-chrome .session-tab').length === 1 &&
          tab.checkVisibility() &&
          tab.getAttribute('aria-selected') === 'true' &&
          !glass.hasAttribute('data-no-selection') &&
          !glass.hasAttribute('data-no-active-tab') &&
          !lens.hidden &&
          Math.abs(shellRect.width - available) <= 2 &&
          Math.abs(lensRect.left - shellRect.left) <= 1.5 &&
          Math.abs(lensRect.width - shellRect.width) <= 1.5 &&
          borderContinuous &&
          materialFilter !== 'none' &&
          document.documentElement.scrollWidth === innerWidth
        return {
          ok,
          available,
          shellWidth: shellRect.width,
          shellLeft: shellRect.left,
          lensWidth: lensRect.width,
          lensLeft: lensRect.left,
          lensHidden: lens.hidden,
          materialFilter,
          borderContinuous,
          noSelection: glass.hasAttribute('data-no-selection'),
          noActiveTab: glass.hasAttribute('data-no-active-tab'),
        }
      })()`,
      condition: 'state.ok === true',
      timeoutMs: 3_000,
    })
    if (!polled.ok) {
      throw new Error(
        `全部项目下仅剩单个 SSH 标签时的顶栏布局或液态玻璃验收失败（${width} ${scheme}）：${JSON.stringify(polled)}`,
      )
    }
    await capture(`verify-ssh-sole-tab-${width}-${scheme}.png`)
  }
  /* oxlint-enable no-await-in-loop */
  await emulateVerificationMedia(win, [
    { name: 'forced-colors', value: 'active' },
    { name: 'prefers-reduced-motion', value: 'reduce' },
    { name: 'prefers-reduced-transparency', value: 'reduce' },
  ])
  await waitForMediaFeature(win, '(forced-colors: active)')
  const accessible = await pollRenderer<Record<string, unknown>>(win, {
    probe: `(() => {
      const material = document.querySelector('.session-tab-material')
      const lens = document.querySelector('.session-tab-lens')
      const tab = document.querySelector(${JSON.stringify(shellTab(tabName))})
      const ok =
        Boolean(material && lens && tab) &&
        tab.checkVisibility() &&
        tab.getAttribute('aria-selected') === 'true' &&
        getComputedStyle(material).filter === 'none' &&
        getComputedStyle(lens).display === 'none'
      return { ok }
    })()`,
    condition: 'state.ok === true',
    timeoutMs: 2_000,
  })
  if (!accessible.ok) {
    throw new Error(`仅剩单个 SSH 标签的无障碍降级验收失败：${JSON.stringify(accessible)}`)
  }
  await capture('verify-ssh-sole-tab-accessible.png')
  await emulateVerificationMedia(win)
  appearance('dark')
}

/** 真实表单、首次主机确认、错误认证后修复、终端输入和隐藏恢复。 */
export async function verifySshWorkspace(
  win: BrowserWindow,
  appearance: (scheme: 'light' | 'dark') => void,
  capture: (name: string) => Promise<string>,
): Promise<void> {
  const fixture = JSON.parse(readFileSync(process.env.MYDSH_SSH_FIXTURE!, 'utf8')) as {
    port: number
    password: string
  }
  const js = (source: string) => win.webContents.executeJavaScript(source)
  const wait = async (expression: string) => {
    const ready = await js(
      `(async () => { for(let i=0;i<160;i++){ if(${expression}) return true; await new Promise(r=>setTimeout(r,50)) } return false })()`,
    )
    if (!ready)
      throw new Error(
        `SSH 界面等待失败：${expression}；界面：${await js('document.body.innerText.slice(-1200)')}`,
      )
  }
  const click = (selector: string) => clickTrustedElement(win, selector)
  const button = async (text: string) => {
    await wait(
      `[...document.querySelectorAll('button')].some(el=>el.checkVisibility() && !el.disabled && el.textContent.replaceAll(' ','')===${JSON.stringify(text.replace(/\s/g, ''))})`,
    )
    await js(
      `(() => { const button=[...document.querySelectorAll('button')].find(el=>el.checkVisibility() && el.textContent.replaceAll(' ','')===${JSON.stringify(text.replace(/\s/g, ''))}); if(!button)throw Error('按钮不存在'); button.click() })()`,
    )
  }
  const fill = (name: string, value: string) =>
    js(
      `(() => { const input=document.querySelector(${JSON.stringify(`#${name}`)}); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(value)}); input.dispatchEvent(new Event('input',{bubbles:true})); input.dispatchEvent(new Event('change',{bubbles:true})); })()`,
    )
  const hostAction = async (name: string, action: string) => {
    await click(`[aria-label="全部主机"] [aria-label=${JSON.stringify(`${name} 的连接操作`)}]`)
    await wait(
      `[...document.querySelectorAll('[role="menuitem"]')].some(el=>el.checkVisibility() && el.textContent.trim()===${JSON.stringify(action)})`,
    )
    await js(
      `[...document.querySelectorAll('[role="menuitem"]')].find(el=>el.checkVisibility() && el.textContent.trim()===${JSON.stringify(action)}).click()`,
    )
  }
  const fingerprintFor = (name: string) =>
    `[...document.querySelectorAll('.connections-fingerprint')].some(node=>node.checkVisibility() && node.textContent.startsWith('SHA256:') && node.parentElement.textContent.includes(${JSON.stringify(`目标：${name} · 127.0.0.1:${fixture.port}`)}))`
  await wait(`document.querySelector('[data-view="connections"]')`)
  await click('[data-view="connections"]')
  await wait(`document.querySelector('[aria-label="新增 SSH 连接"]:not([disabled])')`)
  await click('[aria-label="新增 SSH 连接"]')
  await wait(`document.getElementById('name')`)
  await verifySshDialogLayout(win, appearance, capture)
  await fill('name', '集成验收服务器')
  await fill('host', '127.0.0.1')
  await fill('port', String(fixture.port))
  await fill('username', 'tester')
  await fill('password', '错误的测试密码')
  await fill('environment', '隔离测试')
  await button('保存连接')
  await wait(
    `document.querySelector(${JSON.stringify(hostCard('集成验收服务器'))}) && !document.querySelector('.ant-modal-wrap')?.checkVisibility()`,
  )
  const other = (await js(`window.dshDesktop.remote.call('mydshSsh/save', { request: {
    id: null, revision: null, name: '切换目标验收', host: '127.0.0.1', port: ${fixture.port}, username: 'tester',
    auth: 'password', environment: '隔离测试', projectId: null, disabled: false, password: ${JSON.stringify(fixture.password)}
  } })`)) as { id: string; revision: number }
  await click('[aria-label="刷新连接列表"]')
  await wait(`document.querySelectorAll('[aria-label="全部主机"] .ssh-host-card').length === 2`)
  await click(hostCard('切换目标验收'))
  await wait(fingerprintFor('切换目标验收'))
  await button('指纹一致，信任并继续')
  await wait(
    `document.querySelector('[data-ssh-terminal]:not([hidden]) .xterm-screen')?.textContent.includes('MyDSH SSH')`,
  )
  await click(sshHome)
  const recent = '[aria-label="最近连接"] [aria-label="连接 切换目标验收"]'
  await click(recent)
  await wait(
    `document.querySelector(${JSON.stringify(shellTab('切换目标验收'))})?.getAttribute('aria-selected')==='true'`,
  )
  await click(sshHome)
  await wait(`!document.querySelector('[aria-label="刷新连接列表"]').disabled`)
  // 先探测新目标，再切回已有终端；指纹确认仍须绑定发起请求的主机。
  await js(`(() => {
    document.querySelector(${JSON.stringify(hostCard('集成验收服务器'))}).click();
    document.querySelector(${JSON.stringify(shellTab('切换目标验收'))}).click();
  })()`)
  await wait(fingerprintFor('集成验收服务器'))
  const identity = await js(`({
    terminal: document.querySelector(${JSON.stringify(shellTab('切换目标验收'))})?.getAttribute('aria-selected')==='true',
    target: ${fingerprintFor('集成验收服务器')}
  })`)
  if (!identity.terminal || !identity.target)
    throw new Error('切换终端后，指纹确认目标未绑定发起连接：' + JSON.stringify(identity))
  await button('指纹一致，信任并继续')
  await wait(
    `document.querySelector('.app-alert--floating.app-alert--error')?.textContent.includes('authentication')`,
  )
  await click(sshHome)
  await wait(`!document.querySelector('[aria-label="刷新连接列表"]').disabled`)
  await hostAction('集成验收服务器', '编辑连接')
  await wait(`document.getElementById('password')`)
  await fill('password', fixture.password)
  await button('保存连接')
  await wait(`!document.querySelector('.ant-modal-wrap')?.checkVisibility()`)
  await wait(`!document.querySelector('[aria-label="刷新连接列表"]').disabled`)
  const images: string[] = []
  /* oxlint-disable no-await-in-loop -- 同一窗口依次验证左侧主机列表的尺寸与明暗主题。 */
  for (const [width, scheme] of [
    [1280, 'dark'],
    [1280, 'light'],
    [1800, 'dark'],
    [1800, 'light'],
  ] as const) {
    win.setSize(width, width === 1280 ? 800 : 1000)
    appearance(scheme)
    await waitForViewportSettled(win, { scheme })
    const polled = await pollRenderer<Record<string, unknown>>(win, {
      probe: `(() => {
        const panel=document.querySelector('[data-connections-workspace]'), home=document.querySelector('[aria-label="SSH 导航"] .ssh-home')
        const search=home?.querySelector('.ssh-home__search')?.getBoundingClientRect()
        const actions=home?.querySelector('.ssh-home__toolbar-actions')?.getBoundingClientRect()
        const cards=[...(home?.querySelectorAll('[aria-label="全部主机"] .ssh-host-card')??[])]
        return {
          visible: !!home?.checkVisibility(),
          toolbarInline: !!search && !!actions && Math.abs(search.top-actions.top)<6 && search.right<=actions.left,
          count: cards.length === 2,
          fits: !!home && home.scrollWidth<=home.clientWidth+1 && document.documentElement.scrollWidth===innerWidth,
          cards: cards.every(card=>getComputedStyle(card).borderTopStyle==='solid' && card.getBoundingClientRect().width>200),
          recentInMain: !!panel?.querySelector('[aria-label="最近连接"] [data-ssh-host]')
            && !home?.querySelector('[aria-label="最近连接"]'),
          navigationOpen: document.querySelector('.app-shell')?.dataset.navigationCollapsed!=='true',
          homeWidth: home?.clientWidth ?? 0,
          cardWidths: cards.map(card=>card.getBoundingClientRect().width),
        }
      })()`,
      condition: `state.visible && state.toolbarInline && state.count && state.fits && state.cards && state.recentInMain && state.navigationOpen`,
    })
    if (!polled.ok)
      throw new Error('SSH 主机列表的尺寸、卡片或描边验收失败：' + JSON.stringify(polled))
    images.push(await capture(`verify-ssh-hosts-${width}-${scheme}.png`))
  }
  /* oxlint-enable no-await-in-loop */
  await click(hostCard('集成验收服务器'))
  await wait(
    `document.querySelector('[data-ssh-terminal]:not([hidden]) .xterm-screen')?.textContent.includes('MyDSH SSH')`,
  )
  await js(`document.querySelector('[data-ssh-terminal]:not([hidden]) textarea').focus()`)
  await win.webContents.insertText('echo 确认真实终端输入')
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
  await wait(
    `document.querySelector('[data-ssh-terminal]:not([hidden]) .xterm-screen')?.textContent.includes('确认真实终端输入')`,
  )
  const id = await js(
    `document.querySelector('[data-ssh-terminal]:not([hidden])').dataset.sshTerminal`,
  )
  await click('[data-view="database"]')
  await click(sshHome)
  await wait(
    `document.querySelector('[aria-label="最近连接"]')?.checkVisibility() && !document.querySelector('[data-ssh-terminal]:not([hidden])')`,
  )
  await click(shellTab('集成验收服务器'))
  await wait(
    `document.querySelector('[data-ssh-terminal]:not([hidden])')?.dataset.sshTerminal===${JSON.stringify(id)}`,
  )
  await click('[data-view="conversation"]')
  await click(shellTab('集成验收服务器'))
  await wait(
    `document.querySelector('[data-ssh-terminal]:not([hidden])')?.dataset.sshTerminal===${JSON.stringify(id)}`,
  )
  await js(
    `(() => { const link=document.createElement('a'); link.href='mailto:review@example.invalid'; document.body.append(link); link.click(); link.remove() })()`,
  )
  await js(`document.querySelector('[data-ssh-terminal]:not([hidden]) textarea').focus()`)
  await win.webContents.insertText('取消导航后仍有远程输出')
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
  await wait(
    `document.querySelector('[data-ssh-terminal]:not([hidden]) .xterm-screen')?.textContent.includes('取消导航后仍有远程输出')`,
  )
  /* oxlint-disable no-await-in-loop -- 同一真实窗口按顺序验证尺寸、主题及无障碍状态。 */
  for (const [width, scheme] of [
    [1280, 'dark'],
    [1280, 'light'],
    [1800, 'dark'],
    [1800, 'light'],
  ] as const) {
    win.setSize(width, width === 1280 ? 800 : 1000)
    appearance(scheme)
    await waitForViewportSettled(win, { scheme })
    const layout = await pollRenderer<Record<string, unknown>>(win, {
      probe: `(() => {
        const terminal=document.querySelector('[data-ssh-terminal]:not([hidden])'), panel=terminal?.closest('.work-tab-panel'), tab=document.querySelector(${JSON.stringify(shellTab('集成验收服务器'))}), bounds=panel?.getBoundingClientRect()
        const ok = Boolean(bounds && panel && terminal && tab) && bounds.width>450 && bounds.height>500 && panel.scrollWidth<=panel.clientWidth+1 && terminal.clientHeight>300 && tab.checkVisibility() && tab.getAttribute('aria-selected')==='true' && document.querySelector('.app-shell')?.dataset.navigationCollapsed!=='true' && !panel.querySelector('[role="tablist"], .ssh-host-card') && document.documentElement.scrollWidth===innerWidth
        return { ok, bounds: bounds?.toJSON() ?? null, terminalHeight: terminal?.clientHeight ?? 0, innerWidth }
      })()`,
      condition: 'state.ok === true',
    })
    if (!layout.ok)
      throw new Error(`SSH 界面布局、描边或终端区域验收失败：${JSON.stringify(layout)}`)
    images.push(await capture(`verify-ssh-${width}-${scheme}.png`))
  }
  await wait(
    `document.querySelector('[data-ssh-terminal]:not([hidden]) .xterm-screen')?.textContent.includes('列')`,
  )
  await emulateVerificationMedia(win, [
    { name: 'forced-colors', value: 'active' },
    { name: 'prefers-reduced-motion', value: 'reduce' },
    { name: 'prefers-reduced-transparency', value: 'reduce' },
  ])
  await waitForMediaFeature(win, '(forced-colors: active)')
  await wait(
    `document.querySelector('[data-ssh-terminal]:not([hidden])')?.dataset.sshTerminal===${JSON.stringify(id)}`,
  )
  await capture('verify-ssh-accessible.png')
  await emulateVerificationMedia(win)
  console.log('MYDSH_SSH_VISUAL_READY ' + JSON.stringify(images))
  // 仅诊断运行可短暂停留供人工查看临时截图；目录由既有运行器 finally 清理。
  if (process.env.MYDSH_SSH_VISUAL_PAUSE === '1')
    await new Promise(resolve => setTimeout(resolve, 30_000))
  await click('[aria-label="关闭 SSH 终端 集成验收服务器"]')
  await wait(`!document.querySelector('[data-ssh-terminal=${JSON.stringify(id)}]')`)
  await wait(`!document.querySelector('[aria-label="关闭 SSH 终端 切换目标验收"]').disabled`)
  await click('[aria-label="关闭 SSH 终端 切换目标验收"]')
  await wait(`!document.querySelector('[data-ssh-terminal]')`)
  await click(sshHome)
  await wait(`document.querySelector('[aria-label="刷新连接列表"]')?.disabled === false`)
  await hostAction('集成验收服务器', '删除连接')
  await wait(
    `[...document.querySelectorAll('.ant-modal-confirm-btns')].some(el=>el.checkVisibility())`,
  )
  await js(
    `[...document.querySelectorAll('.ant-modal-confirm-btns .ant-btn-primary')].find(el=>el.checkVisibility()).click()`,
  )
  await wait(`!document.querySelector(${JSON.stringify(hostCard('集成验收服务器'))})`)
  await wait(
    `[...document.querySelectorAll('.ant-modal-confirm')].every(el=>!el.checkVisibility()) && !document.querySelector('[aria-label="刷新连接列表"]').disabled`,
  )
  await hostAction('切换目标验收', '删除连接')
  await wait(
    `[...document.querySelectorAll('.ant-modal-confirm-btns')].some(el=>el.checkVisibility())`,
  )
  await js(
    `[...document.querySelectorAll('.ant-modal-confirm-btns .ant-btn-primary')].find(el=>el.checkVisibility()).click()`,
  )
  await wait(`!document.querySelector('[data-ssh-host=${JSON.stringify(other.id)}]')`)
  await wait(
    `[...document.querySelectorAll('.ant-modal-wrap')].every(element=>!element.checkVisibility()) && !document.querySelector('[aria-label="新增 SSH 连接"]').disabled`,
  )
  // 带着一个仍活动的通道退出，服务端在父验收脚本中确认连接归零。
  await click('[aria-label="新增 SSH 连接"]')
  await wait(`document.getElementById('name')`)
  await fill('name', '退出清理验收')
  await fill('host', '127.0.0.1')
  await fill('port', String(fixture.port))
  await fill('username', 'tester')
  await fill('password', fixture.password)
  await button('保存连接')
  await wait(
    `document.querySelector(${JSON.stringify(hostCard('退出清理验收'))}) && !document.querySelector('.ant-modal-wrap')?.checkVisibility()`,
  )
  await click(hostCard('退出清理验收'))
  await wait(fingerprintFor('退出清理验收'))
  await button('指纹一致，信任并继续')
  await wait(
    `document.querySelector('[data-ssh-terminal]:not([hidden]) .xterm-screen')?.textContent.includes('MyDSH SSH')`,
  )
  await verifySoleSshTopbar(win, appearance, capture, '退出清理验收')
  const keyPath = join(app.getPath('userData'), 'connection-secrets', 'secret.key')
  const keyStat = lstatSync(keyPath)
  const keyText = readFileSync(keyPath, 'utf8').trim()
  if (
    keyStat.isSymbolicLink() ||
    !keyStat.isFile() ||
    (process.platform !== 'win32' && (keyStat.mode & 0o777) !== 0o600) ||
    !/^[A-Za-z0-9_-]{43}$/u.test(keyText)
  ) {
    throw new Error('SSH 本地主密钥文件缺失或权限无效')
  }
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
