/**
 * 数据库对象工作区端到端交互单元测试（运行在 Vitest jsdom 环境）：
 * 校验侧栏顶部工具栏与分组 CRUD/跨窗同步/写失败回滚、空首页与禁用态、SQL 草稿恢复与取消竞态、
 * 按需库表树与搜索隔离、卸载释放连接、模式切换状态保持、三点菜单与多引擎新建表单。
 */
// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { DatabaseResult } from '../packages/connections/database/types.d.ts'
import {
  buildDatabaseProfile,
  buildDatabaseResult,
  renderDatabaseWorkbenchElement,
  stubDatabaseDomGlobals,
} from './helpers/database-workspace-fixture.tsx'

const remoteMock = vi.hoisted(() => ({
  call: vi.fn(),
  setView: vi.fn(),
  snapshot: { activeView: 'database', projects: [], selectedProjectId: null },
}))

vi.mock('../src/renderer/src/plugins/sdk.ts', () => ({
  callRemote: remoteMock.call,
  useWorkspaceSnapshot: () => remoteMock.snapshot,
  useWorkspaceStore: () => ({ setView: remoteMock.setView }),
}))

const defaultRemoteHandler = async (method: string, args: Record<string, unknown>) => {
  if (method === 'mydshDatabase/status') {
    return {
      supported: true,
      connections: [buildDatabaseProfile('a'), buildDatabaseProfile('b')],
      busyIds: [],
    }
  }
  if (method === 'mydshDatabase/schemas') return ['app', 'empty']
  if (method === 'mydshDatabase/tables') {
    return args.schema === 'empty'
      ? []
      : [
          { name: 'users', kind: 'table' },
          { name: 'audit', kind: 'view' },
        ]
  }
  if (method === 'mydshDatabase/columns') {
    return [{ name: 'id', type: 'bigint', nullable: false, key: 'PRI' }]
  }
  if (method === 'mydshDatabase/preview' || method === 'mydshDatabase/query') {
    return buildDatabaseResult(`${args.id} 的结果`)
  }
  return undefined
}

async function clickSelector(selector: string): Promise<void> {
  await waitFor(() => expect(document.querySelector(selector)).not.toBeNull())
  fireEvent.click(document.querySelector(selector)!)
}

function waitForOperationIdle() {
  return waitFor(() =>
    expect(document.querySelector('.database-operation')?.hasAttribute('hidden')).toBe(true),
  )
}

