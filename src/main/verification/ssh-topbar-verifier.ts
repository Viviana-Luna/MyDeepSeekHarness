/**
 * 主进程 SSH 弹窗与单 SSH 顶栏专项验收辅助模块：被 `ssh-verifier.ts` 调用，
 * 负责核实新增 SSH 连接弹窗的多主题尺寸与无障碍降级，以及 Work 空间关闭对话后仅剩单个 SSH 标签时的
 * 顶栏铺满、透镜对齐和无障碍降级行为。不持有持久资源，退出前重置媒体仿真与深色外观。
 */
import type { BrowserWindow } from 'electron'
import { clickTrustedElement, emulateVerificationMedia } from './desktop-verifier.ts'
import { pollRenderer, waitForMediaFeature, waitForViewportSettled } from './verification-wait.ts'

const SSH_VIEWPORTS = [
  [1280, 'dark'],
  [1280, 'light'],
  [1800, 'dark'],
  [1800, 'light'],
] as const

/** 构造顶栏中指定 SSH 标签的选择器。 */
export function sshShellTabSelector(name: string): string {
  return `.session-chrome [data-work-tab="ssh"][aria-label=${JSON.stringify(name)}]`
}

/**
 * 在 1280/1800 明暗主题及无障碍降级模式下验收新增 SSH 连接弹窗的尺寸、两列字段与边框连续性。
 */
