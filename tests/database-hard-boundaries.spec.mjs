/**
 * 数据库安全硬边界回归测试（运行在 Vitest Node 进程）：
 * 验证系统库、服务端文件函数、表空间与特权对象、CTE 写入分类、提权期间版本漂移拦截、
 * 子 Agent 拒绝以及高危破坏性语句强制逐次确认均不可被会话提权绕过。
 * 每个用例结束后通过 disposeDatabaseFixtures() 释放 Cordis 容器。
 */
import { afterEach, describe, expect, it } from 'vitest'
import {
  agentAccess,
  createFixture,
  disposeDatabaseFixtures,
  transport,
} from './helpers/database-agent-fixture.mjs'

afterEach(disposeDatabaseFixtures)

function runSequentially(items, step) {
  return items.reduce((chain, item) => chain.then(() => step(item)), Promise.resolve())
}

const HARD_BLOCKED_QUERIES = [
  'DROP DATABASE mysql',
  'DROP SCHEMA IF EXISTS sys',
  'ALTER DATABASE mysql CHARACTER SET utf8mb4',
  'CREATE DATABASE IF NOT EXISTS performance_schema',
  "CREATE TABLE orders.evil (id INT) DATA DIRECTORY = '/tmp'",
  "CREATE TABLE orders.evil (id INT) INDEX DIRECTORY = '/tmp'",
  'ALTER TABLE orders.order_records IMPORT TABLESPACE',
  'ALTER TABLE orders.order_records DISCARD TABLESPACE',
  "SHOW GRANTS FOR 'root'@'localhost'",
  "SHOW CREATE USER 'root'@'localhost'",
  'SHOW PRIVILEGES',
  'SHOW PLUGINS',
  'SHOW FULL PROCESSLIST',
  'SHOW VARIABLES',
  'SHOW CREATE PROCEDURE orders.demo',
  'EXPLAIN FOR CONNECTION 1',
  'SELECT /*!50000 1 */ FROM order_records',
  "SELECT LOAD_FILE('/etc/passwd')",
  "SELECT * FROM order_records INTO OUTFILE '/tmp/out.txt'",
]

const HARD_BLOCKED_MUTATIONS = [
  'DROP DATABASE mysql',
  'ALTER DATABASE sys CHARACTER SET utf8mb4',
  "CREATE TABLE orders.evil (id INT) DATA DIRECTORY = '/tmp'",
  'ALTER TABLE orders.order_records IMPORT TABLESPACE',
  "CREATE USER 'evil'@'%' IDENTIFIED BY '123'",
]

const DESTRUCTIVE_STATEMENTS = [
  'CREATE DATABASE mydsh_probe_tmp',
  'ALTER DATABASE mydsh_probe_tmp CHARACTER SET utf8mb4',
  'DROP DATABASE mydsh_probe_tmp',
  'DROP TABLE mydsh_elevate_demo',
  'DROP VIEW IF EXISTS v_orders',
  'TRUNCATE TABLE mydsh_elevate_demo',
  'DELETE FROM mydsh_elevate_demo',
  'UPDATE mydsh_elevate_demo SET id = 1',
  'WITH cte AS (SELECT id FROM mydsh_elevate_demo WHERE id = 1) UPDATE mydsh_elevate_demo SET id = 2',
]

