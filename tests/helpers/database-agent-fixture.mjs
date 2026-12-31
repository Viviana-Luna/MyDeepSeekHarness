/**
 * 数据库 Agent 工具集共享测试夹具（运行在 Vitest Node 进程）：
 * 装配真实 Cordis 核心插件、连接访问控制、SSH/数据库服务及受控数据库传输替身，
 * 为数据库工具策略与硬边界测试提供一致的会话、交互问答与工具执行入口。
 * 所有已创建的 Cordis 上下文由导出的 disposeDatabaseFixtures() 在 afterEach 中统一释放。
 */
import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { vi } from 'vitest'
import { ConnectionAccess } from '../../packages/connections/access/lib/index.js'
import { DatabaseConnections } from '../../packages/connections/database/lib/index.js'
import * as DatabaseTools from '../../packages/connections/database/lib/tools.js'
import { SshConnections } from '../../packages/connections/ssh/lib/index.js'
import AgentLoop from '../../packages/core/agent-loop/lib/index.js'
import Agents from '../../packages/core/agent/lib/index.js'
import SessionStore from '../../packages/core/session-store/lib/index.js'
import SystemPrompt from '../../packages/core/system-prompt/lib/index.js'
import * as ToolRegistryNative from '../../packages/core/tool-registry-native/lib/index.js'
import Tools from '../../packages/core/tools/lib/index.js'
import UserQuestions from '../../packages/interaction/user-questions/lib/index.js'
import { LlmRuntime } from '../../packages/llm/llm/lib/index.js'
import SessionData from '../../packages/session/session-data-persisted/lib/index.js'
import Projections from '../../packages/session/session-projection/lib/index.js'
import * as Spill from '../../packages/spill/spill-policy/lib/index.js'

const mockedTransport = vi.hoisted(() => ({
  read: vi.fn(),
  readBatch: vi.fn(),
  mutateBatch: vi.fn(),
}))

/** 供测试断言数据库读写与批量变更传输调用次数的受控替身。 */
export const transport = mockedTransport

vi.mock('../../packages/connections/database/lib/transport.js', async importOriginal => ({
  ...(await importOriginal()),
  readDatabase: mockedTransport.read,
  readDatabaseBatch: mockedTransport.readBatch,
  executeDatabaseBatch: mockedTransport.mutateBatch,
}))

const createdContexts = []

function buildQueryResult(rows, columns = []) {
  return {
    rows,
    columns,
    truncated: false,
    rowCount: rows.length,
    bytes: 120,
    elapsedMs: 1,
  }
}

function resetTransportMocks() {
  transport.read.mockReset().mockImplementation(async (_profile, _pw, _socket, sql) => {
    if (sql.includes('SCHEMATA')) return buildQueryResult([['orders'], ['analytics']])
    if (sql.includes('STATISTICS')) return buildQueryResult([['PRIMARY', 'id', '1', '0']])
    if (sql.includes('COLUMNS')) return buildQueryResult([['id', 'bigint unsigned', 'NO', 'PRI']])
    return buildQueryResult([
      ['order_records', 'BASE TABLE'],
      ['order_items', 'BASE TABLE'],
      ['audit_logs', 'BASE TABLE'],
    ])
  })

  transport.readBatch.mockReset().mockImplementation(async (_profile, _pw, _socket, queries) =>
    queries.map(() =>
      buildQueryResult(
        [['1', 'ok']],
        [
          { name: 'id', type: 'LONG' },
          { name: 'status', type: 'VAR_STRING' },
        ],
      ),
    ),
  )

  transport.mutateBatch.mockReset().mockImplementation(async (_profile, _pw, _socket, stmts) => {
    const hasDdl = stmts.some(entry => entry.operation === 'ddl')
    return {
      results: stmts.map((entry, index) => ({
        index,
        operation: entry.operation,
        schema: entry.schema,
        table: entry.table,
        sql: entry.sql,
        affectedRows: entry.operation === 'ddl' ? 0 : 1,
        changedRows: entry.operation === 'update' ? 1 : 0,
        insertId: entry.operation === 'insert' ? String(index + 10) : null,
      })),
      totalAffectedRows: stmts.filter(entry => entry.operation !== 'ddl').length,
      rolledBack: false,
      hasDdl,
      elapsedMs: 3,
      ...(hasDdl ? { warning: '本批次包含 DDL 结构变更；MySQL 会对 DDL 隐式提交。' } : {}),
    }
  })
}

function installPluginsInOrder(ctx, plugins) {
  return plugins.reduce(
    (chain, entry) =>
      chain.then(() =>
        Array.isArray(entry) ? ctx.plugin(entry[0], entry[1]).await() : ctx.plugin(entry).await(),
      ),
    Promise.resolve(),
  )
}

function resolveAutoSelectedLabel(question, mode) {
  if (mode === 'deny') return '拒绝'
  if (mode === 'session') {
    const sessionChoice = question.options.find(opt => opt.label.includes('本次会话'))
    return (sessionChoice ?? question.options[0]).label
  }
  return question.options[0].label
}

/** 构造启用模型访问且带指定档位与表级规则的连接访问配置。 */
export function agentAccess(mode = 'full', tableRules = []) {
  return { enabled: true, mode, tableRules }
}

