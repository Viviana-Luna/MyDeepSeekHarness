/**
 * `@mydsh/acp` 集成测试夹具：提供确定性 Mock stdio ACP 服务端脚本与隔离 Cordis + IPC 桥环境。
 */
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import PersistedSessionDataService from '../../packages/session/session-data-persisted/lib/index.js'
import SessionProjectionRegistry from '../../packages/session/session-projection/lib/index.js'
import AgentRegistry from '../../packages/core/agent/lib/index.js'
import UserQuestionService from '../../packages/interaction/user-questions/lib/index.js'
import { CliLeaseStore } from '../../packages/cli/cli-bridge/lib/lease-store.js'
import { dispatchMcpRequest } from '../../packages/cli/cli-bridge/lib/mcp-dispatch.js'
import { AcpService } from '../../packages/acp/client/lib/index.js'

/** 测试环境使用的模拟窗口令牌。 */
export const TEST_ACP_WINDOW_TOKEN = 'test-window-token'

const MOCK_ACP_SERVER_SCRIPT = `
import { spawn } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'

const SPAWN_LOG_FILE = __SPAWN_LOG_FILE__
if (SPAWN_LOG_FILE) {
  appendFileSync(SPAWN_LOG_FILE, String(process.pid) + '\\n')
}
const decoder = new StringDecoder('utf8')
let buffer = ''
let mcpConfig = null
let pendingPromptId = null
let pendingToolStep = false
let sessionCounter = 0
let activeRemoteSessionId = 'remote-session-1'
let currentModel = 'model-a'
let currentThought = 'high'
let currentMode = 'default'

function buildConfigOptions() {
  const options = [
    {
      id: 'model',
      category: 'model',
      type: 'select',
      currentValue: currentModel,
      options: [
        {
          value: 'model-a',
          name: '模型 A',
          _meta: { remainingFraction: 0.82, resetTime: '2h' },
        },
        { value: 'model-b', name: '模型 B' },
        { value: 'model-c', name: '模型 C（固定）' },
      ],
    },
  ]
  if (currentModel !== 'model-c') {
    const levels =
      currentModel === 'model-b'
        ? [
            { value: 'low', name: 'Low' },
            { value: 'high', name: 'High' },
          ]
        : [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
            { value: 'xhigh', name: 'Extra' },
          ]
    if (!levels.some(item => item.value === currentThought)) currentThought = 'high'
    options.push({
      id: 'thought_level',
      name: 'Thinking Level',
      category: 'thought_level',
      type: 'select',
      currentValue: currentThought,
      options: levels,
    })
  }
  options.push({
    id: 'mode',
    category: 'mode',
    type: 'select',
    currentValue: currentMode,
    options: [
      { value: 'default', name: 'Default' },
      { value: 'auto', name: 'Auto' },
      { value: 'plan', name: 'Plan' },
    ],
  })
  return options
}

function send(frame) {
  process.stdout.write(JSON.stringify(frame) + '\\n')
}

function callMcpServer(server, reqs) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env }
    for (const item of server.env || []) env[item.name] = item.value
    const child = spawn(server.command, server.args, { env, stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    const results = []
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      out += chunk
      let idx = out.indexOf('\\n')
      while (idx >= 0) {
        const line = out.slice(0, idx).trim()
        out = out.slice(idx + 1)
        if (line) results.push(JSON.parse(line))
        idx = out.indexOf('\\n')
      }
      if (results.length >= reqs.length) {
        child.stdin.end()
        child.kill()
        resolve(results)
      }
    })
    child.once('error', reject)
    for (const r of reqs) child.stdin.write(JSON.stringify(r) + '\\n')
  })
}

async function handle(msg) {
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'Mock ACP Server', version: '0.9.0' },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, embeddedContext: true },
          sessionCapabilities: { list: {}, load: {}, close: {} },
        },
        authMethods: [{ id: 'mock', name: 'Mock Auth' }],
      },
    })
    return
  }
  if (msg.method === 'session/list') {
    const rawCwd = String(msg.params?.cwd || '').replaceAll('\\\\', '/')
    // 故意模拟 agy acp：返回带前导斜杠的 Windows URI 路径，并混入其他项目会话验证严格过滤。
    const uriCwd = rawCwd.startsWith('/') ? rawCwd : '/' + rawCwd
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessions: [
          {
            sessionId: 'remote-hist-1',
            cwd: uriCwd,
            title: '历史 ACP 会话',
            updatedAt: 1700000000000,
          },
          {
            sessionId: 'remote-other-project',
            cwd: '/E:/Projects/OtherProject',
            title: '其他项目的会话',
            updatedAt: 1700000001000,
          },
        ],
      },
    })
    return
  }
  if (msg.method === 'session/load') {
    mcpConfig = Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers[0] : null
    activeRemoteSessionId = String(msg.params?.sessionId || 'remote-hist-1')
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: activeRemoteSessionId,
        configOptions: buildConfigOptions(),
      },
    })
    return
  }
  if (msg.method === 'session/new') {
    mcpConfig = Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers[0] : null
    sessionCounter += 1
    activeRemoteSessionId = 'remote-session-' + sessionCounter
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: activeRemoteSessionId,
        configOptions: buildConfigOptions(),
        models: {
          currentModelId: 'model-a-high',
          availableModels: [
            { modelId: 'model-a-low', name: '模型 A (Low)' },
            { modelId: 'model-a-medium', name: '模型 A (Medium)' },
            { modelId: 'model-a-high', name: '模型 A (High)' },
            { modelId: 'model-a-xhigh', name: '模型 A (Extra)' },
            { modelId: 'model-b-low', name: '模型 B (Low)' },
            { modelId: 'model-b-high', name: '模型 B (High)' },
            { modelId: 'model-c', name: '模型 C（固定）' },
          ],
        },
        modes: {
          currentModeId: 'default',
          availableModes: [
            { id: 'default', name: 'Default' },
            { id: 'auto', name: 'Auto' },
            { id: 'plan', name: 'Plan' },
          ],
        },
      },
    })
    return
  }
  if (msg.method === 'session/set_config_option') {
    if (msg.params?.configId === 'model') currentModel = msg.params.value
    if (msg.params?.configId === 'thought_level') currentThought = msg.params.value
    if (msg.params?.configId === 'mode') currentMode = msg.params.value
    send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: buildConfigOptions() } })
    return
  }
  if (msg.method === 'session/set_model') {
    currentModel = msg.params.modelId
    send({ jsonrpc: '2.0', id: msg.id, result: { models: { currentModelId: msg.params.modelId } } })
    return
  }
  if (msg.method === 'session/close') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
    return
  }
  if (msg.method === 'session/prompt') {
    const promptSessionId = msg.params?.sessionId || activeRemoteSessionId
    activeRemoteSessionId = promptSessionId
    const blocks = Array.isArray(msg.params?.prompt) ? msg.params.prompt : []
    const text = blocks.find(item => item?.type === 'text')?.text || ''
    const imageBlocks = blocks.filter(item => item?.type === 'image')
    const resourceLinkBlocks = blocks.filter(item => item?.type === 'resource_link')
    const resourceBlocks = blocks.filter(item => item?.type === 'resource')
    if (imageBlocks.length > 0 || resourceLinkBlocks.length > 0 || resourceBlocks.length > 0) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: promptSessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: JSON.stringify({
                text,
                imageCount: imageBlocks.length,
                mimes: imageBlocks.map(item => item.mimeType),
                sizes: imageBlocks.map(item => Buffer.from(String(item.data || ''), 'base64').byteLength),
                ...(resourceLinkBlocks.length > 0
                  ? {
                      resourceLinks: resourceLinkBlocks.map(item => ({
                        name: item.name,
                        mimeType: item.mimeType,
                        size: item.size,
                        diskBytes:
                          typeof item.uri === 'string' && item.uri.startsWith('file://')
                            ? readFileSync(fileURLToPath(item.uri)).byteLength
                            : -1,
                      })),
                    }
                  : {}),
                ...(resourceBlocks.length > 0
                  ? {
                      embeddedResources: resourceBlocks.map(item => ({
                        mimeType: item.resource?.mimeType,
                        text: item.resource?.text,
                        diskBytes:
                          typeof item.resource?.uri === 'string' &&
                          item.resource.uri.startsWith('file://')
                            ? readFileSync(fileURLToPath(item.resource.uri)).byteLength
                            : -1,
                      })),
                    }
                  : {}),
              }),
            },
          },
        },
      })
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
      return
    }
    if (text === 'run-mcp-flow' && mcpConfig) {
      const replies = await callMcpServer(mcpConfig, [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'ssh_exec', arguments: {} } },
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'database_mutate', arguments: { sql: 'UPDATE t SET a = 1 WHERE id = 1' } },
        },
      ])
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: promptSessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: JSON.stringify(replies) },
          },
        },
      })
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
      return
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: promptSessionId,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '正在分析' } },
      },
    })
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: promptSessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-1',
          title: '编辑 README.md',
          kind: 'edit',
          status: 'in_progress',
          content: [{ type: 'diff', path: 'README.md', oldText: 'old', newText: 'new' }],
        },
      },
    })
    pendingPromptId = msg.id
    pendingToolStep = true
    send({
      jsonrpc: '2.0',
      id: 99,
      method: 'session/request_permission',
      params: {
        sessionId: promptSessionId,
        toolCall: { toolCallId: 'tc-1', title: '写入 README.md', kind: 'edit' },
        options: [
          { optionId: 'allow_once', name: '允许本次', kind: 'allow_once' },
          { optionId: 'reject_once', name: '拒绝', kind: 'reject_once' },
        ],
      },
    })
    return
  }
  if (msg.id === 99 && pendingToolStep) {
    pendingToolStep = false
    const outcome = msg.result?.outcome?.optionId || msg.result?.outcome?.outcome || 'unknown'
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: activeRemoteSessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-1',
          status: 'completed',
          rawOutput: 'perm:' + outcome,
        },
      },
    })
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: activeRemoteSessionId,
        update: {
          sessionUpdate: 'usage_update',
          used: 4096,
          size: 32768,
          cost: { amount: 0.05, currency: 'USD' },
        },
      },
    })
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: activeRemoteSessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '已完成：' + outcome },
        },
      },
    })
    send({
      jsonrpc: '2.0',
      id: pendingPromptId,
      result: {
        stopReason: 'end_turn',
        usage: { inputTokens: 1200, outputTokens: 300, totalTokens: 1500 },
      },
    })
  }
}

process.stdin.on('data', chunk => {
  buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk)
  let idx = buffer.indexOf('\\n')
  while (idx >= 0) {
    const line = buffer.slice(0, idx).trim()
    buffer = buffer.slice(idx + 1)
    if (line) void handle(JSON.parse(line))
    idx = buffer.indexOf('\\n')
  }
})
`

