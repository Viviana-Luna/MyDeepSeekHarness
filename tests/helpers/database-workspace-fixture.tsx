/**
 * 数据库工作区单元测试共享夹具（运行在 Vitest jsdom 环境）：
 * 提供 DatabaseProfile / DatabaseResult 构造器、带无动效 ConfigProvider 的完整工作区树渲染器，
 * 以及 jsdom 所需的 matchMedia 与 ResizeObserver 全局桩。
 */
import { ConfigProvider } from 'antd'
import { vi } from 'vitest'

import type {
  DatabaseProfile,
  DatabaseResult,
} from '../../packages/connections/database/types.d.ts'
import {
  ConnectionsProvider,
  ConnectionsSidebar,
} from '../../src/renderer/src/features/connections/ConnectionsProvider.tsx'
import { DatabaseWorkspace } from '../../src/renderer/src/features/connections/DatabaseWorkspace.tsx'

/** 构造用于工作区测试的标准数据库连接配置。 */
export function buildDatabaseProfile(
  id: string,
  overrides: Partial<DatabaseProfile> = {},
): DatabaseProfile {
  return {
    id,
    revision: 1,
    engine: 'mysql',
    name: `连接 ${id}`,
    host: 'localhost',
    port: 3306,
    username: 'reader',
    database: 'app',
    filePath: null,
    tlsEnabled: false,
    tlsServerName: '',
    tlsCa: '',
    sshConnectionId: null,
    environment: '',
    projectId: null,
    disabled: false,
    credentialConfigured: true,
    agentAccess: {
      enabled: true,
      mode: 'full',
      tableRules: [],
    },
    ...overrides,
  }
}

/** 构造单列单行的数据库查询或预览结果集。 */
export function buildDatabaseResult(
  value: string,
  column: { readonly name: string; readonly type: string } = { name: 'id', type: 'bigint' },
): DatabaseResult {
  return {
    columns: [{ name: column.name, type: column.type }],
    rows: [[value]],
    rowCount: 1,
    bytes: 12,
    truncated: false,
    elapsedMs: 2,
  }
}

/** 返回关闭 Ant Design 动效的完整数据库侧栏与主工作区组合节点。 */
export function renderDatabaseWorkbenchElement() {
  return (
    <ConfigProvider theme={{ token: { motion: false } }}>
      <ConnectionsProvider>
        <ConnectionsSidebar />
        <DatabaseWorkspace />
      </ConnectionsProvider>
    </ConfigProvider>
  )
}

/** 为 Ant Design 树与弹窗组件注入 jsdom 缺失的 matchMedia 与 ResizeObserver 桩。 */
export function stubDatabaseDomGlobals(): void {
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({
      matches: false,
      media: '',
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  )
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
}
