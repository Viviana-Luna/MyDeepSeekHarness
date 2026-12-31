/**
 * 主进程数据库侧栏导航验收器：在隔离渲染窗口中核实顶栏同行搜索与紧凑操作按钮布局、
 * 分组创建、连接归属持久化及按分组名过滤对象树。
 * 不持有独立系统资源，验收写入的分组仅存于隔离 `localStorage` 并随临时目录销毁。
 */
import type { BrowserWindow } from 'electron'
import { clickTrustedElement } from './desktop-verifier.ts'
import { pollRenderer } from './verification-wait.ts'

const GROUP_NAME = '验收分组'
const EXPECTED_ACTION_LABELS = '新增数据库连接|新增数据库分组|刷新数据库连接'

async function waitExpression(win: BrowserWindow, expression: string): Promise<void> {
  const result = await pollRenderer<boolean>(win, {
    probe: `Boolean(${expression})`,
    condition: 'state === true',
    timeoutMs: 4_000,
    intervalMs: 50,
  })
  if (!result.ok) {
    throw new Error(`数据库侧栏等待失败：${expression}`)
  }
}

async function setInputValue(win: BrowserWindow, selector: string, value: string): Promise<void> {
  await win.webContents.executeJavaScript(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)})
    if (!(input instanceof HTMLInputElement)) return
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    setter?.call(input, ${JSON.stringify(value)})
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
}

async function verifyToolbarGeometry(win: BrowserWindow): Promise<void> {
  const layout = await pollRenderer<Record<string, unknown>>(win, {
    probe: `(() => {
      const nav = document.querySelector('.database-navigation-list')
      const toolbar = nav?.querySelector('[role="toolbar"]')
      const search = toolbar?.querySelector('[role="search"]')
      const actions = toolbar?.querySelector('.database-navigation-toolbar__actions')
      const list = nav?.querySelector('.database-tree-scroll')
      if (!nav || !toolbar || !search || !actions || !list) return { ok: false, missing: true }
      const searchRect = search.getBoundingClientRect()
      const listRect = list.getBoundingClientRect()
      const actionsRect = actions.getBoundingClientRect()
      const labels = [...actions.querySelectorAll('button')]
        .map(node => node.getAttribute('aria-label'))
        .join('|')
      return {
        ok:
          !nav.querySelector('h2, footer') &&
          labels === ${JSON.stringify(EXPECTED_ACTION_LABELS)} &&
          Math.abs(searchRect.top - actionsRect.top) < 6 &&
          searchRect.right <= actionsRect.left &&
          searchRect.bottom <= listRect.top + 4,
        labels,
        search: searchRect.toJSON(),
        actions: actionsRect.toJSON(),
        listTop: listRect.top,
      }
    })()`,
    condition: 'state.ok === true',
    timeoutMs: 2_000,
  })
  if (!layout.ok) {
    throw new Error(`数据库侧栏的顶部操作或底部搜索位置不正确：${JSON.stringify(layout)}`)
  }
}

async function createAndAssignDatabaseGroup(win: BrowserWindow): Promise<void> {
  await clickTrustedElement(win, '[aria-label="新增数据库分组"]')
  await waitExpression(
    win,
    `document.querySelector('[aria-label="数据库分组名称"]')?.checkVisibility()`,
  )
  await setInputValue(win, '[aria-label="数据库分组名称"]', GROUP_NAME)
  await win.webContents.executeJavaScript(
    `[...document.querySelectorAll('.ant-modal button')].find(node => node.textContent.replaceAll(' ', '') === '保存分组')?.click()`,
  )
  await waitExpression(
    win,
    `document.querySelector('[data-database-group]')?.textContent.includes(${JSON.stringify(GROUP_NAME)})`,
  )
  await clickTrustedElement(win, '[aria-label="连接 真实 MySQL 验收 操作"]')
  await waitExpression(
    win,
    `[...document.querySelectorAll('[role="menuitem"]')].some(node => node.textContent === ${JSON.stringify(GROUP_NAME)} && node.checkVisibility())`,
  )
  await win.webContents.executeJavaScript(
    `[...document.querySelectorAll('[role="menuitem"]')].find(node => node.textContent === ${JSON.stringify(GROUP_NAME)} && node.checkVisibility())?.click()`,
  )
  await waitExpression(
    win,
    `document.querySelector('[data-database-connection]')?.closest('.ant-tree-treenode')?.querySelectorAll('.ant-tree-indent-unit').length === 1`,
  )
}

/**
 * 验收数据库侧栏工具区排版、分组创建与连接归属存储，以及按分组名搜索连接的行为。
 * @throws 布局几何不符、分组归属未写入本地存储或过滤结果异常时抛出。
 */
export async function verifyDatabaseNavigation(win: BrowserWindow): Promise<void> {
  await verifyToolbarGeometry(win)
  await createAndAssignDatabaseGroup(win)
  const stored = (await win.webContents.executeJavaScript(`(() => {
    const raw = localStorage.getItem('mydsh.database.groups.v1')
    if (!raw) return false
    const parsed = JSON.parse(raw)
    return (
      parsed.groups.length === 1 &&
      parsed.groups[0].name === ${JSON.stringify(GROUP_NAME)} &&
      Object.values(parsed.assignments).includes(parsed.groups[0].id)
    )
  })()`)) as boolean
  if (!stored) {
    throw new Error('数据库分组没有保存连接归属')
  }
  await setInputValue(win, '[aria-label="搜索数据库对象"]', GROUP_NAME)
  await waitExpression(
    win,
    `document.querySelector('[data-database-connection]')?.checkVisibility()`,
  )
  await setInputValue(win, '[aria-label="搜索数据库对象"]', '')
}