export async function verifySshDialogLayout(
  win: BrowserWindow,
  appearance: (scheme: 'light' | 'dark') => void,
  capture: (name: string) => Promise<string>,
): Promise<void> {
  await emulateVerificationMedia(win)
  /* oxlint-disable no-await-in-loop -- 同一窗口按尺寸与主题顺序验收连接表单弹窗。 */
  for (const [width, scheme] of SSH_VIEWPORTS) {
    win.setSize(width, width === 1280 ? 800 : 1000)
    appearance(scheme)
    await waitForViewportSettled(win, { scheme })
    const valid = await pollRenderer<Record<string, unknown>>(win, {
      probe: `(() => {
        const modal = document.querySelector('.ssh-connection-modal__container')
        const body = document.querySelector('.ssh-connection-modal__body')
        const footer = document.querySelector('.ssh-connection-modal__footer')
        const name = document.getElementById('name')
        const environment = document.getElementById('environment')
        if (!modal || !body || !footer || !name || !environment) return { ok: false, missing: true }
        const box = modal.getBoundingClientRect()
        const end = footer.getBoundingClientRect()
        const style = getComputedStyle(modal)
        const ok =
          box.top >= 0 &&
          box.bottom <= innerHeight &&
          end.bottom <= innerHeight &&
          body.scrollHeight <= body.clientHeight + 1 &&
          body.scrollWidth <= body.clientWidth + 1 &&
          Math.abs(name.getBoundingClientRect().top - environment.getBoundingClientRect().top) < 1 &&
          style.borderTopStyle === 'solid' &&
          Number.parseFloat(style.borderTopLeftRadius) > 0
        return {
          ok,
          box: box.toJSON(),
          footerBottom: end.bottom,
          innerHeight,
          bodyScroll: {
            sw: body.scrollWidth,
            cw: body.clientWidth,
            sh: body.scrollHeight,
            ch: body.clientHeight,
          },
          borderTopStyle: style.borderTopStyle,
          radius: style.borderTopLeftRadius,
        }
      })()`,
      condition: 'state.ok === true',
    })
    if (!valid.ok) {
      throw new Error(`SSH 连接弹窗的尺寸、字段布局或描边验收失败：${JSON.stringify(valid)}`)
    }
    await capture(`verify-ssh-dialog-${String(width)}-${scheme}.png`)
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
      const icon = document.querySelector('.ssh-dialog-title__icon')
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

async function switchProjectSelectorToWork(win: BrowserWindow): Promise<void> {
  const js = (source: string) => win.webContents.executeJavaScript(source)
  const currentTitle = (await js(
    `document.querySelector('.project-selector__title')?.textContent?.trim() ?? ''`,
  )) as string
  if (currentTitle === 'Work') return
  await clickTrustedElement(win, '.project-selector')
  const menuReady = await pollRenderer<boolean>(win, {
    probe: `[...document.querySelectorAll('.project-focus-menu [role="menuitemradio"]')].some(node => node.checkVisibility() && node.querySelector('strong')?.textContent?.trim() === 'Work')`,
    condition: 'state === true',
    timeoutMs: 2_000,
  })
  if (!menuReady.ok) throw new Error('工作区菜单未显示「Work」选项')
  await js(
    `[...document.querySelectorAll('.project-focus-menu [role="menuitemradio"]')].find(node => node.checkVisibility() && node.querySelector('strong')?.textContent?.trim() === 'Work')?.click()`,
  )
  const switched = await pollRenderer<boolean>(win, {
    probe: `document.querySelector('.project-selector__title')?.textContent?.trim() === 'Work'`,
    condition: 'state === true',
    timeoutMs: 2_000,
  })
  if (!switched.ok) throw new Error('未能切换到「Work」对话')
}

async function prepareWorkSpaceSoleSshState(win: BrowserWindow, tabName: string): Promise<void> {
  const js = (source: string) => win.webContents.executeJavaScript(source)
  await switchProjectSelectorToWork(win)
  const closeNonSshTabs = `(() => {
    for (const tab of [...document.querySelectorAll('.session-chrome .session-tab:not([data-work-tab="ssh"])')]) {
      tab.parentElement?.querySelector('.session-tab-close')?.click()
    }
  })()`
  await js(closeNonSshTabs)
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
    throw new Error(
      `清空既有非 SSH 标签后未进入仅剩 SSH 标签状态：${JSON.stringify(onlySshBefore)}`,
    )
  }
  // 在 Work 空间新建对话标签再切回 SSH 并关闭对话，真实复现退回到单 SSH 标签的顶栏路径。
  win.webContents.send('mydsh:workspace:tab-action', { action: 'new-session' })
  const twoTabsReady = await pollRenderer<Record<string, unknown>>(win, {
    probe: `(() => {
      const count = document.querySelectorAll('.session-chrome .session-tab').length
      const groupLabel = document.querySelector('.session-chrome .session-tab-group')?.getAttribute('aria-label') ?? null
      const hasSession = Boolean(document.querySelector('.session-chrome [data-work-tab="session"]'))
      const hasSsh = Boolean(document.querySelector(${JSON.stringify(sshShellTabSelector(tabName))}))
      return { ok: count === 2 && groupLabel === 'Work' && hasSession && hasSsh, count, groupLabel, hasSession, hasSsh }
    })()`,
    condition: 'state.ok === true',
    timeoutMs: 4_000,
  })
  if (!twoTabsReady.ok) {
    throw new Error(`未能构造 Work 对话与 SSH 共存的双标签状态：${JSON.stringify(twoTabsReady)}`)
  }
  await clickTrustedElement(win, sshShellTabSelector(tabName))
  const sshSelected = await pollRenderer<boolean>(win, {
    probe: `document.querySelector(${JSON.stringify(sshShellTabSelector(tabName))})?.getAttribute('aria-selected') === 'true'`,
    condition: 'state === true',
    timeoutMs: 2_000,
  })
  if (!sshSelected.ok) throw new Error('切回 SSH 标签后未能保持选中态')
  await js(closeNonSshTabs)
  const settled = await pollRenderer<Record<string, unknown>>(win, {
    probe: `(() => {
      const tabs = [...document.querySelectorAll('.session-chrome .session-tab')]
      const group = document.querySelector('.session-chrome .session-tab-group')
      const tab = document.querySelector(${JSON.stringify(sshShellTabSelector(tabName))})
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
}

function buildSoleSshTopbarProbe(targetSelector: string): string {
  return `(() => {
    const chrome = document.querySelector('.session-chrome')
    const strip = document.querySelector('.session-tabs')
    const glass = document.querySelector('.session-tab-glass')
    const material = document.querySelector('.session-tab-material')
    const lens = document.querySelector('.session-tab-lens')
    const group = document.querySelector('.session-chrome .session-tab-group')
    const tab = document.querySelector(${JSON.stringify(targetSelector)})
    const shell = tab?.closest('.session-tab-shell')
    if (!(chrome instanceof HTMLElement) || !(strip instanceof HTMLElement) || !(glass instanceof HTMLElement) || !(material instanceof HTMLElement) || !(lens instanceof HTMLElement) || !(group instanceof HTMLElement) || !(tab instanceof HTMLElement) || !(shell instanceof HTMLElement)) {
      return { ok: false, missing: true }
    }
    const stripStyle = getComputedStyle(strip)
    const available = strip.clientWidth - Number.parseFloat(stripStyle.paddingLeft) - Number.parseFloat(stripStyle.paddingRight)
    const shellRect = shell.getBoundingClientRect()
    const lensRect = lens.getBoundingClientRect()
    const border = getComputedStyle(lens)
    const materialFilter = getComputedStyle(material).filter
    const borderContinuous = ['borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth'].every(
      side => Number.parseFloat(border[side]) > 0,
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
  })()`
}

async function verifySoleSshAccessible(
  win: BrowserWindow,
  targetSelector: string,
  capture: (name: string) => Promise<string>,
): Promise<void> {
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
      const tab = document.querySelector(${JSON.stringify(targetSelector)})
      return {
        ok:
          Boolean(material && lens && tab) &&
          tab.checkVisibility() &&
          tab.getAttribute('aria-selected') === 'true' &&
          getComputedStyle(material).filter === 'none' &&
          getComputedStyle(lens).display === 'none',
      }
    })()`,
    condition: 'state.ok === true',
    timeoutMs: 2_000,
  })
  if (!accessible.ok) {
    throw new Error(`仅剩单个 SSH 标签的无障碍降级验收失败：${JSON.stringify(accessible)}`)
  }
  await capture('verify-ssh-sole-tab-accessible.png')
}

/**
 * 验收 Work 空间关闭全部会话标签、仅剩单个活跃 SSH 标签时的顶栏通栏宽度、液态透镜对齐及无障碍降级。
 */
export async function verifySoleSshTopbar(
  win: BrowserWindow,
  appearance: (scheme: 'light' | 'dark') => void,
  capture: (name: string) => Promise<string>,
  tabName: string,
): Promise<void> {
  await prepareWorkSpaceSoleSshState(win, tabName)
  await emulateVerificationMedia(win)
  const targetSelector = sshShellTabSelector(tabName)
  const topbarProbe = buildSoleSshTopbarProbe(targetSelector)
  /* oxlint-disable no-await-in-loop -- 同一窗口按尺寸与主题顺序验收单 SSH 顶栏铺满与透镜对齐。 */
  for (const [width, scheme] of SSH_VIEWPORTS) {
    win.setSize(width, width === 1280 ? 800 : 1000)
    appearance(scheme)
    await waitForViewportSettled(win, { scheme })
    const polled = await pollRenderer<Record<string, unknown>>(win, {
      probe: topbarProbe,
      condition: 'state.ok === true',
      timeoutMs: 3_000,
    })
    if (!polled.ok) {
      throw new Error(
        `Work 空间关闭对话仅剩单个 SSH 标签时的顶栏布局或液态玻璃验收失败（${String(width)} ${scheme}）：${JSON.stringify(polled)}`,
      )
    }
    await capture(`verify-ssh-sole-tab-${String(width)}-${scheme}.png`)
  }
  /* oxlint-enable no-await-in-loop */
  await verifySoleSshAccessible(win, targetSelector, capture)
  await emulateVerificationMedia(win)
  appearance('dark')
}
