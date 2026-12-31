/**
 * 主进程工作台多标签验收共享驱动：提供统一的页面脚本求值、条件等待、受信任点击、
 * 表单输入、键盘分屏、右键整组关闭、原生指针拖拽及侧栏不变性断言，供拆分后的各阶段验收器复用。
 * 不持有独立系统资源，仅操作调用方传入的隔离验收窗口。
 */
import type { BrowserWindow } from 'electron'
import type { DesktopSessionFrame } from '../../shared/session-live.ts'
import { clickTrustedElement } from './desktop-verifier.ts'
import { pollRenderer } from './verification-wait.ts'

/** 多标签工作台全流程验收所需的宿主窗口与回调集合。 */
export interface WorkspaceTabsContext {
  readonly win: BrowserWindow
  readonly appearance: (scheme: 'light' | 'dark') => void
  readonly capture: (name: string) => Promise<string>
  readonly emit: (frame: DesktopSessionFrame) => void
  readonly running: (sessionId: string, active: boolean) => void
}

/** 工作台多标签各子阶段共用的页面操作驱动。 */
export interface WorkspaceTabsDriver {
  readonly context: WorkspaceTabsContext
  readonly win: BrowserWindow
  js<T = unknown>(source: string): Promise<T>
  wait(expression: string): Promise<void>
  click(selector: string): Promise<void>
  chooseMenu(label: string): Promise<void>
  fill(selector: string, value: string): Promise<void>
  splitTab(tabId: string): Promise<void>
  closeActiveGroupViaContextMenu(): Promise<void>
  createWorkTab(kind: 'terminal' | 'browser'): Promise<void>
}

/** 构造指定工作标签对应主面板的 CSS 选择器。 */
export function workPanelSelector(tabId: string): string {
  return `[data-work-panel=${JSON.stringify(tabId)}]`
}

async function fillFieldValue(win: BrowserWindow, selector: string, value: string): Promise<void> {
  await win.webContents.executeJavaScript(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)})
    if (!(input instanceof HTMLInputElement) && !(input instanceof HTMLTextAreaElement)) return
    input.focus()
    const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(input, ${JSON.stringify(value)})
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
}

async function dispatchSplitShortcut(win: BrowserWindow, tabId: string): Promise<void> {
  await win.webContents.executeJavaScript(`(() => {
    const tab = document.querySelector('[data-session-tab=' + JSON.stringify(${JSON.stringify(tabId)}) + ']')
    tab?.focus()
    tab?.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'ArrowRight',
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    }))
  })()`)
}

async function openTabShellContextMenu(win: BrowserWindow): Promise<void> {
  await win.webContents.executeJavaScript(`(() => {
    const shell = document.querySelector('.session-tab-shell')
    if (!(shell instanceof HTMLElement)) throw new Error('未找到顶部标签以触发右键关闭整组')
    const rect = shell.getBoundingClientRect()
    shell.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: Math.round(rect.left + rect.width / 2),
      clientY: Math.round(rect.top + rect.height / 2),
    }))
  })()`)
}

/** 创建面向指定验收上下文的工作台页面操作驱动。 */
export function createWorkspaceTabsDriver(context: WorkspaceTabsContext): WorkspaceTabsDriver {
  const { win } = context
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
      throw new Error(`工作标签验收等待失败：${expression}；界面：${snippet}`)
    }
  }
  const click = (selector: string) => clickTrustedElement(win, selector)
  const chooseMenu = async (label: string): Promise<void> => {
    await wait(
      `[...document.querySelectorAll('[role="menuitem"]')].some(node => node.checkVisibility() && node.textContent.includes(${JSON.stringify(label)}))`,
    )
    await js(
      `[...document.querySelectorAll('[role="menuitem"]')].find(node => node.checkVisibility() && node.textContent.includes(${JSON.stringify(label)}))?.click()`,
    )
  }
  const fill = (selector: string, value: string) => fillFieldValue(win, selector, value)
  const splitTab = async (tabId: string): Promise<void> => {
    await dispatchSplitShortcut(win, tabId)
    await wait(
      `document.querySelector('.workbench-surface[data-workbench-split]') && document.querySelectorAll('.work-tab-panel:not([hidden])').length === 2`,
    )
  }
  const closeActiveGroupViaContextMenu = async (): Promise<void> => {
    await openTabShellContextMenu(win)
    await chooseMenu('关闭当前项目全部标签')
  }
  const createWorkTab = async (kind: 'terminal' | 'browser'): Promise<void> => {
    await wait(`document.querySelector('[data-window-menu-trigger="true"]') === null`)
    win.webContents.send('mydsh:workspace:tab-action', {
      action: kind === 'terminal' ? 'new-terminal' : 'new-browser',
    })
  }
  return {
    context,
    win,
    js,
    wait,
    click,
    chooseMenu,
    fill,
    splitTab,
    closeActiveGroupViaContextMenu,
    createWorkTab,
  }
}

/** 校验切换或新建工作标签后，左侧对话导航树与当前激活模式保持完全不变。 */
export async function assertConversationSidebarUnchanged(
  driver: WorkspaceTabsDriver,
  expectedHtml: string,
  stage: string,
): Promise<void> {
  const intact = await driver.js<boolean>(`(() => {
    const nav = document.querySelector('.navigation-island')
    const tab = document.querySelector('[data-view="conversation"]')
    return (
      nav instanceof HTMLElement &&
      nav.innerHTML.length > 0 &&
      nav.innerHTML === ${JSON.stringify(expectedHtml)} &&
      nav.querySelector('.session-row') !== null &&
      nav.querySelector('[aria-label="项目文件树"]') === null &&
      tab?.getAttribute('aria-current') === 'page'
    )
  })()`)
  if (!intact) {
    throw new Error(`${stage}改变了左侧导航栏或高亮模式`)
  }
}