beforeEach(() => {
  window.localStorage.clear()
  remoteMock.snapshot = { activeView: 'database', projects: [], selectedProjectId: null }
  remoteMock.call.mockReset().mockImplementation(defaultRemoteHandler)
  remoteMock.setView.mockReset()
  stubDatabaseDomGlobals()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('数据库对象工作区导航、分组与首页交互', () => {
  it('侧栏顶行集成搜索框与三项图标操作，无底部栏且位于对象树上方', async () => {
    render(renderDatabaseWorkbenchElement())
    await screen.findByRole('button', { name: '打开连接 连接 a' })

    const toolbar = screen.getByRole('toolbar', { name: '数据库操作' })
    expect(
      within(within(toolbar).getByRole('search')).getByLabelText('搜索数据库对象'),
    ).toBeTruthy()
    expect(
      within(toolbar)
        .getAllByRole('button')
        .map(btn => btn.getAttribute('aria-label')),
    ).toEqual(['新增数据库连接', '新增数据库分组', '刷新数据库连接'])
    expect(document.querySelector('.database-navigation-list footer')).toBeNull()

    const tree = screen.getByLabelText('数据库对象')
    expect(toolbar.compareDocumentPosition(tree) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
  })

  it('支持新建分组、归属连接、折叠后由首页自动展开、重挂载持久化及按分组搜索', async () => {
    const view = render(renderDatabaseWorkbenchElement())
    await screen.findByRole('button', { name: '打开连接 连接 a' })

    fireEvent.click(screen.getByRole('button', { name: '新增数据库分组' }))
    fireEvent.change(screen.getByLabelText('数据库分组名称'), { target: { value: '生产' } })
    fireEvent.click(screen.getByRole('button', { name: '保存分组' }))
    await waitFor(() =>
      expect(document.querySelector('[data-database-group]')?.textContent).toContain('生产'),
    )

    fireEvent.click(screen.getByRole('button', { name: '连接 连接 a 操作' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: '生产' }))
    const persisted = JSON.parse(window.localStorage.getItem('mydsh.database.groups.v1')!)
    expect(persisted.assignments.a).toBe(persisted.groups[0].id)

    const groupTreeNode = document
      .querySelector('[data-database-group]')!
      .closest('.ant-tree-treenode')!
    fireEvent.click(groupTreeNode.querySelector('.ant-tree-switcher')!)
    await waitFor(() => expect(document.querySelector('[data-database-connection="a"]')).toBeNull())

    fireEvent.click(screen.getByRole('button', { name: '打开连接 连接 a' }))
    await waitForOperationIdle()
    expect(document.querySelector('[data-database-connection="a"]')).not.toBeNull()

    view.unmount()
    render(renderDatabaseWorkbenchElement())
    await waitFor(() =>
      expect(document.querySelector('[data-database-group]')?.textContent).toContain('生产'),
    )
    expect(JSON.parse(window.localStorage.getItem('mydsh.database.groups.v1')!).assignments.a).toBe(
      persisted.groups[0].id,
    )

    fireEvent.change(screen.getByLabelText('搜索数据库对象'), { target: { value: '生产' } })
    await waitFor(() => {
      expect(document.querySelector('[data-database-connection="a"]')).not.toBeNull()
      expect(document.querySelector('[data-database-connection="b"]')).toBeNull()
    })
  })

  it('分组重命名与删除不影响连接配置，支持跨窗口 StorageEvent 同步及写入失败回滚', async () => {
    window.localStorage.setItem(
      'mydsh.database.groups.v1',
      JSON.stringify({
        groups: [{ id: 'production', name: '生产' }],
        assignments: { a: 'production' },
      }),
    )
    const view = render(renderDatabaseWorkbenchElement())
    await screen.findByRole('button', { name: '打开连接 连接 a' })

    fireEvent.click(screen.getByRole('button', { name: '分组 生产 操作' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: '重命名分组' }))
    fireEvent.change(screen.getByLabelText('数据库分组名称'), { target: { value: '测试' } })
    fireEvent.click(screen.getByRole('button', { name: '保存分组' }))
    expect(
      JSON.parse(window.localStorage.getItem('mydsh.database.groups.v1')!).groups[0].name,
    ).toBe('测试')

    await screen.findByRole('button', { name: '分组 测试 操作' })
    fireEvent.click(screen.getByRole('button', { name: '分组 测试 操作' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: '删除分组' }))
    fireEvent.click(await screen.findByRole('button', { name: '删除分组' }))
    await waitFor(() => expect(document.querySelector('[data-database-group]')).toBeNull())
    expect(document.querySelector('[data-database-connection="a"]')).not.toBeNull()
    expect(document.querySelector('[data-database-connection="b"]')).not.toBeNull()
    expect(remoteMock.call.mock.calls.map(([method]) => method)).toEqual(['mydshDatabase/status'])

    window.localStorage.setItem(
      'mydsh.database.groups.v1',
      JSON.stringify({ groups: [{ id: 'development', name: '开发' }], assignments: {} }),
    )
    fireEvent(window, new StorageEvent('storage', { key: 'mydsh.database.groups.v1' }))
    expect(document.querySelector('[data-database-group]')?.textContent).toContain('开发')
    view.unmount()

    window.localStorage.clear()
    render(renderDatabaseWorkbenchElement())
    await screen.findByRole('button', { name: '打开连接 连接 a' })
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('存储不可用')
    })
    try {
      fireEvent.click(screen.getByRole('button', { name: '新增数据库分组' }))
      fireEvent.change(screen.getByLabelText('数据库分组名称'), { target: { value: '生产' } })
      fireEvent.click(screen.getByRole('button', { name: '保存分组' }))
      expect(await screen.findByText('无法保存数据库分组，请检查本地存储后重试。')).toBeTruthy()
      expect(screen.getByLabelText<HTMLInputElement>('数据库分组名称').value).toBe('生产')
      expect(document.querySelector('[data-database-group]')).toBeNull()
    } finally {
      setItemSpy.mockRestore()
    }
  })

  it('无连接与全禁用态正确限制新建查询，默认首页不主动读取数据库且展示多引擎摘要', async () => {
    remoteMock.call.mockResolvedValueOnce({ supported: true, connections: [], busyIds: [] })
    const emptyView = render(renderDatabaseWorkbenchElement())
    await screen.findByText('还没有数据库连接，点击「新建连接」开始。')
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '新建查询' }).disabled).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '新建连接' }).disabled).toBe(false)
    emptyView.unmount()

    remoteMock.call.mockResolvedValueOnce({
      supported: true,
      connections: [buildDatabaseProfile('a', { disabled: true })],
      busyIds: [],
    })
    const disabledView = render(renderDatabaseWorkbenchElement())
    await screen.findByRole('button', { name: '打开连接 连接 a' })
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: '打开连接 连接 a' }).disabled,
    ).toBe(true)
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: '在 连接 a 新建查询' }).disabled,
    ).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '新建查询' }).disabled).toBe(true)
    expect(screen.getByLabelText('快速开始').textContent).toContain('0 / 1 可用')
    disabledView.unmount()

    remoteMock.call.mockClear()
    const homeView = render(renderDatabaseWorkbenchElement())
    await screen.findByRole('button', { name: '打开连接 连接 a' })
    expect(screen.getByLabelText('快速开始').textContent).toContain('2 个连接')
    expect(document.querySelector('.database-home__stats')).toBeNull()
    expect(screen.getByLabelText('历史查询').textContent).toContain('暂无查询记录')
    expect(document.querySelector('.database-heading')).toBeNull()
    expect(document.querySelector('.ant-tree-node-selected')).toBeNull()
    expect(remoteMock.call.mock.calls.map(([method]) => method)).toEqual(['mydshDatabase/status'])

    fireEvent.click(screen.getByRole('button', { name: '打开连接 连接 a' }))
    await waitForOperationIdle()
    expect(screen.getByLabelText('数据库表列表')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '返回数据库首页' }))
    expect(screen.getByLabelText('快速开始')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '刷新连接' }))
    await waitFor(() =>
      expect(
        remoteMock.call.mock.calls.filter(([method]) => method === 'mydshDatabase/status'),
      ).toHaveLength(2),
    )
    expect(document.querySelector('.database-heading')).toBeNull()
    homeView.unmount()

    remoteMock.call.mockImplementation(async (method: string, args: Record<string, unknown>) => {
      if (method === 'mydshDatabase/status') {
        return {
          supported: true,
          connections: [
            buildDatabaseProfile('pg-1', {
              engine: 'postgresql',
              name: '生产库',
              host: 'pg.internal',
              port: 5432,
            }),
            buildDatabaseProfile('sq-1', {
              engine: 'sqlite',
              name: '本地样本库',
              host: '',
              port: 0,
              username: '',
              database: null,
              filePath: '/tmp/sample-inventory.sqlite',
            }),
          ],
          busyIds: [],
        }
      }
      return defaultRemoteHandler(method, args)
    })
    render(renderDatabaseWorkbenchElement())
    expect((await screen.findByRole('button', { name: '打开连接 生产库' })).textContent).toContain(
      'PostgreSQL · pg.internal:5432',
    )
    expect(screen.getByRole('button', { name: '打开连接 本地样本库' }).textContent).toContain(
      'SQLite · sample-inventory.sqlite',
    )
  })
})

