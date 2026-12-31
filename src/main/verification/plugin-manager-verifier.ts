/**
 * 主进程插件管理中心验收器：在隔离目录构建最小前端插件包，通过真实安装服务与界面
 * 验证失败安装重试、成功安装生效、多尺寸明暗主题网格布局、无障碍降级、筛选与配置详情、
 * 启停与卸载取消/确认以及 Skills/MCP 二级栏目。
 * 退出时恢复导航展开态、重置媒体仿真与窗口尺寸，并确保验收插件已卸载干净。
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { BrowserWindow } from 'electron'
import { clickTrustedElement, emulateVerificationMedia } from './desktop-verifier.ts'
import { pollRenderer, waitForMediaFeature, waitForViewportSettled } from './verification-wait.ts'

interface PluginManagerDriver {
  readonly win: BrowserWindow
  wait(expression: string): Promise<void>
  click(selector: string): Promise<void>
  fillPackagePath(value: string): Promise<void>
}

const PLUGIN_VIEWPORTS = [
  { width: 1280, height: 800, scheme: 'dark' as const },
  { width: 1280, height: 800, scheme: 'light' as const },
  { width: 1800, height: 1000, scheme: 'dark' as const },
  { width: 1800, height: 1000, scheme: 'light' as const },
] as const

const FIXTURE_PLUGIN_ID = 'verify-plugin-manager'

const FIXTURE_ENTRY_CODE =
  "window.__MYDSH_PLUGINS__.define('verify-plugin-manager', (require, module) => { module.exports = { apply(ctx) { ctx.effect(() => { document.documentElement.dataset.pluginManagerFixture = 'active'; return () => { delete document.documentElement.dataset.pluginManagerFixture } }) } } })"

function createPluginDriver(win: BrowserWindow): PluginManagerDriver {
  const wait = async (expression: string): Promise<void> => {
    const result = await pollRenderer<boolean>(win, {
      probe: `Boolean(${expression})`,
      condition: 'state === true',
      timeoutMs: 5_000,
      intervalMs: 50,
    })
    if (!result.ok) {
      throw new Error(`插件管理验收超时：${expression}`)
    }
  }
  const click = (selector: string) => clickTrustedElement(win, selector)
  const fillPackagePath = async (value: string): Promise<void> => {
    await win.webContents.executeJavaScript(`(() => {
      const input = document.getElementById('plugin-package-path')
      if (!(input instanceof HTMLInputElement)) return
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(input, ${JSON.stringify(value)})
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new Event('change', { bubbles: true }))
    })()`)
  }
  return { win, wait, click, fillPackagePath }
}

async function preparePluginPackageFixture(directory: string): Promise<string> {
  const source = join(directory, 'sample')
  await mkdir(source, { recursive: true })
  await writeFile(
    join(source, 'mydsh.plugin.json'),
    JSON.stringify({
      id: FIXTURE_PLUGIN_ID,
      name: '插件管理验收',
      version: '1.0.0',
      apiVersion: 1,
      frontend: 'index.js',
    }),
  )
  await writeFile(join(source, 'index.js'), FIXTURE_ENTRY_CODE)
  return source
}

async function verifyInstallRetryAndActivation(
  driver: PluginManagerDriver,
  directory: string,
  source: string,
): Promise<void> {
  await driver.click('[data-view="plugins"]')
  await driver.wait(
    `document.querySelector('[aria-label="配置 终端"]') && !document.querySelector('[aria-label="刷新插件"]').disabled`,
  )
  await driver.click('.plugin-manager__actions button:not([aria-label])')
  await driver.wait(`document.querySelector('[role="dialog"] #plugin-package-path')`)
  await driver.fillPackagePath(join(directory, 'missing'))
  await driver.wait(`!document.querySelector('.ant-modal-footer .ant-btn-primary').disabled`)
  await driver.click('.ant-modal-footer .ant-btn-primary')
  await driver.wait(`document.querySelector('.plugin-install [role="alert"]')`)
  await driver.wait(`!document.querySelector('.ant-modal-footer .ant-btn-primary').disabled`)
  await driver.fillPackagePath(source)
  await driver.click('.ant-modal-footer .ant-btn-primary')
  await driver.wait(
    `document.documentElement.dataset.pluginManagerFixture === 'active' && document.querySelector('[aria-label="启用 插件管理验收"]')`,
  )
}

async function verifyGridLayoutsAndAccessibility(
  win: BrowserWindow,
  appearance: (scheme: 'light' | 'dark') => void,
  capture: (name: string) => Promise<void>,
): Promise<void> {
  /* oxlint-disable no-await-in-loop -- 同一窗口按尺寸与明暗主题串行校验插件列表排版。 */
  for (const sample of PLUGIN_VIEWPORTS) {
    win.setSize(sample.width, sample.height)
    appearance(sample.scheme)
    await waitForViewportSettled(win, { scheme: sample.scheme })
    const polled = await pollRenderer<Record<string, boolean>>(win, {
      probe: `(() => {
        const page = document.querySelector('.plugin-manager--standalone')
        if (!page) return { mounted: false }
        const bounds = page.getBoundingClientRect()
        const rows = [...page.querySelectorAll('.plugin-manager__row')]
        const icons = rows.map(row => row.querySelector('.plugin-manager__icon').getBoundingClientRect())
        // 内置 6 项（含 ChatGPT 订阅与 ACP 外部代理）加验收插件 1 项；扩展配置区行数动态变化不计入。
        const builtin = page.querySelector('[aria-label="内置插件"]')
        const cards = [...(builtin?.querySelectorAll('.plugin-manager__row') ?? [])]
        if (cards.length < 2) return { cardsMounted: false }
        const first = cards[0].getBoundingClientRect()
        const second = cards[1].getBoundingClientRect()
        return {
          rows: rows.filter(row => !row.closest('[aria-label="扩展配置"]')).length === 7,
          grid:
            Math.abs(first.top - second.top) < 1 &&
            second.left > first.right &&
            icons.every(icon => Math.abs(icon.width - 48) < 1),
          visible: bounds.right <= innerWidth && bounds.bottom <= innerHeight && bounds.width > 800,
          noOverflow:
            page.scrollWidth <= page.clientWidth + 1 &&
            document.documentElement.scrollWidth === innerWidth,
          navigation: document.querySelector('[data-view="plugins"]').getAttribute('aria-current') === 'page',
          sidebarExpanded: !document.querySelector('.app-shell').hasAttribute('data-navigation-collapsed'),
          sidebarPlugins:
            document.querySelectorAll('.plugins-navigation [aria-label="内置插件列表"] .plugins-nav__item').length === 6 &&
            Boolean(
              document.querySelector(
                '.plugins-navigation [aria-label="已安装插件列表"] [data-sidebar-plugin-key="plugin:verify-plugin-manager"]',
              ),
            ),
          // 隐藏会话标签仍保留输入区 DOM，只检查是否均不可见。
          noComposer: ![...document.querySelectorAll('.main-island .composer-dock')].some(dock =>
            dock.checkVisibility(),
          ),
          noSelectedChat: !document.querySelector('.session-tab[aria-selected="true"]'),
        }
      })()`,
      condition: 'Object.values(state).every(value => value === true)',
    })
    console.log('desktop-shell-verify-local: plugin-manager', {
      width: sample.width,
      scheme: sample.scheme,
      ...polled.value,
    })
    if (!polled.ok) {
      throw new Error(
        `插件管理布局或导航验收失败：${JSON.stringify({ width: sample.width, scheme: sample.scheme, polled })}`,
      )
    }
    await capture(`verify-plugin-manager-${String(sample.width)}-${sample.scheme}.png`)
  }
  /* oxlint-enable no-await-in-loop */
  await emulateVerificationMedia(win, [
    { name: 'forced-colors', value: 'active' },
    { name: 'prefers-reduced-motion', value: 'reduce' },
  ])
  await waitForMediaFeature(win, '(forced-colors: active)')
  await capture('verify-plugin-manager-accessible.png')
  await emulateVerificationMedia(win, [])
}

