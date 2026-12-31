/**
 * 多数据库引擎导航与状态指示单元测试（运行在 Vitest jsdom 环境）：
 * 校验 PostgreSQL 四级物理库切换与物化视图、MySQL 默认库失效回退、无 CONNECT 权限库降级、
 * 四款引擎 SVG 图标、悬浮错误告警与断开连接以及跨视图返回数据库主区。
 */
// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DatabaseEngineIcon } from '../src/renderer/src/features/connections/DatabaseEngineIcon.tsx'
import { resolveConnectionState } from '../src/renderer/src/features/connections/database-workspace-helpers.ts'
import {
  buildDatabaseProfile,
  buildDatabaseResult,
  renderDatabaseWorkbenchElement,
  stubDatabaseDomGlobals,
} from './helpers/database-workspace-fixture.tsx'

const remoteMock = vi.hoisted(() => ({
  call: vi.fn(),
  setView: vi.fn(),
  snapshot: { activeView: 'database', projects: [], selectedProjectId: null } as Record<
    string,
    unknown
  >,
}))

vi.mock('../src/renderer/src/plugins/sdk.ts', () => ({
  callRemote: remoteMock.call,
  useWorkspaceSnapshot: () => remoteMock.snapshot,
  useWorkspaceStore: () => ({ setView: remoteMock.setView }),
}))

function buildPgProfile(overrides: Parameters<typeof buildDatabaseProfile>[1] = {}) {
  return buildDatabaseProfile('pg', {
    engine: 'postgresql',
    name: 'pgtest',
    host: '127.0.0.1',
    port: 5432,
    database: 'postgres',
    ...overrides,
  })
}

function buildMysqlProfile(overrides: Parameters<typeof buildDatabaseProfile>[1] = {}) {
  return buildDatabaseProfile('mysql', {
    engine: 'mysql',
    name: 'mysqltest',
    host: '127.0.0.1',
    port: 3306,
    database: 'deleted_default',
    ...overrides,
  })
}