describe('数据库对象查询、取消竞态与连接管理表单', () => {
  it('首页仅记录成功查询并在恢复草稿时不重复执行，返回首页取消进行中的查询并丢弃迟到结果', async () => {
    remoteMock.call.mockImplementation(async (method: string, args: Record<string, unknown>) => {
      if (method === 'mydshDatabase/query' && args.sql === 'DELETE FROM users') {
        return Promise.reject(new Error('仅支持 SELECT'))
      }
      return defaultRemoteHandler(method, args)
    })
    const firstView = render(renderDatabaseWorkbenchElement())
    fireEvent.click(await screen.findByRole('button', { name: '在 连接 b 新建查询' }))
    fireEvent.change(screen.getByLabelText('SQL 查询内容'), { target: { value: 'SELECT 42' } })
    fireEvent.click(screen.getByRole('button', { name: '运行查询' }))
    await waitForOperationIdle()

    fireEvent.change(screen.getByLabelText('SQL 查询内容'), {
      target: { value: 'DELETE FROM users' },
    })
    fireEvent.click(screen.getByRole('button', { name: '运行查询' }))
    await screen.findByText('仅支持 SELECT')

    fireEvent.click(screen.getByRole('button', { name: '返回数据库首页' }))
    const historyBox = screen.getByLabelText('历史查询')
    expect(historyBox.textContent).toContain('SELECT 42')
    expect(historyBox.textContent).not.toContain('DELETE FROM users')

    const callCountBeforeRestore = remoteMock.call.mock.calls.length
    fireEvent.click(within(historyBox).getByRole('button', { name: '恢复查询 SELECT 42' }))
    expect(screen.getByLabelText<HTMLTextAreaElement>('SQL 查询内容').value).toBe('SELECT 42')
    expect(document.querySelector('.database-heading h2')?.textContent).toBe('连接 b')
    expect(remoteMock.call).toHaveBeenCalledTimes(callCountBeforeRestore)
    firstView.unmount()

    let resolveQuery!: (value: DatabaseResult) => void
    let abortSignal: AbortSignal | undefined
    remoteMock.call.mockImplementation(
      (method: string, args: Record<string, unknown>, signal: AbortSignal) => {
        if (method === 'mydshDatabase/query') {
          abortSignal = signal
          return new Promise<DatabaseResult>(resolve => {
            resolveQuery = resolve
          })
        }
        return defaultRemoteHandler(method, args)
      },
    )
    render(renderDatabaseWorkbenchElement())
    fireEvent.click(await screen.findByRole('button', { name: '在 连接 a 新建查询' }))
    fireEvent.change(screen.getByLabelText('SQL 查询内容'), { target: { value: 'SELECT 42' } })
    fireEvent.click(screen.getByRole('button', { name: '运行查询' }))
    await waitFor(() => expect(abortSignal).toBeDefined())

    fireEvent.click(screen.getByRole('button', { name: '返回数据库首页' }))
    expect(abortSignal!.aborted).toBe(true)
    await act(async () => resolveQuery(buildDatabaseResult('迟到结果')))
    expect(screen.getByLabelText('历史查询').textContent).toContain('暂无查询记录')
    fireEvent.click(screen.getByRole('button', { name: '在 连接 a 新建查询' }))
    expect(screen.getByLabelText<HTMLTextAreaElement>('SQL 查询内容').value).toBe('SELECT 42')
  })

  it('按需加载库表树、字段结构与空库提示，搜索纯本地过滤不触发远程读取', async () => {
    render(renderDatabaseWorkbenchElement())
    await clickSelector('[data-database-connection="a"]')
    expect(screen.getByLabelText('数据库只读说明').textContent).toContain('单条 SELECT')

    const usersBtn = await waitFor(() =>
      within(screen.getByLabelText('数据库表列表')).getByRole('button', { name: 'users' }),
    )
    expect(
      remoteMock.call.mock.calls.filter(([method]) => method === 'mydshDatabase/preview'),
    ).toHaveLength(0)

    fireEvent.click(usersBtn)
    await waitFor(() =>
      expect(screen.getByLabelText('数据库查询结果').textContent).toContain('a 的结果'),
    )
    expect(document.querySelector('[aria-label="选择数据库"]')).toBeNull()

    const countBeforeSearch = remoteMock.call.mock.calls.length
    fireEvent.change(screen.getByLabelText('搜索数据库对象'), { target: { value: 'users' } })
    expect(document.querySelector('[data-database-table="audit"]')).toBeNull()
    expect(document.querySelector('[data-database-schema="app"]')).not.toBeNull()
    expect(remoteMock.call).toHaveBeenCalledTimes(countBeforeSearch)

    fireEvent.change(screen.getByLabelText('搜索数据库对象'), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: '字段结构' }))
    expect(screen.getByLabelText('字段结构表').textContent).toContain('PRI')

    await clickSelector('[data-database-schema="empty"]')
    await waitFor(() =>
      expect(screen.getByLabelText('数据库表列表').textContent).toContain('没有可见的表'),
    )
  })

  it('切换对象中止旧预览且拒绝迟到覆盖，支持结构重试、卸载关闭全部连接及切视图保草稿', async () => {
    let resolveStale!: (value: DatabaseResult) => void
    let staleSignal: AbortSignal | undefined
    remoteMock.call.mockImplementation(
      (method: string, args: Record<string, unknown>, signal: AbortSignal) => {
        if (method === 'mydshDatabase/preview' && args.id === 'a') {
          staleSignal = signal
          return new Promise<DatabaseResult>(resolve => {
            resolveStale = resolve
          })
        }
        return defaultRemoteHandler(method, args)
      },
    )
    const switchView = render(renderDatabaseWorkbenchElement())
    await clickSelector('[data-database-connection="a"]')
    await waitForOperationIdle()
    await clickSelector('[data-database-table="users"]')
    await waitFor(() => expect(staleSignal).toBeDefined())

    await clickSelector('[data-database-connection="b"]')
    await waitForOperationIdle()
    expect(staleSignal!.aborted).toBe(true)
    fireEvent.click(
      within(screen.getByLabelText('数据库表列表')).getByRole('button', { name: 'users' }),
    )
    await waitFor(() =>
      expect(screen.getByLabelText('数据库查询结果').textContent).toContain('b 的结果'),
    )
    await act(async () => resolveStale(buildDatabaseResult('过期结果')))
    expect(screen.getByLabelText('数据库查询结果').textContent).not.toContain('过期结果')
    switchView.unmount()

    let failedOnce = false
    remoteMock.call
      .mockReset()
      .mockImplementation(async (method: string, args: Record<string, unknown>) => {
        if (method === 'mydshDatabase/tables' && !failedOnce) {
          failedOnce = true
          return Promise.reject(new Error('读取结构失败'))
        }
        return defaultRemoteHandler(method, args)
      })
    const retryView = render(renderDatabaseWorkbenchElement())
    await clickSelector('[data-database-connection="a"]')
    await waitFor(() => expect(screen.getByText('读取结构失败')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: '连接并加载结构' }))
    await waitFor(() =>
      expect(
        within(screen.getByLabelText('数据库表列表')).getByRole('button', { name: 'users' }),
      ).toBeTruthy(),
    )

    fireEvent.click(screen.getByRole('button', { name: 'SQL 查询' }))
    fireEvent.change(screen.getByLabelText('SQL 查询内容'), {
      target: { value: 'SELECT id FROM users' },
    })
    remoteMock.snapshot = { ...remoteMock.snapshot, activeView: 'connections' }
    retryView.rerender(renderDatabaseWorkbenchElement())
    expect(document.querySelector('[data-database-table="users"]')).toBeNull()
    remoteMock.snapshot = { ...remoteMock.snapshot, activeView: 'database' }
    retryView.rerender(renderDatabaseWorkbenchElement())
    expect(document.querySelector('[data-database-table="users"]')).not.toBeNull()
    expect(screen.getByLabelText<HTMLTextAreaElement>('SQL 查询内容').value).toBe(
      'SELECT id FROM users',
    )
    expect(remoteMock.call.mock.calls.some(([m]) => m === 'mydshDatabase/closeAll')).toBe(false)

    let unmountSignal: AbortSignal | undefined
    remoteMock.call.mockImplementation(
      (method: string, args: Record<string, unknown>, signal: AbortSignal) => {
        if (method === 'mydshDatabase/preview') {
          unmountSignal = signal
          return new Promise(() => {})
        }
        return defaultRemoteHandler(method, args)
      },
    )
    await clickSelector('[data-database-table="users"]')
    await waitFor(() => expect(unmountSignal).toBeDefined())
    retryView.unmount()
    expect(unmountSignal!.aborted).toBe(true)
    expect(remoteMock.call).toHaveBeenCalledWith('mydshDatabase/closeAll', {})
  })

  it('侧栏三点菜单支持配置 Agent 权限与删除确认，新建表单支持多引擎切换及 SQLite 文件选择', async () => {
    remoteMock.call.mockImplementation(async (method: string, args: Record<string, unknown>) => {
      if (method === 'mydshSsh/status') return { supported: true, connections: [], busyIds: [] }
      if (method === 'mydshDatabase/pickSqliteFile') return '/Users/tester/data/analytics.db'
      if (method === 'mydshDatabase/save') {
        const req = args.request as Record<string, unknown>
        if (req.engine === 'sqlite') {
          return buildDatabaseProfile('sqlite-1', {
            engine: 'sqlite',
            name: String(req.name),
            host: '',
            port: 0,
            username: '',
            database: null,
            filePath: String(req.filePath),
          })
        }
        return { ...buildDatabaseProfile('a'), revision: 2, agentAccess: req.agentAccess }
      }
      return defaultRemoteHandler(method, args)
    })

    const editView = render(renderDatabaseWorkbenchElement())
    await clickSelector('[data-database-connection="a"]')
    await waitForOperationIdle()
    expect(document.querySelector('.database-readonly')).toBeNull()
    expect(document.querySelector('.database-agent-pill')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '连接 连接 a 操作' }))
    expect(await screen.findByRole('menuitem', { name: '编辑连接' })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: '删除连接' })).toBeTruthy()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Agent 权限配置' }))

    fireEvent.click(await screen.findByRole('button', { name: /只读/u }))
    fireEvent.click(screen.getByRole('button', { name: '添加表规则' }))
    fireEvent.change(screen.getByLabelText('第 1 条规则数据库名'), { target: { value: 'app' } })
    fireEvent.change(screen.getByLabelText('第 1 条规则表名'), { target: { value: 'orders' } })
    fireEvent.click(screen.getByRole('button', { name: '保存连接' }))

    await waitFor(() =>
      expect(remoteMock.call.mock.calls.some(([m]) => m === 'mydshDatabase/save')).toBe(true),
    )
    const accessSave = remoteMock.call.mock.calls.find(([m]) => m === 'mydshDatabase/save')
    expect(accessSave?.[1]).toMatchObject({
      request: {
        agentAccess: {
          enabled: true,
          mode: 'readonly',
          tableRules: [
            {
              schema: 'app',
              table: 'orders',
              select: true,
              insert: false,
              update: false,
              delete: false,
              ddl: false,
            },
          ],
        },
      },
    })
    await waitFor(() => {
      expect(document.querySelector('.ant-modal-wrap')).toBeNull()
      expect(
        screen.getByRole<HTMLButtonElement>('button', { name: '连接 连接 a 操作' }).disabled,
      ).toBe(false)
    })

    fireEvent.click(screen.getByRole('button', { name: '连接 连接 a 操作' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: '删除连接' }))
    expect(await screen.findByRole('button', { name: '删除连接' })).toBeTruthy()
    editView.unmount()

    remoteMock.call.mockClear()
    render(renderDatabaseWorkbenchElement())
    await screen.findByRole('button', { name: '打开连接 连接 a' })
    fireEvent.click(screen.getByRole('button', { name: '新增数据库连接' }))
    expect(await screen.findByRole('group', { name: '数据库类型' })).toBeTruthy()
    expect((document.getElementById('port') as HTMLInputElement).value).toBe('3306')

    fireEvent.click(screen.getByRole('button', { name: /PostgreSQL/u }))
    await waitFor(() =>
      expect((document.getElementById('port') as HTMLInputElement).value).toBe('5432'),
    )
    expect(screen.getByText('TLS/SSL')).toBeTruthy()
    expect(screen.getByText('SSH 通道')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /SQLite/u }))
    await waitFor(() => expect(document.getElementById('filePath')).not.toBeNull())
    expect(document.getElementById('host')).toBeNull()
    expect(screen.queryByText('TLS/SSL')).toBeNull()
    expect(screen.queryByText('SSH 通道')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '选择文件' }))
    await waitFor(() =>
      expect((document.getElementById('filePath') as HTMLInputElement).value).toBe(
        '/Users/tester/data/analytics.db',
      ),
    )
    expect((document.getElementById('name') as HTMLInputElement).value).toBe('analytics.db')
    fireEvent.click(screen.getByRole('button', { name: '保存连接' }))

    await waitFor(() =>
      expect(remoteMock.call.mock.calls.some(([m]) => m === 'mydshDatabase/save')).toBe(true),
    )
    const sqliteSave = remoteMock.call.mock.calls.find(([m]) => m === 'mydshDatabase/save')
    expect(sqliteSave?.[1]).toMatchObject({
      request: {
        engine: 'sqlite',
        name: 'analytics.db',
        filePath: '/Users/tester/data/analytics.db',
        host: '',
        port: 0,
        username: '',
        database: null,
        tlsEnabled: false,
        sshConnectionId: null,
      },
    })
  })
})
