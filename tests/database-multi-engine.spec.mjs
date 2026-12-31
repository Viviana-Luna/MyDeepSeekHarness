/**
 * 多数据库引擎方言、词法安全与跨平台兼容单元测试（运行在 Vitest Node 进程）：
 * 覆盖 MySQL/MariaDB/PostgreSQL/SQLite 四引擎默认参数、词法逃逸拦截、系统库与服务端函数阻断、
 * macOS/Windows 平台开放与遗留连接兼容、remote-controller 入口校验、PG 四层结构查询与表规则隔离。
 * 每个用例在 afterEach/finally 中清理模拟 IPC 处理器、临时目录与 Cordis 上下文。
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DatabaseConnections } from '../packages/connections/database/lib/index.js'
import {
  databaseStructureItems,
  databaseStructureQuery,
  filterStructureRows,
} from '../packages/connections/database/src/agent-structure.ts'
import {
  buildDesktopColumnsQuery,
  buildDesktopDatabasesQuery,
  buildDesktopSchemasQuery,
  buildDesktopTablesQuery,
  connectionDatabaseForRun,
  defaultDatabaseForEngine,
  defaultPortForEngine,
  formatVersionLabel,
  isSupportedConnectionPlatform,
  isSystemSchema,
  normalizeEngine,
  quoteIdentifier,
} from '../packages/connections/database/src/dialect.ts'
import { applyMysqlReadTimeout } from '../packages/connections/database/src/drivers/mysql-driver.ts'
import {
  assertGeneralDatabaseSqlAllowed,
  classifyDatabaseSqlBatch,
} from '../packages/connections/database/src/query-execution.ts'
import {
  admitReadQueries,
  admitReadQuery,
} from '../packages/connections/database/src/read-query.ts'
import {
  scanSqlTokens,
  splitSqlStatements,
} from '../packages/connections/database/src/sql-tokens.ts'
import {
  assertPostgresTableRuleCatalogBoundary,
  resolveAgentSqlScope,
} from '../packages/connections/database/src/tools-format.ts'
import { admitMutateStatements } from '../packages/connections/database/src/write-query.ts'
import { SshConnections } from '../packages/connections/ssh/lib/index.js'
import { LocalCredentialProvider } from '../packages/credentials/credentials-local/lib/index.js'
import { installRemoteController } from '../src/main/runtime/remote-controller.ts'

const { registeredHandlers } = vi.hoisted(() => ({
  registeredHandlers: new Map(),
}))

vi.mock('electron', () => ({
  default: { safeStorage: { isEncryptionAvailable: () => true } },
  ipcMain: {
    handle: (channel, handler) => {
      registeredHandlers.set(channel, handler)
    },
    removeHandler: channel => {
      registeredHandlers.delete(channel)
    },
  },
  dialog: { showOpenDialog: vi.fn() },
}))

afterEach(() => {
  vi.restoreAllMocks()
  registeredHandlers.clear()
})

function buildSaveRequest(overrides = {}) {
  return {
    id: null,
    revision: null,
    name: '测试连接',
    host: '127.0.0.1',
    port: 3306,
    username: 'tester',
    database: null,
    tlsEnabled: false,
    tlsServerName: '',
    tlsCa: '',
    sshConnectionId: null,
    environment: '',
    projectId: null,
    disabled: false,
    ...overrides,
  }
}

function buildPgProfile(overrides = {}) {
  return {
    id: 'pg-fixture',
    revision: 1,
    engine: 'postgresql',
    name: 'pg',
    host: '127.0.0.1',
    port: 5432,
    username: 'u',
    database: 'postgres',
    filePath: null,
    tlsEnabled: false,
    tlsServerName: '',
    tlsCa: '',
    sshConnectionId: null,
    environment: '',
    projectId: null,
    disabled: false,
    credentialConfigured: true,
    agentAccess: { enabled: true, mode: 'full', tableRules: [] },
    ...overrides,
  }
}

describe('多引擎方言、词法与 SQL 硬边界', () => {
  it('正确推导各引擎默认端口、默认库、标识符引用与版本展示文本', () => {
    expect(normalizeEngine(undefined)).toBe('mysql')
    expect(defaultPortForEngine('postgresql')).toBe(5432)
    expect(defaultPortForEngine('mariadb')).toBe(3306)
    expect(defaultPortForEngine('sqlite')).toBe(0)
    expect(defaultDatabaseForEngine('postgresql')).toBe('postgres')
    expect(quoteIdentifier('order"items', 'postgresql')).toBe('"order""items"')
    expect(quoteIdentifier('order`items', 'mariadb')).toBe('`order``items`')
    expect(formatVersionLabel('postgresql', 'PostgreSQL 15.10 on aarch64-pc-linux-gnu')).toBe(
      'PostgreSQL 15.10',
    )
    expect(formatVersionLabel('sqlite', '3.50.4')).toBe('SQLite 3.50.4')
    expect(formatVersionLabel('mariadb', '11.4.2-MariaDB')).toBe('11.4.2-MariaDB')
  })

  it('PostgreSQL 与 SQLite 词法拒绝反斜杠逃逸、反引号、美元/E/Unicode 转义与 # 伪注释', () => {
    // PG/SQLite 中反斜杠不转义单引号，切分必须识别字面量已闭合而非吞并后续 DROP 语句。
    const split = splitSqlStatements("SELECT 'foo\\' ; DROP TABLE users", 10, 'postgresql')
    expect(split.map(entry => entry.raw)).toEqual(["SELECT 'foo\\'", 'DROP TABLE users'])

    expect(() => scanSqlTokens("SELECT 'foo\\' bar'", 100, 'postgresql')).toThrow('未闭合')
    expect(() => splitSqlStatements('SELECT `id` FROM users', 10, 'postgresql')).toThrow('反引号')
    expect(() => splitSqlStatements('SELECT $$hello$$', 10, 'postgresql')).toThrow('美元定界')
    expect(() => splitSqlStatements("SELECT E'\\x41'", 10, 'postgresql')).toThrow('扩展转义')

    for (const unicodeQuery of [
      'SELECT * FROM U&"pg_c\\0061talog".pg_tables',
      "SELECT u&'\\0061bc'",
    ]) {
      expect(() => scanSqlTokens(unicodeQuery, 100, 'postgresql')).toThrow('Unicode')
      expect(() => splitSqlStatements(unicodeQuery, 10, 'postgresql')).toThrow('Unicode')
      expect(() => classifyDatabaseSqlBatch(unicodeQuery, 10, 'postgresql')).toThrow('Unicode')
    }

    expect(() => scanSqlTokens("SELECT 1 # 'unterminated", 100, 'postgresql')).toThrow('未闭合')

    const nestedCommentBatch = classifyDatabaseSqlBatch(
      "/* outer /* inner */ */ SELECT id::text, name FROM public.users WHERE name ILIKE 'a%'",
      10,
      'postgresql',
    )
    expect(nestedCommentBatch.mode).toBe('read')
  })

  it('PostgreSQL 支持 ILIKE/ON CONFLICT/SCHEMA/DROP INDEX，拦截 COPY、文件函数、写 EXPLAIN 与系统库', () => {
    expect(isSystemSchema('pg_catalog', 'postgresql')).toBe(true)
    expect(isSystemSchema('pg_temp_3', 'postgresql')).toBe(true)
    expect(isSystemSchema('public', 'postgresql')).toBe(false)

    expect(
      admitReadQuery(
        'SELECT id::bigint, amount::numeric(10,2) FROM "users" WHERE email ILIKE \'a%\' LIMIT 10',
        'postgresql',
      ),
    ).toContain('ILIKE')

    const pgStatements = admitMutateStatements(
      {
        statements: [
          'CREATE SCHEMA IF NOT EXISTS analytics',
          "INSERT INTO analytics.metrics (k, v) VALUES ('hits', 1) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v + 1 RETURNING k",
          'DROP INDEX IF EXISTS analytics.idx_metrics_k',
        ],
      },
      'public',
      'postgresql',
    )
    expect(pgStatements).toHaveLength(3)
    expect(pgStatements[0].risks[0]).toContain('事务中执行')

    expect(() =>
      assertGeneralDatabaseSqlAllowed("COPY users TO '/tmp/out.csv'", 'public', 'postgresql'),
    ).toThrow('不允许通过模型执行 COPY')
    expect(() =>
      assertGeneralDatabaseSqlAllowed("SELECT pg_read_file('/etc/passwd')", 'public', 'postgresql'),
    ).toThrow('服务端文件')
    expect(() =>
      assertGeneralDatabaseSqlAllowed('EXPLAIN ANALYZE DELETE FROM users', 'public', 'postgresql'),
    ).toThrow('只读查询')
    expect(() =>
      assertGeneralDatabaseSqlAllowed('CREATE DATABASE another_db', 'public', 'postgresql'),
    ).toThrow('单连接仅绑定一个数据库')
    expect(() =>
      admitReadQueries('SELECT * FROM pg_catalog.pg_tables', 'public', 'postgresql'),
    ).toThrow('系统库')
  })

  it('SQLite 拦截 PRAGMA/ATTACH/VACUUM/sqlite_* 与引号包裹服务端函数，放行 REPLACE 与 DROP INDEX', () => {
    for (const forbidden of [
      "ATTACH DATABASE '/tmp/other.db' AS ext",
      'PRAGMA table_info(users)',
      "VACUUM INTO '/tmp/dump.db'",
      'TRUNCATE TABLE users',
    ]) {
      expect(() => classifyDatabaseSqlBatch(forbidden, 10, 'sqlite')).toThrow()
    }

    expect(() =>
      assertGeneralDatabaseSqlAllowed('SELECT name FROM "sqlite_master"', 'main', 'sqlite'),
    ).toThrow('系统保留表')
    expect(() =>
      admitMutateStatements(
        { statements: ['CREATE VIEW v AS SELECT "pg_read_file"(\'/etc/passwd\')'] },
        'public',
        'postgresql',
      ),
    ).toThrow('受限服务端函数')
    expect(() =>
      admitMutateStatements(
        { statements: ['CREATE TABLE t (x TEXT DEFAULT "load_extension"(\'ext\'))'] },
        'main',
        'sqlite',
      ),
    ).toThrow('受限服务端函数')

    const sqliteBatch = admitMutateStatements(
      {
        statements: [
          "INSERT OR REPLACE INTO kv (k, v) VALUES ('a', '1')",
          'DROP INDEX IF EXISTS main.idx_kv_v',
        ],
      },
      'main',
      'sqlite',
    )
    expect(sqliteBatch).toHaveLength(2)
  })
})