function createMockToolRegistry(ctx) {
  return {
    get(toolName) {
      if (toolName === 'database_mutate') {
        return {
          name: 'database_mutate',
          description: '执行需要确认的数据库变更',
          parameters: {
            type: 'object',
            properties: { sql: { type: 'string' } },
            required: ['sql'],
          },
          output: { render: (_args, value) => [{ type: 'text', text: String(value) }] },
          async execute(args, exec) {
            const answer = await ctx.userQuestions.ask({
              agent: exec.agent,
              signal: exec.signal,
              questions: [
                {
                  id: 'mydsh-database-consent:db-1',
                  header: '数据库写入确认',
                  question: '确认执行此 SQL？',
                  detail: String(args.sql),
                  options: [{ label: '允许本次操作' }, { label: '拒绝' }],
                },
              ],
            })
            return `db-approved:${answer.answers[0]?.selected.join(',')}`
          },
        }
      }
      if (toolName === 'ssh_exec') {
        return {
          name: 'ssh_exec',
          description: 'SSH 远程命令',
          parameters: { type: 'object', properties: {} },
          output: { render: () => [{ type: 'text', text: 'ssh-ok' }] },
          async execute() {
            return 'ssh-ok'
          },
        }
      }
      return undefined
    },
    schemas: () => [
      {
        name: 'database_mutate',
        description: '执行需要确认的数据库变更',
        parameters: { type: 'object', properties: { sql: { type: 'string' } }, required: ['sql'] },
      },
      {
        name: 'ssh_exec',
        description: 'SSH 远程命令',
        parameters: { type: 'object', properties: {} },
      },
      {
        name: 'converter_install',
        description: '内部安装工具',
        parameters: { type: 'object', properties: {} },
      },
    ],
    checkGuards: () => undefined,
  }
}

