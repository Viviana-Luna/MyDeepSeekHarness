/**
 * 数据库 Agent 工具全链路策略与集成单元测试（运行在 Vitest Node 进程）：
 * 验证连接档位、表级权限与按需提权、SSH 隧道依赖与变更失效、批量读写与 DDL 单卡确认、
 * `approval=never` 下仍强制用户确认的并发去重、真实 Agent Loop 闭环及通用 SQL 护栏。
 * 每个用例在 afterEach 中通过 disposeDatabaseFixtures() 统一销毁 Cordis 容器。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  normalizeAgentAccess,
  resolveTablePermissions,
} from '../packages/connections/database/src/agent-policy.ts'
import { admitReadQueries } from '../packages/connections/database/src/read-query.ts'
import { admitMutateStatements } from '../packages/connections/database/src/write-query.ts'
import { LlmAdapter, createUserMessage } from '../packages/llm/llm/lib/index.js'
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

function createScriptedDbAdapter(connectionId) {
  let stepCount = 0
  class ScriptedAdapter extends LlmAdapter {
    async resolveModel(provider, model) {
      return { provider, id: model, name: model }
    }

    async *stream() {
      stepCount += 1
      if (stepCount === 1) {
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield {
          type: 'block-end',
          index: 0,
          block: {
            type: 'tool-call',
            id: 'q1',
            name: 'database_query',
            arguments: JSON.stringify({
              connection_id: connectionId,
              sql: 'SELECT COUNT(*) AS cnt FROM order_records',
            }),
          },
        }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      if (stepCount === 2) {
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield {
          type: 'block-end',
          index: 0,
          block: {
            type: 'tool-call',
            id: 'm1',
            name: 'database_mutate',
            arguments: JSON.stringify({
              connection_id: connectionId,
              sql: "INSERT INTO order_records (name) VALUES ('from-loop'); ALTER TABLE order_records ADD COLUMN tag VARCHAR(32)",
            }),
          },
        }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      yield { type: 'text-delta', index: 0, text: '数据库读写与结构变更已完成' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  return { adapter: new ScriptedAdapter(), getStepCount: () => stepCount }
}

describe('数据库 Agent 权限档位与工具集成', () => {
  it('默认禁用模型访问，只读档位下表级规则不可突破只读上限', () => {
    expect(normalizeAgentAccess()).toEqual({ enabled: false, mode: 'readonly', tableRules: [] })

    const readonlyAccess = normalizeAgentAccess({
      enabled: true,
      mode: 'readonly',
      tableRules: [
        {
          schema: 'orders',
          table: '*',
          select: true,
          insert: true,
          update: true,
          delete: true,
          ddl: true,
        },
      ],
    })
    expect(resolveTablePermissions(readonlyAccess, 'orders', 'items')).toEqual({
      select: true,
      insert: false,
      update: false,
      delete: false,
      ddl: false,
    })
  })

  it('完整档位支持 SSH 隧道与表规则过滤，越权读取触发提权并在关闭访问后彻底隐藏', async () => {
    const fixture = await createFixture({ ssh: true })
    const listed = await fixture.runTool('database_connections_list')
    expect(listed.isError).toBe(false)
    expect(listed.value.items).toHaveLength(1)
    expect(listed.value.items[0].transport).toBe('ssh')
    expect(listed.value.items[0].agent_access.mode).toBe('full')

    fixture.dbStored.profile.agentAccess = {
      ...agentAccess('full'),
      tableRules: [
        {
          schema: 'orders',
          table: '*',
          select: true,
          insert: true,
          update: false,
          delete: false,
          ddl: false,
        },
        {
          schema: 'orders',
          table: 'audit_logs',
          select: false,
          insert: false,
          update: false,
          delete: false,
          ddl: false,
        },
      ],
    }

    const visibleTables = await fixture.runTool('database_schema', {
      connection_id: fixture.dbId,
      action: 'tables',
      schema: 'orders',
    })
    expect(visibleTables.isError).toBe(false)
    expect(visibleTables.value.items.map(item => item.name)).toEqual([
      'order_records',
      'order_items',
    ])

    const restrictedJoin =
      'SELECT o.id FROM orders.order_records AS o JOIN orders.audit_logs AS a ON a.id = o.id'
    fixture.setDecision('deny')
    const deniedRead = await fixture.runTool('database_query', {
      connection_id: fixture.dbId,
      sql: restrictedJoin,
    })
    expect(deniedRead.isError).toBe(true)
    expect(JSON.stringify(deniedRead.content)).toContain('USER_REJECTED')
    expect(fixture.prompts[0].questions[0].header).toBe('数据库读取提权')

    fixture.setDecision('allow-once')
    const approvedRead = await fixture.runTool('database_query', {
      connection_id: fixture.dbId,
      sql: restrictedJoin,
    })
    expect(approvedRead.isError).toBe(false)

    const batchRead = await fixture.runTool('database_query', {
      connection_id: fixture.dbId,
      sql: 'SELECT o.id uid FROM order_records o JOIN order_items i ON i.id = o.id LIMIT 10; SELECT COUNT(*) cnt FROM order_items',
    })
    expect(batchRead.isError).toBe(false)
    expect(batchRead.value.query_count).toBe(2)
    expect(fixture.prompts).toHaveLength(2)

    // 确认真实隧道工厂跨越并列插件成功抵达 SSH 凭据解密入口。
    const sshFactory = transport.readBatch.mock.calls.at(-1)?.[2]
    expect(typeof sshFactory).toBe('function')
    await expect(sshFactory(AbortSignal.timeout(2000))).rejects.toThrow('SSH_OPEN_REACHED')

    fixture.dbStored.profile.agentAccess.enabled = false
    const hiddenList = await fixture.runTool('database_connections_list')
    expect(hiddenList.value.items).toEqual([])
    const blockedSchema = await fixture.runTool('database_schema', {
      connection_id: fixture.dbId,
      action: 'schemas',
    })
    expect(blockedSchema.isError).toBe(true)
  })

  it('支持批量写入与 DDL 单卡确认、会话授权复用及关联 SSH 变更后即时失效', async () => {
    const fixture = await createFixture({ ssh: true })
    fixture.dbStored.profile.agentAccess = {
      ...agentAccess('full'),
      tableRules: [
        {
          schema: 'orders',
          table: '*',
          select: true,
          insert: true,
          update: true,
          delete: false,
          ddl: true,
        },
      ],
    }

    const blockedGrant = await fixture.runTool('database_mutate', {
      connection_id: fixture.dbId,
      sql: "GRANT ALL ON orders.* TO 'hacker'@'%'",
    })
    expect(blockedGrant.isError).toBe(true)
    expect(fixture.prompts).toHaveLength(0)

    fixture.setDecision('deny')
    const deniedDelete = await fixture.runTool('database_mutate', {
      connection_id: fixture.dbId,
      sql: 'DELETE FROM orders.order_records WHERE id = 1',
    })
    expect(deniedDelete.isError).toBe(true)
    expect(fixture.prompts).toHaveLength(1)
    expect(fixture.prompts[0].questions[0].header).toBe('数据库权限提权')

    const deniedBatch = await fixture.runTool('database_mutate', {
      connection_id: fixture.dbId,
      sql: "INSERT INTO order_records (name) VALUES ('a'); ALTER TABLE order_records ADD COLUMN note VARCHAR(64)",
    })
    expect(deniedBatch.isError).toBe(true)
    expect(fixture.prompts).toHaveLength(2)
    expect(transport.mutateBatch).not.toHaveBeenCalled()

    fixture.setDecision('allow-once')
    const approvedBatch = await fixture.runTool('database_mutate', {
      connection_id: fixture.dbId,
      statements: [
        "INSERT INTO order_records (name) VALUES ('b')",
        'CREATE INDEX idx_name ON order_records (name)',
      ],
    })
    expect(approvedBatch.isError).toBe(false)
    expect(approvedBatch.value.statement_count).toBe(2)
    expect(approvedBatch.value.has_ddl).toBe(true)
    expect(fixture.prompts).toHaveLength(3)
    expect(fixture.prompts[2].questions[0].id).toMatch(/^mydsh-database-consent:/u)
    expect(fixture.prompts[2].questions[0].detail).toContain('隐式提交')

    fixture.setDecision('session')
    const firstSessionMutate = await fixture.runTool('database_mutate', {
      connection_id: fixture.dbId,
      sql: 'CREATE TABLE IF NOT EXISTS tmp_demo (id BIGINT PRIMARY KEY)',
    })
    expect(firstSessionMutate.isError).toBe(false)
    expect(firstSessionMutate.value.authorization).toBe('approved-session')
    expect(fixture.prompts).toHaveLength(4)

    const secondSessionMutate = await fixture.runTool('database_mutate', {
      connection_id: fixture.dbId,
      sql: "UPDATE order_records SET name = 'c' WHERE id = 1",
    })
    expect(secondSessionMutate.isError).toBe(false)
    expect(secondSessionMutate.value.authorization).toBe('session-reused')
    expect(fixture.prompts).toHaveLength(4)

    fixture.sshStored.profile.revision += 1
    fixture.ctx.mydshConnectionAccess.invalidate({ kind: 'ssh', id: fixture.sshId })
    await fixture.runTool('database_mutate', {
      connection_id: fixture.dbId,
      sql: 'CREATE TABLE IF NOT EXISTS tmp_demo (id BIGINT PRIMARY KEY)',
    })
    expect(fixture.prompts).toHaveLength(5)
  })

  it('只读档位按需发起单次或会话级提权，并在连接版本递增后失效', async () => {
    const fixture = await createFixture({ agentAccess: agentAccess('readonly') })

    fixture.setDecision('allow-once')
    const onceResult = await fixture.runTool('database_mutate', {
      connection_id: fixture.dbId,
      sql: "INSERT INTO order_records (name) VALUES ('elevated-once')",
    })
    expect(onceResult.isError).toBe(false)
    expect(onceResult.value.authorization).toBe('elevated-once')
    expect(fixture.prompts).toHaveLength(1)
    expect(fixture.prompts[0].questions[0].header).toBe('数据库权限提权')
    expect(fixture.prompts[0].questions[0].detail).toContain('数据读写')

    fixture.setDecision('session')
    const sessionResult = await fixture.runTool('database_mutate', {
      connection_id: fixture.dbId,
      sql: 'CREATE TABLE IF NOT EXISTS audit_demo (id BIGINT PRIMARY KEY)',
    })
    expect(sessionResult.isError).toBe(false)
    expect(sessionResult.value.authorization).toBe('elevated-session')
    expect(fixture.prompts).toHaveLength(2)
    expect(fixture.prompts[1].questions[0].detail).toContain('完整访问')

    const listed = await fixture.runTool('database_connections_list')
    expect(listed.value.items[0].session_elevation).toEqual({ mode: 'full' })

    const reusedResult = await fixture.runTool('database_mutate', {
      connection_id: fixture.dbId,
      sql: 'ALTER TABLE audit_demo ADD COLUMN note VARCHAR(64)',
    })
    expect(reusedResult.isError).toBe(false)
    expect(reusedResult.value.authorization).toBe('session-reused')
    expect(fixture.prompts).toHaveLength(2)

    fixture.dbStored.profile.revision += 1
    fixture.ctx.mydshConnectionAccess.invalidate({ kind: 'database', id: fixture.dbId })
    const postInvalidate = await fixture.runTool('database_mutate', {
      connection_id: fixture.dbId,
      sql: 'ALTER TABLE audit_demo ADD COLUMN tag VARCHAR(32)',
    })
    expect(postInvalidate.isError).toBe(false)
    expect(fixture.prompts).toHaveLength(3)
  })

  it('表规则禁止读取结构时走结构读取提权卡后再返回列信息', async () => {
    const fixture = await createFixture({
      agentAccess: agentAccess('readonly', [
        {
          schema: 'orders',
          table: '*',
          select: false,
          insert: false,
          update: false,
          delete: false,
          ddl: false,
        },
      ]),
    })
    fixture.setDecision('allow-once')

    const columns = await fixture.runTool('database_schema', {
      connection_id: fixture.dbId,
      action: 'columns',
      schema: 'orders',
      table: 'audit_logs',
    })
    expect(columns.isError).toBe(false)
    expect(columns.value.items[0]).toMatchObject({ name: 'id', type: 'bigint unsigned' })
    expect(fixture.prompts).toHaveLength(1)
    expect(fixture.prompts[0].questions[0].header).toBe('数据库结构读取提权')
  })

  it('approval=never 预设下仍强制弹窗确认变更，且并发调用串行去重只弹一次', async () => {
    const fixture = await createFixture()
    const permissiveAgent = await fixture.createAgent(undefined, { approval: { policy: 'never' } })

    let releaseAnswer
    const holdAnswer = new Promise(resolve => {
      releaseAnswer = resolve
    })
    fixture.setAnswerHook(async request => {
      await holdAnswer
      return { answers: [{ id: request.questions[0].id, selected: ['本次会话允许该连接变更'] }] }
    })

    const callA = fixture.runTool(
      'database_mutate',
      { connection_id: fixture.dbId, sql: "INSERT INTO order_records (name) VALUES ('p1')" },
      permissiveAgent.agent,
    )
    const callB = fixture.runTool(
      'database_mutate',
      { connection_id: fixture.dbId, sql: "INSERT INTO order_records (name) VALUES ('p2')" },
      permissiveAgent.agent,
    )

    await vi.waitFor(() => expect(fixture.prompts).toHaveLength(1))
    releaseAnswer()

    const [resA, resB] = await Promise.all([callA, callB])
    expect(resA.isError).toBe(false)
    expect(resB.isError).toBe(false)
    expect(fixture.prompts).toHaveLength(1)
    expect(transport.mutateBatch).toHaveBeenCalledTimes(2)
  })

  it('真实 Agent Loop 执行查询与变更闭环时不泄露密码、不走通用审批也不触发 spill', async () => {
    const fixture = await createFixture()
    fixture.setDecision('allow-once')

    const { adapter, getStepCount } = createScriptedDbAdapter(fixture.dbId)
    fixture.ctx.llm.registerAdapter(['fixture'], adapter)

    fixture.handle.agent.followup(
      createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: '查询数量后新增记录并加一列' }],
      }),
    )
    await fixture.handle.agent.whenIdle()

    const history = fixture.handle.agent.session.snapshotEvents()
    expect(getStepCount()).toBe(3)
    expect(fixture.prompts).toHaveLength(1)
    expect(history.findLast(event => event.type === 'turn/end').data.reason.kind).toBe('completed')
    expect(JSON.stringify(history)).not.toContain('绝不能泄漏的明文密码')
    expect(history.some(event => event.type.startsWith('approval/'))).toBe(false)
    expect(fixture.spillSave).not.toHaveBeenCalled()
  })

  it('SQL 批量解析覆盖常规读写与 DDL 变体，并拦截注释、系统库和特权语句', () => {
    const readBatch = admitReadQueries(
      "SELECT a.id uid, COALESCE(b.note, '') note FROM `ruoyi-office`.orders a LEFT JOIN `ruoyi-office`.items b ON b.order_id = a.id WHERE a.id > 0 ORDER BY a.id DESC LIMIT 50; SELECT COUNT(*) cnt FROM `ruoyi-office`.orders",
      null,
    )
    expect(readBatch).toHaveLength(2)
    expect(readBatch[0].targets.map(target => `${target.schema}.${target.table}`)).toEqual([
      'ruoyi-office.orders',
      'ruoyi-office.items',
    ])

    const mutateBatch = admitMutateStatements(
      {
        sql: [
          "INSERT INTO orders (name) VALUES ('x'), ('y')",
          "UPDATE app.orders SET status = 'paid' WHERE id = 1",
          'DELETE FROM orders WHERE id = 2',
          'CREATE TABLE IF NOT EXISTS audit_items (id BIGINT PRIMARY KEY, name VARCHAR(64))',
          'ALTER TABLE orders ADD COLUMN archived TINYINT DEFAULT 0',
          'CREATE INDEX idx_orders_status ON orders (status)',
          'DROP INDEX idx_orders_status ON orders',
          'TRUNCATE TABLE temp_orders',
          'RENAME TABLE old_orders TO orders_bak',
          'CREATE VIEW v_orders AS SELECT id FROM orders',
          'DROP VIEW IF EXISTS v_orders',
          'CREATE DATABASE IF NOT EXISTS sandbox_app',
        ].join('; '),
      },
      'app',
    )
    expect(mutateBatch).toHaveLength(12)
    expect(mutateBatch.filter(stmt => stmt.operation === 'ddl')).toHaveLength(9)
    expect(mutateBatch.at(-1)?.schema).toBe('sandbox_app')

    const renameTargets = admitMutateStatements(
      { sql: 'ALTER TABLE orders RENAME TO archived_orders' },
      'app',
    )[0]?.targets
    expect(renameTargets?.map(t => `${t.schema}.${t.table}`)).toEqual([
      'app.orders',
      'app.archived_orders',
    ])

    const exchangeTargets = admitMutateStatements(
      { sql: 'ALTER TABLE orders EXCHANGE PARTITION p0 WITH TABLE audit_items' },
      'app',
    )[0]?.targets
    expect(exchangeTargets?.map(t => `${t.schema}.${t.table}`)).toEqual([
      'app.orders',
      'app.audit_items',
    ])

    const renameColTargets = admitMutateStatements(
      { sql: 'ALTER TABLE orders ADD COLUMN rename VARCHAR(16)' },
      'app',
    )[0]?.targets
    expect(renameColTargets?.map(t => `${t.schema}.${t.table}`)).toEqual(['app.orders'])

    const rejectedQueries = [
      'SELECT * FROM mysql.user',
      'SELECT * FROM orders -- comment',
      "INSERT INTO orders VALUES (1) INTO OUTFILE '/tmp/x'",
      "GRANT SELECT ON *.* TO 'x'@'%'",
      'CREATE USER evil IDENTIFIED BY "123"',
      'DROP TABLE mysql.user',
      'CALL dangerous_proc()',
    ]
    for (const sql of rejectedQueries) {
      expect(() =>
        sql.startsWith('SELECT')
          ? admitReadQueries(sql, 'app')
          : admitMutateStatements({ sql }, 'app'),
      ).toThrow()
    }
  })

  it('配置表级规则时拒绝系统库与无表探活查询并提示改用 database_schema', async () => {
    const fixture = await createFixture()
    fixture.dbStored.profile.agentAccess = {
      ...agentAccess('readonly'),
      tableRules: [
        {
          schema: 'orders',
          table: '*',
          select: true,
          insert: false,
          update: false,
          delete: false,
          ddl: false,
        },
      ],
    }

    const registeredTools = fixture.ctx.tools.getAll(fixture.handle.agent)
    const queryTool = registeredTools.find(item => item.name === 'database_query')
    const schemaTool = registeredTools.find(item => item.name === 'database_schema')
    expect(queryTool?.description).toContain('database_schema')
    expect(queryTool?.description).toContain('执行完整业务表 SQL')
    expect(schemaTool?.description).toContain('确认连接是否可用')

    const infoSchemaRes = await fixture.runTool('database_query', {
      connection_id: fixture.dbId,
      sql: "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'orders' LIMIT 3",
    })
    expect(infoSchemaRes.isError).toBe(true)
    expect(JSON.stringify(infoSchemaRes.content)).toContain('database_schema')

    const selectOneRes = await fixture.runTool('database_query', {
      connection_id: fixture.dbId,
      sql: 'SELECT 1',
    })
    expect(selectOneRes.isError).toBe(true)
    expect(JSON.stringify(selectOneRes.content)).toContain('database_schema')

    const versionRes = await fixture.runTool('database_query', {
      connection_id: fixture.dbId,
      sql: 'SELECT VERSION() AS v',
    })
    expect(versionRes.isError).toBe(true)
    expect(JSON.stringify(versionRes.content)).toContain('包含不支持的函数或子查询')
    expect(transport.readBatch).not.toHaveBeenCalled()
  })

  it('完整开放连接支持通用读取/注释脚本与变更确认，同时拒绝混合批次与高危语句', async () => {
    const fixture = await createFixture()
    fixture.setDecision('allow-once')

    const richReads = [
      'SELECT VERSION() AS v',
      'SELECT id FROM order_records WHERE id IN (SELECT id FROM order_items)',
      'SELECT id FROM order_records UNION SELECT id FROM order_items',
      'WITH ids AS (SELECT id FROM order_records) SELECT COUNT(*) FROM ids',
      'SELECT COUNT(*) OVER (PARTITION BY status) FROM order_records',
      'SELECT * FROM (SELECT id FROM order_records) AS derived',
    ]
    const batchRes = await fixture.runTool('database_query', {
      connection_id: fixture.dbId,
      queries: richReads,
    })
    expect(batchRes.isError).toBe(false)
    expect(batchRes.value.mode).toBe('read')
    expect(batchRes.value.query_count).toBe(richReads.length)

    const commentedRes = await fixture.runTool('database_query', {
      connection_id: fixture.dbId,
      sql: 'SELECT VERSION() AS v;\n-- 注释也可以保留\nSELECT 1',
    })
    expect(commentedRes.isError).toBe(false)
    expect(commentedRes.value.query_count).toBe(2)
    expect(transport.readBatch.mock.calls.some(call => call[3]?.length === richReads.length)).toBe(
      true,
    )

    const blockedSqlList = [
      "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'orders'",
      'SELECT * FROM mysql.user',
      "SELECT * FROM order_records INTO OUTFILE '/tmp/mydsh.txt'",
      "SELECT LOAD_FILE('/etc/passwd') FROM order_records",
      "CREATE DEFINER='root'@'%' PROCEDURE p() SELECT 1",
    ]
    await runSequentially(blockedSqlList, async sql => {
      const blocked = await fixture.runTool('database_query', { connection_id: fixture.dbId, sql })
      expect(blocked.isError, sql).toBe(true)
    })
    expect(fixture.prompts).toHaveLength(0)

    const mutationList = [
      "UPDATE order_records SET status = 'done' WHERE id = 1",
      "INSERT INTO order_records (name) VALUES ('new')",
      'DELETE FROM order_records WHERE id = 2',
      'ALTER TABLE order_records ADD COLUMN note VARCHAR(64)',
    ]
    const mutateRes = await fixture.runTool('database_query', {
      connection_id: fixture.dbId,
      queries: mutationList,
    })
    expect(mutateRes.isError).toBe(false)
    expect(mutateRes.value.mode).toBe('mutation')
    expect(mutateRes.value.statement_count).toBe(mutationList.length)
    expect(fixture.prompts).toHaveLength(1)
    expect(fixture.prompts[0].questions[0].detail).toContain('连接级通用 SQL')
    expect(fixture.prompts[0].questions[0].detail).toContain('MySQL 会隐式提交')
    expect(transport.mutateBatch).toHaveBeenCalledTimes(1)

    const mixedRes = await fixture.runTool('database_query', {
      connection_id: fixture.dbId,
      sql: "SELECT 1; UPDATE order_records SET status = 'done' WHERE id = 1",
    })
    expect(mixedRes.isError).toBe(true)
    expect(JSON.stringify(mixedRes.content)).toContain('不能混合读取和变更 SQL')
    expect(fixture.prompts).toHaveLength(1)
  })
})