describe('跨平台支持、历史记录兼容与结构查询边界', () => {
  it('开放 darwin 与 win32 平台，拒绝 linux', () => {
    expect(isSupportedConnectionPlatform('darwin')).toBe(true)
    expect(isSupportedConnectionPlatform('win32')).toBe(true)
    expect(isSupportedConnectionPlatform('linux')).toBe(false)
  })

  it('win32 下 SSH/数据库服务可用，旧记录自动补全 mysql 引擎且禁止编辑时切换引擎', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'mydsh-win32-compat-'))
    const sqlitePath = join(tempDir, 'local.db')
    await writeFile(sqlitePath, '')
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    const ctx = new Context()

    try {
      ctx.provide('mydshConnectionSystem', {
        token: '窗口凭证',
        call: async () => ({ sealed: 'envelope' }),
      })
      await ctx
        .plugin(LocalCredentialProvider, { path: join(tempDir, 'credentials.yaml'), watch: false })
        .await()
      await ctx.plugin(SshConnections).await()
      await ctx.plugin(DatabaseConnections).await()

      expect((await ctx.mydshSsh.status('窗口凭证')).supported).toBe(true)
      const saved = await ctx.mydshDatabase.save(
        '窗口凭证',
        buildSaveRequest({ name: '遗留连接', password: 'pw' }),
      )

      await ctx.credentials.modifyRecord(`mydsh-database/connection-${saved.id}`, async current => {
        const legacyProfile = { ...current.payload.profile }
        delete legacyProfile.engine
        delete legacyProfile.filePath
        return { ...current, payload: { ...current.payload, profile: legacyProfile } }
      })

      const status = await ctx.mydshDatabase.status('窗口凭证')
      expect(status.supported).toBe(true)
      expect(status.connections[0]).toMatchObject({ engine: 'mysql', filePath: null })

      await expect(
        ctx.mydshDatabase.save(
          '窗口凭证',
          buildSaveRequest({
            id: saved.id,
            revision: saved.revision,
            engine: 'sqlite',
            name: '试图篡改',
            host: '',
            port: 0,
            username: '',
            filePath: sqlitePath,
          }),
        ),
      ).rejects.toThrow('不支持更改已有连接的数据库类型')
    } finally {
      await ctx.fiber.dispose()
      platformSpy.mockRestore()
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('remote-controller 入口校验引擎白名单、SQLite 附属字段禁止项与实例名参数', async () => {
    const windowStub = {
      isDestroyed: () => false,
      webContents: { send: vi.fn(), on: vi.fn(), removeListener: vi.fn() },
    }
    const runtimeStub = {
      getState: () => ({ kind: 'ready' }),
      subscribe: () => () => {},
      call: vi.fn(async () => ({ ok: true, value: { supported: true } })),
      follow: vi.fn(async () => {}),
    }
    const dispose = installRemoteController(windowStub, runtimeStub, () => {})

    try {
      const invoke = registeredHandlers.get('mydsh:remote:call')
      const sqliteBase = buildSaveRequest({
        engine: 'sqlite',
        name: 'local',
        host: '',
        port: 0,
        username: '',
        filePath: '/tmp/ok.db',
      })

      await expect(invoke({}, 'mydshDatabase/pickSqliteFile', {})).resolves.toEqual({
        supported: true,
      })
      await expect(invoke({}, 'mydshDatabase/save', { request: sqliteBase })).resolves.toEqual({
        supported: true,
      })

      await expect(
        invoke({}, 'mydshDatabase/save', {
          request: buildSaveRequest({ engine: 'oracle', name: 'bad', port: 1521 }),
        }),
      ).rejects.toThrow('不支持的数据库类型')

      await expect(
        invoke({}, 'mydshDatabase/save', {
          request: { ...sqliteBase, name: 'bad-tls', tlsEnabled: true },
        }),
      ).rejects.toThrow('SQLite 本地数据库路径或附属参数无效')

      await expect(
        invoke({}, 'mydshDatabase/save', {
          request: { ...sqliteBase, name: 'bad-password', password: 'secret' },
        }),
      ).rejects.toThrow('SQLite 本地数据库路径或附属参数无效')

      const validId = '00000000-0000-4000-8000-000000000001'
      await expect(invoke({}, 'mydshDatabase/databases', { id: validId })).resolves.toEqual({
        supported: true,
      })
      await expect(
        invoke({}, 'mydshDatabase/schemas', { id: validId, catalog: 'campus_meal' }),
      ).resolves.toEqual({ supported: true })
      await expect(
        invoke({}, 'mydshDatabase/schemas', { id: validId, catalog: '' }),
      ).rejects.toThrow('数据库实例名称无效')
    } finally {
      dispose()
    }
  })

  it('PostgreSQL 四层结构查询与 MySQL 超时变量 1193 自动回退保持一致', async () => {
    const pgDbSql = buildDesktopDatabasesQuery('postgresql').sql
    expect(pgDbSql).toContain('pg_database')
    expect(pgDbSql).toContain('WHERE datistemplate = false AND datallowconn = true ORDER BY')
    expect(pgDbSql).toContain(
      "ORDER BY CASE WHEN pg_catalog.has_database_privilege(oid, 'CONNECT') THEN 0 ELSE 1 END",
    )
    expect(pgDbSql).toContain("CASE WHEN datname = 'postgres' THEN 1 ELSE 0 END")

    expect(buildDesktopSchemasQuery('postgresql').sql).toContain(
      "WHEN schema_name = 'public' THEN 0",
    )
    expect(buildDesktopSchemasQuery('mysql').sql).toContain('information_schema.SCHEMATA')
    expect(buildDesktopTablesQuery('postgresql', 'app').sql).toContain('pg_catalog.pg_matviews')
    expect(buildDesktopColumnsQuery('postgresql', 'app', 'mv_daily').sql).toContain(
      'pg_catalog.pg_attribute',
    )

    const pgProfile = buildPgProfile()
    expect(connectionDatabaseForRun(pgProfile, 'public', { catalog: 'campus_meal' })).toBe(
      'campus_meal',
    )
    expect(
      connectionDatabaseForRun({ ...pgProfile, engine: 'mysql', database: 'deleted_db' }, null, {
        omitDefaultDatabase: true,
      }),
    ).toBeNull()

    const access = pgProfile.agentAccess
    const dbPlan = databaseStructureQuery(
      access,
      { action: 'databases', offset: 0, limit: 20 },
      undefined,
      'postgresql',
    )
    expect(dbPlan.sql).toContain('pg_database')
    expect(dbPlan.sql).toContain("has_database_privilege(oid, 'CONNECT')")

    expect(
      filterStructureRows(
        access,
        { action: 'databases', offset: 0, limit: 20 },
        [['campus_meal'], ['template0']],
        { engine: 'postgresql' },
      ),
    ).toEqual([['campus_meal']])

    expect(
      databaseStructureItems('tables', [
        ['orders', 'BASE TABLE'],
        ['mv_daily', 'MATERIALIZED VIEW'],
      ]),
    ).toEqual([
      { name: 'orders', kind: 'table' },
      { name: 'mv_daily', kind: 'materialized_view' },
    ])

    expect(() =>
      databaseStructureQuery(
        access,
        { action: 'schemas', database: 'template1', offset: 0, limit: 20 },
        undefined,
        'postgresql',
      ),
    ).toThrow('系统模板库')

    expect(
      resolveAgentSqlScope(pgProfile, { database: 'campus_meal', schema: 'analytics' }),
    ).toEqual({
      catalog: 'campus_meal',
      defaultSchema: 'analytics',
    })

    const executedSql = []
    const fallbackConn = {
      promise: () => ({
        query: async ({ sql }) => {
          executedSql.push(sql)
          if (executedSql.length === 1) {
            throw Object.assign(new Error('Unknown system variable'), { errno: 1193 })
          }
          return [[]]
        },
      }),
    }
    await applyMysqlReadTimeout(fallbackConn, { ...pgProfile, engine: 'mysql' })
    expect(executedSql).toEqual([
      'SET SESSION max_execution_time = 20000',
      'SET SESSION max_statement_time = 20',
    ])
  })

  it('阻断首尾空白库名、系统 Schema 与跨物理库表规则越界，并校验 PG 权限与主键列切片', () => {
    const scopedPg = buildPgProfile({
      id: 'pg-2',
      database: 'app_db',
      agentAccess: {
        enabled: true,
        mode: 'readonly',
        tableRules: [
          {
            schema: 'public',
            table: 'orders',
            select: true,
            insert: false,
            update: false,
            delete: false,
            ddl: false,
          },
        ],
      },
    })
    const access = scopedPg.agentAccess

    expect(() => resolveAgentSqlScope(scopedPg, { database: ' template1 ' })).toThrow('首尾空白')
    expect(() => resolveAgentSqlScope(scopedPg, { schema: 'pg_catalog' })).toThrow('系统库')
    expect(() =>
      databaseStructureQuery(
        access,
        { action: 'schemas', database: ' template1 ', offset: 0, limit: 20 },
        undefined,
        'postgresql',
      ),
    ).toThrow('首尾空白')
    expect(() =>
      databaseStructureQuery(
        access,
        { action: 'schemas', database: 'other_db', offset: 0, limit: 20 },
        undefined,
        'mysql',
      ),
    ).toThrow('不接受 database 参数')

    expect(() => assertPostgresTableRuleCatalogBoundary(scopedPg, 'other_db')).toThrow('表级规则')
    expect(() => assertPostgresTableRuleCatalogBoundary(scopedPg, 'app_db')).not.toThrow()
    expect(() => resolveAgentSqlScope(scopedPg, { database: 'other_db' })).toThrow('表级规则')

    const tablesSql = databaseStructureQuery(
      access,
      { action: 'tables', schema: 'public', offset: 0, limit: 20 },
      undefined,
      'postgresql',
    ).sql
    expect(tablesSql).toContain("c.relkind = 'm'")
    expect(tablesSql).toContain('has_table_privilege')

    const columnsSql = databaseStructureQuery(
      access,
      { action: 'columns', schema: 'public', table: 'orders', offset: 0, limit: 20 },
      undefined,
      'postgresql',
    ).sql
    expect(columnsSql).toContain("c.relkind IN ('r', 'p', 'v', 'm', 'f')")
    expect(columnsSql).toContain('has_any_column_privilege')
    expect(columnsSql).toContain('(ix.indkey::int2[])[1:ix.indnkeyatts]')
    expect(buildDesktopColumnsQuery('postgresql', 'public', 'orders').sql).toContain(
      '(ix.indkey::int2[])[1:ix.indnkeyatts]',
    )
  })
})
