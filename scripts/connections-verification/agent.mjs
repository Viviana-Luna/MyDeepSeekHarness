/**
 * 隔离 MySQL 的 Agent 工具验收模块：使用正式数据库服务、表级策略与合成模型适配器，
 * 验证工具边界过滤、硬性系统库拒绝与结构读取闭环；在退出或取消时释放整个 Cordis 上下文。
 */
/* oxlint-disable no-await-in-loop -- Cordis 核心服务必须按依赖顺序装配。 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, LlmRuntime, createUserMessage } from '../../packages/llm/llm/lib/index.js'
import Sessions from '../../packages/core/session-store/lib/index.js'
import SessionData from '../../packages/session/session-data-persisted/lib/index.js'
import Projections from '../../packages/session/session-projection/lib/index.js'
import SystemPrompt from '../../packages/core/system-prompt/lib/index.js'
import Tools from '../../packages/core/tools/lib/index.js'
import * as ToolRegistryNative from '../../packages/core/tool-registry-native/lib/index.js'
import Agents from '../../packages/core/agent/lib/index.js'
import AgentLoop from '../../packages/core/agent-loop/lib/index.js'
import UserQuestions from '../../packages/interaction/user-questions/lib/index.js'
import { ConnectionAccess } from '../../packages/connections/access/lib/index.js'
import { SshConnections } from '../../packages/connections/ssh/lib/index.js'
import { DatabaseConnections } from '../../packages/connections/database/lib/index.js'
import * as DatabaseTools from '../../packages/connections/database/lib/tools.js'

const CORE_PLUGINS = [
  LlmRuntime,
  SessionData,
  Sessions,
  Projections,
  SystemPrompt,
  Tools,
  ToolRegistryNative,
  Agents,
  UserQuestions,
]

function buildReadonlyProfile(config, connectionId) {
  return {
    id: connectionId,
    revision: 1,
    name: '隔离 MySQL 验收连接',
    host: '127.0.0.1',
    port: config.port,
    username: 'mydsh_reader',
    database: 'mydsh_probe',
    tlsEnabled: true,
    tlsServerName: 'localhost',
    tlsCa: config.ca,
    sshConnectionId: null,
    environment: '验收',
    projectId: null,
    disabled: false,
    agentAccess: {
      enabled: true,
      mode: 'readonly',
      tableRules: [
        {
          schema: 'mydsh_probe',
          table: 'samples',
          select: true,
          insert: false,
          update: false,
          delete: false,
          ddl: false,
        },
      ],
    },
  }
}

function provideIsolatedServices(ctx, config, connectionId) {
  const profile = buildReadonlyProfile(config, connectionId)
  const recordKey = `mydsh-database/connection-${connectionId}`
  ctx.provide('workspaceRegistry', { archivedSessionIds: [] })
  ctx.provide('sessionController', {
    inspect: async sessionId => {
      const meta = ctx.sessions.get(sessionId)?.header
      assert.ok(meta, '验收会话必须真实存在')
      return { meta, events: [], inheritedEventCount: 0 }
    },
  })
  ctx.provide('credentials', {
    listRecords: async () => [{ key: recordKey }],
    readRecord: async key => {
      assert.equal(key, recordKey)
      return { kind: 'grant', payload: { version: 1, profile, secret: { fixture: true } } }
    },
  })
  ctx.provide('mydshConnectionSystem', {
    token: '隔离验收窗口',
    call: async (method, payload) => {
      assert.equal(method, 'database.open')
      assert.equal(payload.connectionId, connectionId)
      return config.password
    },
  })
}

function createSchemaSequenceAdapter(connectionId) {
  const actions = ['tables', 'columns', 'indexes']
  let step = 0
  return new (class extends LlmAdapter {
    async resolveModel(provider, model) {
      return { provider, id: model, name: model }
    }
    async *stream() {
      const action = actions[step]
      step += 1
      if (action === undefined) {
        yield { type: 'text-delta', index: 0, text: '隔离数据库结构与查询验收完成' }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const args = { connection_id: connectionId, action, schema: 'mydsh_probe' }
      if (action !== 'tables') args.table = 'samples'
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield {
        type: 'block-end',
        index: 0,
        block: {
          type: 'tool-call',
          id: `structure-${step}`,
          name: 'database_schema',
          arguments: JSON.stringify(args),
        },
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    }
  })()
}

function installRejectingQuestionPrompt(ctx) {
  let promptCount = 0
  ctx.on('user-questions/request', async request => {
    promptCount += 1
    return { answers: [{ id: request.questions[0].id, selected: ['拒绝'] }] }
  })
  return () => promptCount
}

async function verifyToolPolicyBoundaries({ ctx, agent, connectionId, signal, getPromptCount }) {
  const invokeTool = async (name, callId, args) => {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
      agent,
      signal,
    })
    return batch.results[0].result
  }

  const listed = await invokeTool('database_connections_list', 'list-check', {})
  assert.equal(listed.isError, false, JSON.stringify(listed.content))
  assert.equal(listed.value.items.length, 1)

  const queried = await invokeTool('database_query', 'select-check', {
    connection_id: connectionId,
    sql: 'SELECT id FROM mydsh_probe.samples LIMIT 5',
  })
  assert.equal(queried.isError, false, JSON.stringify(queried.content))

  const systemSchema = await invokeTool('database_schema', 'hard-boundary-schema', {
    connection_id: connectionId,
    action: 'tables',
    schema: 'mysql',
  })
  assert.equal(systemSchema.isError, true)
  assert.equal(getPromptCount(), 0)

  const dropSystem = await invokeTool('database_mutate', 'hard-boundary-drop', {
    connection_id: connectionId,
    sql: 'DROP DATABASE mysql',
  })
  assert.equal(dropSystem.isError, true)
  assert.equal(getPromptCount(), 0)

  const deniedMutate = await invokeTool('database_mutate', 'policy-deny-check', {
    connection_id: connectionId,
    sql: 'DELETE FROM mydsh_probe.samples WHERE id = 1',
  })
  assert.equal(deniedMutate.isError, true)
  assert.match(JSON.stringify(deniedMutate.content), /USER_REJECTED/)
  assert.equal(getPromptCount(), 1)
}

function assertStructureTurnResults(events, password) {
  const toolResults = events.filter(event => event.type === 'tool/result')
  assert.equal(toolResults.length, 3, '结构动作必须经过真实 Agent 调度')
  for (const event of toolResults) {
    assert.equal(
      Boolean(event.data.message.isError),
      false,
      JSON.stringify(event.data.message.content),
    )
    assert.equal(JSON.stringify(event.data).includes(password), false, '工具结果包含数据库密码')
  }
  assert.ok(JSON.stringify(toolResults[1]).includes('bigint'), '字段类型必须来自真实 MySQL')
  assert.equal(
    events.some(event => event.type.startsWith('approval/')),
    false,
    '结构读取触发了审批',
  )
}

/**
 * 使用正式数据库服务与真实 Agent Loop 连接临时 MySQL，验证表级访问策略与硬性安全边界。
 * @param {{ port: number, password: string, ca: string }} config 临时 MySQL 连接夹具配置。
 * @param {AbortSignal} signal 外部取消信号，触发时立即释放 Cordis 上下文。
 */
