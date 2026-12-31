/**
 * SQLite 真实驱动（node:sqlite + Worker 隔离）端到端测试（运行在 Vitest Node 进程）：
 * 验证桌面连接测试与结构读取、64 位大整数与 BLOB 保真、无残留文件锁、事务性 DDL 整体回滚、
 * 长查询 AbortSignal 立即终止 Worker，以及 MYDSH_HOME 内部路径与符号链接逃逸封禁。
 * 临时数据库目录、Cordis 上下文与环境变量均在 afterEach 中逆序还原。
 */
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { ConnectionAccess } from '../packages/connections/access/lib/index.js'
import { DatabaseConnections } from '../packages/connections/database/lib/index.js'
import {
  executeSqliteDatabaseBatch,
  readSqliteDatabase,
} from '../packages/connections/database/src/drivers/sqlite-driver.ts'
import { validateSqliteFilePath } from '../packages/connections/database/src/drivers/sqlite-path.ts'
import { admitMutateStatements } from '../packages/connections/database/src/write-query.ts'
import { SshConnections } from '../packages/connections/ssh/lib/index.js'
import { LocalCredentialProvider } from '../packages/credentials/credentials-local/lib/index.js'

const teardownStack = []

afterEach(async () => {
  const pending = teardownStack.splice(0).toReversed()
  await pending.reduce((chain, task) => chain.then(() => task()), Promise.resolve())
})

async function createSampleSqliteDatabase() {
  const dir = await mkdtemp(join(tmpdir(), 'mydsh-sqlite-e2e-'))
  teardownStack.push(() =>
    rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }),
  )
  const dbPath = join(dir, 'sample.db')
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`
      CREATE TABLE items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        big_id INTEGER NOT NULL,
        raw_blob BLOB,
        note TEXT
      );
      CREATE INDEX idx_items_note ON items(note);
      CREATE VIEW item_notes AS SELECT id, note FROM items WHERE note IS NOT NULL;
      INSERT INTO items (big_id, raw_blob, note) VALUES
        (9007199254740993, X'DEADBEEF', 'alpha'),
        (42, NULL, NULL);
    `)
  } finally {
    db.close()
  }
  return { dir, dbPath }
}

function buildSqliteProfile(filePath) {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    revision: 1,
    engine: 'sqlite',
    name: 'SQLite Worker 验证',
    host: '',
    port: 0,
    username: '',
    database: null,
    filePath,
    tlsEnabled: false,
    tlsServerName: '',
    tlsCa: '',
    sshConnectionId: null,
    environment: '',
    projectId: null,
    disabled: false,
    credentialConfigured: true,
    agentAccess: { enabled: true, mode: 'full', tableRules: [] },
  }
}