beforeEach(() => {
  window.localStorage.clear()
  remoteMock.snapshot = { activeView: 'database', projects: [], selectedProjectId: null }
  stubDatabaseDomGlobals()
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

describe('多数据库引擎工作区导航与连接状态', () => {
  it('PostgreSQL 展示全部物理库，跨库切换互不串表，识别物化视图并携带 catalog 执行查询', async () => {
    remoteMock.call.mockImplementation(async (method: string, args: Record<string, unknown>) => {
      if (method === 'mydshDatabase/status') {
        return { supported: true, connections: [buildPgProfile()], busyIds: [] }
      }
      if (method === 'mydshDatabase/databases') {
        return ['campus_meal', 'campus_meal_test', 'czxf', 'postgres']
      }
      if (method === 'mydshDatabase/schemas') {
        return args.catalog === 'campus_meal_test'
          ? ['public', 'analytics']
          : ['public', 'information_schema']
      }
      if (method === 'mydshDatabase/tables') {
        if (args.catalog === 'campus_meal' && args.schema === 'public') {
          return [{ name: 'meals', kind: 'table' }]
        }
        if (args.catalog === 'campus_meal_test' && args.schema === 'public') {
          return [{ name: 'mv_test_summary', kind: 'materialized_view' }]
        }
        return [{ name: 'pg_fallback', kind: 'table' }]
      }
      if (method === 'mydshDatabase/columns') {
        return [{ name: 'total', type: 'bigint', nullable: false, key: '' }]
      }
      if (method === 'mydshDatabase/preview' || method === 'mydshDatabase/query') {
        return buildDatabaseResult(`${args.catalog}.${args.schema}`, { name: 'c', type: 'text' })
      }
      return undefined
    })

    render(renderDatabaseWorkbenchElement())
    fireEvent.click(await screen.findByRole('button', { name: '打开连接 pgtest' }))

    await waitFor(() => {
      expect(document.querySelector('[data-database-catalog="campus_meal"]')).not.toBeNull()
    })
    for (const dbName of ['campus_meal_test', 'czxf', 'postgres']) {
      expect(document.querySelector(`[data-database-catalog="${dbName}"]`)).not.toBeNull()
    }

    fireEvent.click(document.querySelector('[data-database-catalog="campus_meal"]')!)
    await waitFor(() => {
      expect(document.querySelector('[data-database-table="meals"]')).not.toBeNull()
    })

    fireEvent.click(document.querySelector('[data-database-catalog="campus_meal_test"]')!)
    await waitFor(() => {
      expect(document.querySelector('[data-database-table="mv_test_summary"]')).not.toBeNull()
    })
    expect(screen.getByLabelText('数据库表列表').textContent).toContain('物化视图')
    expect(screen.getByLabelText('当前数据库对象').textContent).toContain('campus_meal_test')

    fireEvent.click(screen.getByRole('button', { name: 'SQL 查询' }))
    fireEvent.change(screen.getByLabelText('SQL 查询内容'), { target: { value: 'SELECT 1' } })
    fireEvent.click(screen.getByRole('button', { name: '运行查询' }))
    await waitFor(() => {
      expect(remoteMock.call).toHaveBeenCalledWith(
        'mydshDatabase/query',
        { id: 'pg', catalog: 'campus_meal_test', schema: 'public', sql: 'SELECT 1' },
        expect.anything(),
      )
    })
  })

  it('MySQL 默认库失效时优先选中首个业务库而非系统库 information_schema', async () => {
    remoteMock.call.mockImplementation(async (method: string, args: Record<string, unknown>) => {
      if (method === 'mydshDatabase/status') {
        return { supported: true, connections: [buildMysqlProfile()], busyIds: [] }
      }
      if (method === 'mydshDatabase/schemas') {
        return ['orders_db', 'information_schema', 'mysql']
      }
      if (method === 'mydshDatabase/tables') {
        return args.schema === 'orders_db' ? [{ name: 'orders', kind: 'table' }] : []
      }
      return undefined
    })

    render(renderDatabaseWorkbenchElement())
    const openBtn = await screen.findByRole('button', { name: '打开连接 mysqltest' })
    expect(document.querySelector('.database-tree-engine')).toBeNull()
    await waitFor(() => {
      expect(
        document.querySelector('.database-tree .database-engine-icon[data-engine="mysql"]'),
      ).not.toBeNull()
    })

    fireEvent.click(openBtn)
    await waitFor(() => {
      expect(document.querySelector('[data-database-table="orders"]')).not.toBeNull()
    })
    const heading = screen.getByLabelText('当前数据库对象').textContent ?? ''
    expect(heading).toContain('orders_db')
    expect(heading).not.toContain('information_schema')
  })

  it('侧栏仅通过图标区分引擎，无 CONNECT 权限库自动回退至可用库并保留完整库列表', async () => {
    remoteMock.call.mockImplementation(async (method: string, args: Record<string, unknown>) => {
      if (method === 'mydshDatabase/status') {
        return {
          supported: true,
          connections: [
            buildPgProfile({ database: null }),
            buildMysqlProfile({ id: 'mysql-disabled', name: '已停用库', disabled: true }),
          ],
          busyIds: [],
        }
      }
      if (method === 'mydshDatabase/databases') {
        return ['campus_meal', 'campus_meal_test', 'postgres']
      }
      if (method === 'mydshDatabase/schemas') {
        if (args.catalog === 'campus_meal') {
          throw new Error('permission denied for database "campus_meal"')
        }
        return ['public']
      }
      if (method === 'mydshDatabase/tables') {
        return [{ name: 'smoke_table', kind: 'table' }]
      }
      return undefined
    })

    render(renderDatabaseWorkbenchElement())
    const pgRow = await waitFor(() => {
      const node = document.querySelector('[data-database-connection="pg"]')
      expect(node).not.toBeNull()
      return node!
    })
    expect(pgRow.textContent).toBe('pgtest')
    expect(
      document.querySelector('.database-tree .database-engine-icon[data-engine="postgresql"]'),
    ).not.toBeNull()
    expect(
      document.querySelector('[data-database-connection="mysql-disabled"]')?.textContent,
    ).toContain('已禁用')

    fireEvent.click(screen.getByRole('button', { name: '打开连接 pgtest' }))
    await waitFor(() => {
      expect(document.querySelector('[data-database-table="smoke_table"]')).not.toBeNull()
    })
    expect(document.querySelector('[data-database-catalog="campus_meal"]')).not.toBeNull()
    expect(document.querySelector('[data-database-catalog="campus_meal_test"]')).not.toBeNull()
    expect(screen.getByLabelText('当前数据库对象').textContent).toContain('campus_meal_test')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('DatabaseEngineIcon 渲染四款标准 viewBox 图标，并为多实例 SQLite 生成独立渐变 ID', () => {
    const { container } = render(
      <div>
        <DatabaseEngineIcon engine="mysql" />
        <DatabaseEngineIcon engine="postgresql" />
        <DatabaseEngineIcon engine="mariadb" />
        <DatabaseEngineIcon engine="sqlite" />
        <DatabaseEngineIcon engine="sqlite" />
      </div>,
    )

    const icons = [...container.querySelectorAll('svg.database-engine-icon')]
    expect(icons).toHaveLength(5)
    for (const svg of icons) {
      expect(svg.getAttribute('viewBox')).toBe('0 0 128 128')
    }

    const gradients = [...container.querySelectorAll('linearGradient')]
    expect(gradients).toHaveLength(2)
    const gradientIds = gradients.map(node => node.getAttribute('id'))
    expect(gradientIds[0]).toBeTruthy()
    expect(gradientIds[1]).toBeTruthy()
    expect(gradientIds[0]).not.toBe(gradientIds[1])
  })

  it('实时反映连接与库级状态，异常使用悬浮告警，断开连接后调用 close 并复位面包屑', async () => {
    remoteMock.call.mockImplementation(async (method: string, args: Record<string, unknown>) => {
      if (method === 'mydshDatabase/status') {
        return { supported: true, connections: [buildPgProfile({ database: null })], busyIds: [] }
      }
      if (method === 'mydshDatabase/databases') {
        return ['czxf', 'postgres', 'campus_meal_test']
      }
      if (method === 'mydshDatabase/schemas') {
        if (args.catalog === 'campus_meal_test') {
          throw new Error('permission denied for database "campus_meal_test"')
        }
        return ['public']
      }
      if (method === 'mydshDatabase/tables') {
        return [{ name: 'orders', kind: 'table' }]
      }
      return undefined
    })

    render(renderDatabaseWorkbenchElement())
    const openBtn = await screen.findByRole('button', { name: '打开连接 pgtest' })
    expect(document.querySelector('[data-connection-state="connected"]')).toBeNull()

    fireEvent.click(openBtn)
    await waitFor(() => {
      expect(document.querySelector('[data-database-table="orders"]')).not.toBeNull()
    })
    expect(
      document.querySelector('[data-database-connection="pg"] [data-connection-state="connected"]'),
    ).not.toBeNull()
    expect(
      document.querySelector('[data-database-catalog="czxf"] [data-catalog-state="connected"]'),
    ).not.toBeNull()
    expect(
      document.querySelector('[data-database-catalog="postgres"] [data-catalog-state="connected"]'),
    ).toBeNull()
    expect(
      document.querySelector('.database-heading [data-connection-state="connected"]'),
    ).not.toBeNull()

    fireEvent.click(document.querySelector('[data-database-catalog="campus_meal_test"]')!)
    await waitFor(() => {
      expect(
        document.querySelector('.app-alert--floating.app-alert--error')?.textContent,
      ).toContain('permission denied for database "campus_meal_test"')
    })
    expect(document.querySelector('.connections-content .ant-alert')).toBeNull()
    expect(
      document.querySelector(
        '[data-database-catalog="campus_meal_test"] [data-catalog-state="error"]',
      ),
    ).not.toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '断开连接 pgtest' }))
    await waitFor(() => {
      expect(remoteMock.call).toHaveBeenCalledWith(
        'mydshDatabase/close',
        { id: 'pg' },
        expect.anything(),
      )
    })
    expect(
      document.querySelector('[data-database-connection="pg"] [data-connection-state="connected"]'),
    ).toBeNull()
    expect(
      document.querySelector('.database-heading [data-connection-state="disconnected"]'),
    ).not.toBeNull()
    expect(screen.getByLabelText('当前数据库对象').textContent).toBe('pgtest')
  })

  it('resolveConnectionState 在已连入执行查询时维持 connected，未加载结构前为 connecting', () => {
    expect(
      resolveConnectionState({
        profile: buildPgProfile(),
        view: { catalogs: ['postgres'], schemas: ['public'], connectionError: null },
        connectingId: 'pg',
        busyIds: ['pg'],
      }),
    ).toBe('connected')

    expect(
      resolveConnectionState({
        profile: buildPgProfile(),
        view: { catalogs: null, schemas: null, connectionError: null },
        connectingId: 'pg',
        busyIds: [],
      }),
    ).toBe('connecting')
  })

  it('主区位于浏览器视图时点击侧栏连接会自动切回数据库主区', async () => {
    remoteMock.call.mockImplementation(async (method: string) => {
      if (method === 'mydshDatabase/status') {
        return { supported: true, connections: [buildPgProfile()], busyIds: [] }
      }
      return undefined
    })
    remoteMock.snapshot = {
      activeView: 'browser',
      navigationView: 'database',
      projects: [],
      selectedProjectId: null,
    }

    render(renderDatabaseWorkbenchElement())
    await waitFor(() => {
      expect(document.querySelector('[data-database-connection="pg"]')).not.toBeNull()
    })
    fireEvent.click(document.querySelector('[data-database-connection="pg"]')!)
    expect(remoteMock.setView).toHaveBeenCalledWith('database')
  })
})