async function verifyFiltersConfigurationAndLifecycle(
  driver: PluginManagerDriver,
  capture: (name: string) => Promise<void>,
): Promise<void> {
  await driver.click('.plugin-manager__filters button:nth-child(2)')
  await driver.wait(
    `!document.querySelector('[aria-label="已安装插件"]') && document.querySelector('[aria-label="配置 终端"]')`,
  )
  await driver.click('.plugin-manager__filters button:nth-child(3)')
  await driver.wait(
    `!document.querySelector('[aria-label="内置插件"]') && document.querySelector('[aria-label="查看 插件管理验收"]')`,
  )
  await driver.click('.plugin-manager__filters button:first-child')
  await driver.click('.plugins-navigation [data-sidebar-plugin-key="config:shell"]')
  await driver.wait(
    `document.getElementById('plugin-shell-timeoutMs') && !document.getElementById('plugin-shell-timeoutMs').disabled && document.querySelector('.plugins-navigation [data-sidebar-plugin-key="config:shell"]')?.getAttribute('aria-current') === 'page'`,
  )
  await capture('verify-plugin-configuration.png')
  await driver.click('.plugins-navigation [data-sidebar-plugin-key="all"]')
  await driver.wait(`Boolean(document.querySelector('[aria-label="配置 ChatGPT 订阅"]'))`)
  await driver.click('[aria-label="配置 ChatGPT 订阅"]')
  await driver.wait(
    `document.querySelector('.chatgpt-hero-card')?.checkVisibility() === true && !document.querySelector('.chatgpt-hero-card')?.textContent?.includes('读取中') && document.querySelectorAll('.plugin-manager h2').length === 1 && document.querySelector('.plugin-manager__header h2')?.textContent === 'ChatGPT 订阅'`,
  )
  await capture('verify-plugin-chatgpt.png')
  await driver.click('.plugin-manager__back')
  await driver.wait(`Boolean(document.querySelector('[aria-label="配置 终端"]'))`)
  await verifyPluginToggleAndUninstall(driver)
}