describe.skipIf(process.platform !== 'darwin' && process.platform !== 'win32')(
  'SQLite 真实驱动、事务回滚与路径隔离',
  () => {
    it('完整支持结构查询、大整数与 BLOB 保真、手动查询硬边界且操作后无文件锁', async () => {
      const { dir, dbPath } = await createSampleSqliteDatabase()
      const ctx = new Context()
      teardownStack.push(() => ctx.fiber.dispose())

      ctx.provide('mydshConnectionSystem', {
        token: '桌面窗口凭证',
        call: async method => {
          if (method === 'database.pick-sqlite') return { path: dbPath }
          throw new Error(`不应请求凭据解密: ${method}`)
        },
      })
      await ctx
        .plugin(LocalCredentialProvider, { path: join(dir, 'credentials.yaml'), watch: false })
        .await()
      await ctx.plugin(ConnectionAccess).await()
      await ctx.plugin(SshConnections).await()
      await ctx.plugin(DatabaseConnections).await()

      expect(await ctx.mydshDatabase.pickSqliteFile('桌面窗口凭证')).toBe(dbPath)

      const saved = await ctx.mydshDatabase.save('桌面窗口凭证', {
        id: null,
        revision: null,
        engine: 'sqlite',
        name: '本地业务 SQLite',
        host: '',
        port: 0,
        username: '',
        database: null,
        filePath: dbPath,
        tlsEnabled: false,
        tlsServerName: '',
        tlsCa: '',
        sshConnectionId: null,
        environment: '测试',
        projectId: null,
        disabled: false,
        agentAccess: { enabled: true, mode: 'full', tableRules: [] },
      })
      expect(saved.engine).toBe('sqlite')
      expect(saved.credentialConfigured).toBe(true)

      const signal = AbortSignal.timeout(5000)
      const tested = await ctx.mydshDatabase.test('桌面窗口凭证', saved.id, signal)
      expect(tested.serverVersion).toMatch(/^SQLite \d+/u)
      expect(await ctx.mydshDatabase.databases('桌面窗口凭证', saved.id, signal)).toEqual(['main'])
      expect(await ctx.mydshDatabase.schemas('桌面窗口凭证', saved.id, null, signal)).toEqual([
        'main',
      ])
      expect(
        await ctx.mydshDatabase.tables('桌面窗口凭证', saved.id, null, 'main', signal),
      ).toEqual([
        { name: 'item_notes', kind: 'view' },
        { name: 'items', kind: 'table' },
      ])
      expect(
        await ctx.mydshDatabase.columns('桌面窗口凭证', saved.id, null, 'main', 'items', signal),
      ).toEqual([
        { name: 'id', type: 'INTEGER', nullable: false, key: 'PRI' },
        { name: 'big_id', type: 'INTEGER', nullable: false, key: '' },
        { name: 'raw_blob', type: 'BLOB', nullable: true, key: '' },
        { name: 'note', type: 'TEXT', nullable: true, key: '' },
      ])

      const preview = await ctx.mydshDatabase.preview(
        '桌面窗口凭证',
        saved.id,
        null,
        'main',
        'items',
        0,
        10,
        signal,
      )
      expect(preview.rows).toEqual([
        ['1', '9007199254740993', '0xdeadbeef', 'alpha'],
        ['2', '42', null, null],
      ])

      const columns = await DatabaseConnections.readStructure(ctx.mydshDatabase, saved.id, {
        structure: { action: 'columns', schema: 'main', table: 'items', offset: 0, limit: 10 },
        signal,
      })
      expect(columns.rows[0]).toEqual(['id', 'INTEGER', 'NO', 'PRI'])

      const indexes = await DatabaseConnections.readStructure(ctx.mydshDatabase, saved.id, {
        structure: { action: 'indexes', schema: 'main', table: 'items', offset: 0, limit: 10 },
        signal,
      })
      expect(indexes.rows).toEqual([['idx_items_note', 'note', '1', '1']])

      await expect(
        ctx.mydshDatabase.query(
          '桌面窗口凭证',
          saved.id,
          null,
          'main',
          'DELETE FROM items',
          signal,
        ),
      ).rejects.toThrow('只读子集')
      await expect(
        ctx.mydshDatabase.query(
          '桌面窗口凭证',
          saved.id,
          null,
          'main',
          'SELECT * FROM sqlite_master',
          signal,
        ),
      ).rejects.toThrow('系统保留表')

      await expect(rm(dbPath)).resolves.toBeUndefined()
    })

    it('批次中后置语句报错时回滚前置 DDL，且中止信号能快速终止 Worker 递归查询', async () => {
      const { dbPath } = await createSampleSqliteDatabase()
      const profile = buildSqliteProfile(dbPath)

      const statements = admitMutateStatements(
        {
          statements: [
            'CREATE TABLE created_before_fail (id INTEGER PRIMARY KEY)',
            'INSERT INTO items (big_id) VALUES (NULL)',
          ],
        },
        'main',
        'sqlite',
      )
      await expect(
        executeSqliteDatabaseBatch({
          profile,
          statements,
          signal: AbortSignal.timeout(5000),
        }),
      ).rejects.toThrow('已自动回滚整个批次')

      const checkTable = await readSqliteDatabase({
        profile,
        sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'created_before_fail'",
        values: [],
        limit: 10,
        signal: AbortSignal.timeout(5000),
      })
      expect(checkTable.rows).toEqual([])

      const abortController = new AbortController()
      setTimeout(() => abortController.abort(new Error('用户主动中止')), 80)
      const startedAt = Date.now()
      await expect(
        readSqliteDatabase({
          profile,
          sql: 'WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 100000000) SELECT SUM(x) FROM cnt',
          values: [],
          limit: 10,
          signal: abortController.signal,
        }),
      ).rejects.toThrow('用户主动中止')
      expect(Date.now() - startedAt).toBeLessThan(3000)
    })

    it('拦截 MYDSH_HOME 内部路径、大小写变体、符号链接逃逸、WAL 文件、目录与非本地路径', async () => {
      const protectedHome = await mkdtemp(join(tmpdir(), 'mydsh-protected-home-'))
      const externalDir = await mkdtemp(join(tmpdir(), 'mydsh-outside-sqlite-'))
      teardownStack.push(
        () => rm(protectedHome, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }),
        () => rm(externalDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }),
      )

      const internalDb = join(protectedHome, 'sessions.db')
      const validDb = join(externalDir, 'valid.db')
      const walFile = join(externalDir, 'valid.db-wal')
      const escapedPath =
        process.platform === 'win32'
          ? join(externalDir, 'escape-dir', 'sessions.db')
          : join(externalDir, 'escape.db')

      await writeFile(internalDb, '')
      await writeFile(validDb, '')
      await writeFile(walFile, '')
      if (process.platform === 'win32') {
        await symlink(protectedHome, join(externalDir, 'escape-dir'), 'junction')
      } else {
        await symlink(internalDb, escapedPath)
      }

      const previousHome = process.env.MYDSH_HOME
      process.env.MYDSH_HOME = protectedHome
      teardownStack.push(async () => {
        if (previousHome === undefined) delete process.env.MYDSH_HOME
        else process.env.MYDSH_HOME = previousHome
      })

      await expect(validateSqliteFilePath(internalDb)).rejects.toThrow('禁止访问 MyDSH 内部数据')
      if (process.platform === 'darwin' || process.platform === 'win32') {
        const upperCaseHome = protectedHome.replace(
          /mydsh-protected-home-/u,
          'MYDSH-PROTECTED-HOME-',
        )
        await expect(
          validateSqliteFilePath(join(upperCaseHome, 'nested/future.db')),
        ).rejects.toThrow('禁止访问 MyDSH 内部数据')
      }
      await expect(validateSqliteFilePath(escapedPath)).rejects.toThrow('符号链接')
      await expect(validateSqliteFilePath(walFile)).rejects.toThrow('-wal')
      await expect(validateSqliteFilePath(externalDir)).rejects.toThrow('普通文件')
      await expect(validateSqliteFilePath('relative.db')).rejects.toThrow('绝对路径')
      await expect(validateSqliteFilePath(':memory:')).rejects.toThrow('本地磁盘文件路径')
    })
  },
)