/** 销毁本轮测试中经 createFixture 创建的全部 Cordis 容器，防止监听器与服务泄漏。 */
export async function disposeDatabaseFixtures() {
  await Promise.all(createdContexts.splice(0).map(ctx => ctx.fiber.dispose()))
}

/**
 * 构建包含真实 Cordis 服务、并列凭据/连接系统插件及可拦截问答流的数据库 Agent 夹具。
 * 调用方须在用例结束后通过 disposeDatabaseFixtures() 释放底层容器。
 */
export async function createFixture(options = {}) {
  resetTransportMocks()

  const ctx = new Context()
  createdContexts.push(ctx)

  await installPluginsInOrder(ctx, [
    LlmRuntime,
    SessionData,
    SessionStore,
    Projections,
    SystemPrompt,
    Tools,
    ToolRegistryNative,
    Agents,
    UserQuestions,
    [AgentLoop, { agents: [] }],
  ])

  const spillSave = vi.fn(async () => ({ id: 'spill-1', uri: 'spill://spill-1' }))
  ctx.provide('spillStore', { saveText: spillSave })
  await ctx.plugin(Spill, { maxInlineBytes: 50_000 }).await()

  const dbId = randomUUID()
  const sshId = randomUUID()
  ctx.provide('workspaceRegistry', { archivedSessionIds: [] })
  ctx.provide('sessionController', {
    inspect: async id => {
      const meta = ctx.sessions.get(id)?.header
      if (!meta) throw new Error('会话不存在')
      return { meta, events: [], inheritedEventCount: 0 }
    },
  })

  const dbStored = {
    version: 1,
    profile: {
      id: dbId,
      revision: 1,
      name: options.ssh ? 'SSH 隧道业务库' : '直连业务库',
      host: '127.0.0.1',
      port: 3306,
      username: 'app_rw',
      database: 'orders',
      tlsEnabled: false,
      tlsServerName: '',
      tlsCa: '',
      sshConnectionId: options.ssh ? sshId : null,
      environment: '测试',
      projectId: null,
      disabled: false,
      agentAccess: options.agentAccess ?? agentAccess(),
    },
    secret: { sealed: '数据库隔离密文' },
  }

  const sshStored = {
    version: 1,
    profile: {
      id: sshId,
      revision: 1,
      name: '跳板机',
      host: '10.0.0.10',
      port: 22,
      username: 'ops',
      auth: 'password',
      environment: '测试',
      projectId: null,
      disabled: false,
      fingerprint: options.sshDisabled
        ? null
        : 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    },
    secrets: { 'ssh-password': { sealed: 'SSH 隔离密文' } },
  }

  // 与真实运行核心布局一致，使用并列子插件注册 credentials 与 mydshConnectionSystem，
  // 避免挂在根 ctx 上掩盖依赖注入声明缺失的问题。
  await ctx
    .plugin({
      name: 'fixture-credentials',
      apply(scope) {
        scope.provide('credentials', {
          listRecords: async () => [
            { key: `mydsh-database/connection-${dbId}` },
            { key: `mydsh-ssh/connection-${sshId}` },
          ],
          readRecord: async key => {
            const payload =
              key === `mydsh-ssh/connection-${sshId}`
                ? structuredClone(sshStored)
                : structuredClone(dbStored)
            return { kind: 'grant', payload }
          },
          modifyRecord: async (_key, updater) => {
            Object.assign(dbStored, (await updater()).payload)
          },
        })
      },
    })
    .await()

  await ctx
    .plugin({
      name: 'fixture-connection-system',
      apply(scope) {
        scope.provide('mydshConnectionSystem', {
          token: '桌面测试凭证',
          call: async method => {
            if (method === 'ssh.open') throw new Error('SSH_OPEN_REACHED')
            return '绝不能泄漏的明文密码'
          },
        })
      },
    })
    .await()

  await installPluginsInOrder(ctx, [SshConnections, ConnectionAccess, DatabaseConnections])

  const prompts = []
  let currentDecision = 'allow-once'
  let customHook = null
  ctx.on('user-questions/request', async request => {
    prompts.push(request)
    if (customHook) return customHook(request)
    const question = request.questions[0]
    return {
      answers: [
        { id: question.id, selected: [resolveAutoSelectedLabel(question, currentDecision)] },
      ],
    }
  })

  const createAgent = (sessionId = `db-session-${randomUUID()}`, agentOptions = {}, meta = {}) =>
    ctx.agentLoop.createAgent(ctx, {
      sessionId,
      meta: { cwd: '/tmp', ...meta },
      agentOptions: { provider: 'fixture', model: 'synthetic', ...agentOptions },
      setup: async agentCtx => {
        await agentCtx.plugin(DatabaseTools).await()
      },
    })

  const handle = await createAgent()
  const runTool = async (
    name,
    args = {},
    agent = handle.agent,
    signal = AbortSignal.timeout(5000),
  ) => {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: randomUUID(), name, arguments: JSON.stringify(args) }],
      agent,
      signal,
    })
    return batch.results[0].result
  }

  return {
    ctx,
    dbId,
    sshId,
    dbStored,
    sshStored,
    handle,
    prompts,
    setDecision(mode) {
      currentDecision = mode
    },
    setAnswerHook(fn) {
      customHook = fn
    },
    createAgent,
    runTool,
    spillSave,
  }
}