async function verifyPluginToggleAndUninstall(driver: PluginManagerDriver): Promise<void> {
  await driver.click('[aria-label="启用 插件管理验收"]')
  await driver.wait(
    `!document.documentElement.dataset.pluginManagerFixture && document.querySelector('[aria-label="启用 插件管理验收"]').getAttribute('aria-checked') === 'false'`,
  )
  await driver.click('[aria-label="启用 插件管理验收"]')
  await driver.wait(
    `document.documentElement.dataset.pluginManagerFixture === 'active' && !document.querySelector('[aria-label="启用 插件管理验收"]').disabled`,
  )
  await driver.click('[aria-label="查看 插件管理验收"]')
  await driver.click('.plugin-manager__detail [data-variant="danger"]')
  await driver.wait(`document.querySelector('.ant-modal-footer .ant-btn-primary')`)
  await driver.click('.ant-modal-footer .ant-btn:not(.ant-btn-primary)')
  await driver.wait(
    `[...document.querySelectorAll('.ant-modal-wrap')].every(node => !node.checkVisibility())`,
  )
  const stillActive = (await driver.win.webContents.executeJavaScript(
    `document.documentElement.dataset.pluginManagerFixture === 'active'`,
  )) as boolean
  if (!stillActive) {
    throw new Error('取消卸载后插件被移除')
  }
  await driver.click('.plugin-manager__detail [data-variant="danger"]')
  await driver.click('.ant-modal-footer .ant-btn-primary')
  await driver.wait(
    `!document.documentElement.dataset.pluginManagerFixture && !document.querySelector('[aria-label="查看 插件管理验收"]') && Boolean(document.querySelector('[aria-label="配置 终端"]'))`,
  )
  await driver.wait(
    `[...document.querySelectorAll('.ant-modal-wrap')].every(node => !node.checkVisibility())`,
  )
  console.log('desktop-shell-verify-local: plugin-manager-lifecycle', {
    failedInstallRetried: true,
    installed: true,
    disabled: true,
    enabled: true,
    canceledUninstall: true,
    uninstalled: true,
  })
}

async function verifySkillsAndMcpSections(
  driver: PluginManagerDriver,
  capture: (name: string) => Promise<void>,
): Promise<void> {
  await driver.click('.plugins-navigation [data-plugin-section="skills"]')
  await driver.wait(
    `document.querySelector('.skills-manager h2')?.textContent === 'Skills 技能管理' && document.querySelectorAll('.skills-manager__item').length > 0 && !document.querySelector('.skills-manager__detail')`,
  )
  await capture('verify-plugin-skills.png')
  await driver.click('.skills-manager__item [data-skill-detail-key]')
  await driver.wait(
    `Boolean(document.querySelector('.skills-manager__detail .skills-manager__rendered')) && document.querySelector('.skills-manager__detail').scrollWidth <= document.querySelector('.skills-manager__detail').clientWidth + 1`,
  )
  await capture('verify-plugin-skills-detail.png')
  await driver.click('.skills-manager__detail .plugin-manager__back')
  await driver.wait(
    `document.querySelectorAll('.skills-manager__item').length > 0 && !document.querySelector('.skills-manager__detail')`,
  )
  await driver.click('.plugins-navigation [data-plugin-section="mcp"]')
  await driver.wait(
    `document.querySelector('.mcp-manager h2')?.textContent === 'MCP 服务管理' && Boolean(document.querySelector('.mcp-manager__compat-hint'))`,
  )
  await capture('verify-plugin-mcp.png')
  await driver.click('.plugins-navigation [data-plugin-section="plugins"]')
  await driver.wait(`Boolean(document.querySelector('[aria-label="配置 终端"]'))`)
  await driver.click('[data-view="conversation"]')
  await driver.wait(
    `document.querySelector('[data-view="conversation"]').getAttribute('aria-current') === 'page' && !document.querySelector('.app-shell').hasAttribute('data-navigation-collapsed')`,
  )
}