export async function verifyDatabaseAgent(config, signal) {
  const ctx = new Context()
  const onAbort = () => {
    void ctx.fiber.dispose().catch(() => {})
  }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    signal.throwIfAborted()
    for (const plugin of CORE_PLUGINS) await ctx.plugin(plugin).await()
    await ctx.plugin(AgentLoop, { agents: [] }).await()

    const connectionId = randomUUID()
    provideIsolatedServices(ctx, config, connectionId)
    await ctx.plugin(SshConnections).await()
    await ctx.plugin(ConnectionAccess).await()
    await ctx.plugin(DatabaseConnections).await()

    ctx.llm.registerAdapter(['connection-fixture'], createSchemaSequenceAdapter(connectionId))
    const getPromptCount = installRejectingQuestionPrompt(ctx)

    const handle = await ctx.agentLoop.createAgent(ctx, {
      sessionId: `结构验收-${randomUUID()}`,
      meta: { cwd: '/tmp' },
      agentOptions: { provider: 'connection-fixture', model: 'synthetic' },
      setup: async agentCtx => {
        await agentCtx.plugin(DatabaseTools).await()
      },
    })

    await verifyToolPolicyBoundaries({
      ctx,
      agent: handle.agent,
      connectionId,
      signal,
      getPromptCount,
    })

    handle.agent.followup(
      createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: '读取授权表的结构，不读取表数据' }],
      }),
    )
    await handle.agent.whenIdle()
    signal.throwIfAborted()
    assertStructureTurnResults(handle.agent.session.snapshotEvents(), config.password)
    console.log('真实 MySQL、合成 Agent 调度与表级策略验收通过。')
  } finally {
    signal.removeEventListener('abort', onAbort)
    await ctx.fiber.dispose()
  }
}