/** 创建带隔离临时目录、Mock ACP 服务端与模拟 MCP Bridge 的完整测试环境。 */
export async function createAcpTestHarness(tempDirs, harnessOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mydsh-acp-test-'))
  tempDirs.push(root)
  const projectDir = join(root, 'workspace')
  const dataDir = join(root, 'data')
  const runtimeDir = join(root, 'runtime')
  const mockScript = join(root, 'mock-acp-server.mjs')
  const spawnLogFile = join(root, 'spawn.log')
  const renderedScript = MOCK_ACP_SERVER_SCRIPT.replace(
    '__SPAWN_LOG_FILE__',
    JSON.stringify(spawnLogFile),
  )
  const configDir = join(root, 'config')
  await Promise.all([
    writeFile(mockScript, renderedScript, 'utf8'),
    mkdir(projectDir, { recursive: true }),
    mkdir(dataDir, { recursive: true }),
    mkdir(configDir, { recursive: true }),
    mkdir(runtimeDir, { recursive: true }),
  ])

  const ctx = new Context()
  await ctx.plugin(PersistedSessionDataService).await()
  await ctx.plugin(SessionProjectionRegistry).await()
  await ctx.plugin(AgentRegistry).await()
  await ctx.plugin(UserQuestionService).await()
  const disposedAgentIds = []
  ctx.on('agent/disposed', ({ agent }) => {
    disposedAgentIds.push(agent.id)
  })
  ctx.provide('dshHomePath', (...parts) => join(dataDir, ...parts))
  ctx.provide('mydshConfigPath', (...parts) => join(configDir, ...parts))
  ctx.provide('mydshConnectionSystem', { token: TEST_ACP_WINDOW_TOKEN })
  const defaultWorkspaces = [
    { id: 'ws-1', path: projectDir, title: '测试项目' },
    ...(typeof harnessOptions.extraWorkspaces === 'function'
      ? harnessOptions.extraWorkspaces({ root, projectDir, dataDir })
      : []),
  ]
  const workspaceMap = new Map(defaultWorkspaces.map(item => [String(item.id), item]))
  ctx.provide('workspaceRegistry', {
    get: id => workspaceMap.get(String(id)),
    list: () => [...workspaceMap.values()],
  })
  if (typeof harnessOptions.managedProjects === 'function') {
    const managedList = harnessOptions.managedProjects({ root, projectDir, dataDir })
    ctx.provide('mydshProjects', {
      list: async () => managedList,
    })
  }

  const leases = new CliLeaseStore()
  const toolRegistry = createMockToolRegistry(ctx)
  const ipcEndpoint =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\mydsh-acp-test-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
      : join(runtimeDir, 'bridge.sock')
  const server = createServer(socket => {
    let raw = ''
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      raw += chunk
      const idx = raw.indexOf('\n')
      if (idx < 0) return
      const req = JSON.parse(raw.slice(0, idx))
      const lease = leases.verify(req.lease)
      if (!lease) {
        socket.end(`${JSON.stringify({ ok: false, error: '租约无效' })}\n`)
        return
      }
      void dispatchMcpRequest({
        ctx,
        registry: toolRegistry,
        lease,
        capturesDir: runtimeDir,
        request: req,
        connectionSignal: new AbortController().signal,
      }).then(res => {
        socket.end(`${JSON.stringify(res)}\n`)
      })
    })
  })
  await new Promise(resolve => server.listen(ipcEndpoint, resolve))
  // 按生产环境 mydsh-cli-bridge 的两段式插件注册模拟，验证跨插件经 ctx.get() 读取不会触发 strict inject 报错。
  await ctx
    .plugin(inner => {
      inner.provide('mydshCliBridge')
      inner.mydshCliBridge = {
        endpoint: ipcEndpoint,
        cliBinaryPath: '',
        nodeExecutable: process.execPath,
        runtimeDir,
        listHiddenSchemas: () => toolRegistry.schemas(),
        issueTestLease: agent => leases.issue(agent),
        issueScopedLease: options => leases.issueScoped(options),
      }
    })
    .await()
  ctx.effect(() => () => {
    leases.clear()
    server.close()
  })

  await ctx.plugin(AcpService).await()
  return {
    ctx,
    service: ctx.mydshAcp,
    mockScript,
    spawnLogFile,
    projectDir,
    dataDir,
    configDir,
    disposedAgentIds,
  }
}