async function logPluginFailureAndCapture(
  win: BrowserWindow,
  capture: (name: string) => Promise<void>,
  error: unknown,
): Promise<void> {
  const diagnostics = await win.webContents.executeJavaScript(`(() => {
    const okButton = document.querySelector('.ant-modal-footer .ant-btn-primary')
    const modal = okButton?.closest('.ant-modal')
    return {
      text: document.querySelector('.plugin-manager')?.textContent,
      dialogs: [...document.querySelectorAll('.ant-modal-wrap')].map(node => ({
        visible: node.checkVisibility(),
        text: node.textContent,
      })),
      inputValue: document.getElementById('plugin-package-path')?.value ?? null,
      okButton:
        okButton instanceof HTMLButtonElement
          ? {
              disabled: okButton.disabled,
              loading: okButton.classList.contains('ant-btn-loading'),
              modalClass: modal?.className ?? null,
              modalOpacity: modal instanceof HTMLElement ? getComputedStyle(modal).opacity : null,
            }
          : null,
      alert: document.querySelector('.plugin-install [role="alert"]')?.textContent ?? null,
      active: document.querySelector('[data-view][aria-current]')?.getAttribute('data-view'),
      nav: document.querySelector('.app-shell')?.getAttribute('data-navigation-collapsed'),
    }
  })()`)
  console.log('desktop-shell-verify-local: plugin-manager-failure', error, diagnostics)
  await capture('verify-plugin-manager-failure.png')
}

async function restorePluginManagerState(
  driver: PluginManagerDriver,
  expandedNavigationForVerify: boolean,
): Promise<void> {
  if (expandedNavigationForVerify) {
    await driver.click('.panel-divider--navigation .panel-divider__capsule').catch(() => undefined)
    await driver
      .wait(`document.querySelector('.app-shell').hasAttribute('data-navigation-collapsed')`)
      .catch(() => undefined)
  }
  await emulateVerificationMedia(driver.win, [])
  await driver.win.webContents.executeJavaScript(`(async () => {
    const plugins = await window.dshDesktop.host.call('mydshPlugins.list', {})
    if (plugins.some(plugin => plugin.id === ${JSON.stringify(FIXTURE_PLUGIN_ID)})) {
      await window.dshDesktop.host.call('mydshPlugins.uninstall', { id: ${JSON.stringify(FIXTURE_PLUGIN_ID)} })
    }
  })()`)
  driver.win.setSize(1280, 800)
  await waitForViewportSettled(driver.win)
}

/**
 * 通过真实渲染进程与插件安装服务验收插件生命周期、布局、配置页及 Skills/MCP 栏目。
 * 仅读写传入的隔离临时目录，不触碰真实用户插件目录，退出时确保测试插件被彻底卸载。
 */
export async function verifyPluginManager(
  win: BrowserWindow,
  directory: string,
  appearance: (scheme: 'light' | 'dark') => void,
  capture: (name: string) => Promise<void>,
): Promise<void> {
  const driver = createPluginDriver(win)
  const source = await preparePluginPackageFixture(directory)
  const navigationCollapsed = (await win.webContents.executeJavaScript(
    `document.querySelector('.app-shell').hasAttribute('data-navigation-collapsed')`,
  )) as boolean
  let expandedNavigationForVerify = false
  try {
    if (navigationCollapsed) {
      await driver.click('.panel-divider--navigation .panel-divider__capsule')
      await driver.wait(
        `!document.querySelector('.app-shell').hasAttribute('data-navigation-collapsed')`,
      )
      expandedNavigationForVerify = true
    }
    await verifyInstallRetryAndActivation(driver, directory, source)
    await verifyGridLayoutsAndAccessibility(win, appearance, capture)
    await verifyFiltersConfigurationAndLifecycle(driver, capture)
    await verifySkillsAndMcpSections(driver, capture)
    if (expandedNavigationForVerify) {
      await driver.click('.panel-divider--navigation .panel-divider__capsule')
      await driver.wait(
        `document.querySelector('.app-shell').hasAttribute('data-navigation-collapsed')`,
      )
      expandedNavigationForVerify = false
    }
  } catch (error) {
    await logPluginFailureAndCapture(win, capture, error)
    throw error
  } finally {
    await restorePluginManagerState(driver, expandedNavigationForVerify)
  }
}