describe('数据库不可绕过安全硬边界', () => {
  it('系统库、服务端文件与特权语句直接拒绝且永不进入提权，会话提权后依然拦截', async () => {
    const fixture = await createFixture({ agentAccess: agentAccess('readonly') })

    const systemSchemaCalls = [
      { connection_id: fixture.dbId, action: 'tables', schema: 'mysql' },
      {
        connection_id: fixture.dbId,
        action: 'columns',
        schema: 'information_schema',
        table: 'TABLES',
      },
      {
        connection_id: fixture.dbId,
        action: 'indexes',
        schema: 'performance_schema',
        table: 'threads',
      },
    ]
    await runSequentially(systemSchemaCalls, async args => {
      const res = await fixture.runTool('database_schema', args)
      expect(res.isError).toBe(true)
      expect(JSON.stringify(res.content)).toContain('PERMISSION_DENIED')
    })
    expect(fixture.prompts).toHaveLength(0)

    await runSequentially(HARD_BLOCKED_QUERIES, async sql => {
      const res = await fixture.runTool('database_query', { connection_id: fixture.dbId, sql })
      expect(res.isError, sql).toBe(true)
    })
    await runSequentially(HARD_BLOCKED_MUTATIONS, async sql => {
      const res = await fixture.runTool('database_mutate', { connection_id: fixture.dbId, sql })
      expect(res.isError, sql).toBe(true)
    })

    expect(fixture.prompts).toHaveLength(0)
    expect(transport.read).not.toHaveBeenCalled()
    expect(transport.readBatch).not.toHaveBeenCalled()
    expect(transport.mutateBatch).not.toHaveBeenCalled()

    fixture.setDecision('session')
    const elevated = await fixture.runTool('database_mutate', {
      connection_id: fixture.dbId,
      sql: 'CREATE TABLE IF NOT EXISTS orders.elevated_ok (id BIGINT PRIMARY KEY)',
    })
    expect(elevated.isError).toBe(false)
    expect(fixture.prompts).toHaveLength(1)

    const postElevationChecks = [
      'DROP DATABASE mysql',
      "SHOW GRANTS FOR 'root'@'localhost'",
      'ALTER TABLE orders.elevated_ok IMPORT TABLESPACE',
    ]
    await runSequentially(postElevationChecks, async sql => {
      const blocked = await fixture.runTool('database_query', { connection_id: fixture.dbId, sql })
      expect(blocked.isError, sql).toBe(true)
    })
    expect(fixture.prompts).toHaveLength(1)
  })

  it('CTE 写入按变更归类触发提权确认，无表规则批量变更支持 25 条语句一次提交', async () => {
    const fixture = await createFixture({ agentAccess: agentAccess('readonly') })
    fixture.setDecision('deny')

    const cteWrite = await fixture.runTool('database_query', {
      connection_id: fixture.dbId,
      sql: "WITH cte AS (SELECT id FROM order_records) UPDATE order_records SET status = 'done' WHERE id IN (SELECT id FROM cte)",
    })
    expect(cteWrite.isError).toBe(true)
    expect(JSON.stringify(cteWrite.content)).toContain('USER_REJECTED')
    expect(fixture.prompts).toHaveLength(1)
    expect(fixture.prompts[0].questions[0].header).toBe('数据库权限提权')
    expect(transport.readBatch).not.toHaveBeenCalled()
    expect(transport.mutateBatch).not.toHaveBeenCalled()

    fixture.setDecision('allow-once')
    const inserts = Array.from(
      { length: 25 },
      (_, idx) => `INSERT INTO order_records (name) VALUES ('row-${idx}')`,
    )
    const result = await fixture.runTool('database_mutate', {
      connection_id: fixture.dbId,
      statements: inserts,
    })
    expect(result.isError).toBe(false)
    expect(result.value.statement_count).toBe(25)
    expect(transport.mutateBatch).toHaveBeenCalledTimes(1)
  })

  it('提权等待期间连接 revision 变化则报错中止，子 Agent 无法访问或申请提权', async () => {
    const fixture = await createFixture({
      agentAccess: agentAccess('readonly', [
        {
          schema: 'orders',
          table: 'audit_logs',
          select: false,
          insert: false,
          update: false,
          delete: false,
          ddl: false,
        },
      ]),
    })

    fixture.setAnswerHook(async request => {
      fixture.dbStored.profile.revision += 1
      const question = request.questions[0]
      return { answers: [{ id: question.id, selected: [question.options[0].label] }] }
    })

    const driftError = await fixture.runTool('database_query', {
      connection_id: fixture.dbId,
      sql: 'SELECT id FROM orders.audit_logs LIMIT 5',
    })
    expect(driftError.isError).toBe(true)
    expect(JSON.stringify(driftError.content)).toContain('CONNECTION_CHANGED')
    expect(transport.readBatch).not.toHaveBeenCalled()

    const childHandle = await fixture.createAgent(
      undefined,
      {},
      { origin: 'subagent', parentSession: fixture.handle.agent.id },
    )
    const promptsBeforeChild = fixture.prompts.length
    const childCalls = [
      ['database_connections_list', {}],
      ['database_schema', { connection_id: fixture.dbId, action: 'schemas' }],
      [
        'database_query',
        { connection_id: fixture.dbId, sql: 'SELECT id FROM orders.order_records LIMIT 5' },
      ],
      [
        'database_query',
        { connection_id: fixture.dbId, sql: 'SELECT id FROM orders.audit_logs LIMIT 5' },
      ],
    ]

    await runSequentially(childCalls, async ([toolName, args]) => {
      const denied = await fixture.runTool(toolName, args, childHandle.agent)
      expect(denied.isError, toolName).toBe(true)
      expect(JSON.stringify(denied.content), toolName).toContain('NOT_AUTHORIZED')
    })

    expect(fixture.prompts).toHaveLength(promptsBeforeChild)
    expect(transport.read).not.toHaveBeenCalled()
    expect(transport.readBatch).not.toHaveBeenCalled()
  })

  it('放行括号包裹 UNION 只读查询，高危破坏性与库级 DDL 即使已有会话提权也逐次强制确认', async () => {
    const fixture = await createFixture({ agentAccess: agentAccess('readonly') })

    const unionRead = await fixture.runTool('database_query', {
      connection_id: fixture.dbId,
      sql: '(SELECT id FROM order_records ORDER BY id LIMIT 2) UNION (SELECT id FROM order_items ORDER BY id LIMIT 2)',
    })
    expect(unionRead.isError).toBe(false)
    expect(unionRead.value.mode).toBe('read')
    expect(fixture.prompts).toHaveLength(0)

    const unsafeParenReads = [
      '(SELECT * FROM mysql.user LIMIT 1) UNION (SELECT 1)',
      "(SELECT * FROM order_records INTO OUTFILE '/tmp/out.txt')",
    ]
    await runSequentially(unsafeParenReads, async sql => {
      const blocked = await fixture.runTool('database_query', { connection_id: fixture.dbId, sql })
      expect(blocked.isError, sql).toBe(true)
    })
    expect(fixture.prompts).toHaveLength(0)

    fixture.setDecision('session')
    const grantSession = await fixture.runTool('database_mutate', {
      connection_id: fixture.dbId,
      sql: 'CREATE TABLE IF NOT EXISTS mydsh_elevate_demo (id BIGINT PRIMARY KEY)',
    })
    expect(grantSession.isError).toBe(false)
    expect(grantSession.value.authorization).toBe('elevated-session')
    expect(fixture.prompts).toHaveLength(1)

    fixture.setDecision('allow-once')
    let expectedCount = 1
    await runSequentially(DESTRUCTIVE_STATEMENTS, async sql => {
      const res = await fixture.runTool('database_mutate', { connection_id: fixture.dbId, sql })
      expectedCount += 1
      expect(res.isError, sql).toBe(false)
      expect(res.value.authorization, sql).toBe('approved-once')
      expect(fixture.prompts, sql).toHaveLength(expectedCount)

      const options = fixture.prompts.at(-1).questions[0].options
      const labels = options.map(opt => opt.label)
      expect(labels, sql).not.toContain('本次会话允许该提权')
      expect(labels, sql).not.toContain('本次会话允许该连接变更')
      expect(options, sql).toHaveLength(2)
    })
  })
})
