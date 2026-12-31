/**
 * ACP 历史会话模型与推理强度持久化及主动恢复综合回归测试。
 * 使用确定性 Mock stdio ACP 进程模拟远端引擎在 `session/load`、`session/resume`
 * 与工作区重绑时回落全局默认值的真实行为，验证全路径恢复、无闪烁遮蔽与降级安全。
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { LiveAcpSessionClient } from '../packages/acp/client/lib/client.js'
import { AcpStorage } from '../packages/acp/client/lib/profiles.js'
import { AcpSnapshotStore } from '../packages/acp/client/lib/session-snapshots.js'
import {
  createAcpTestHarness,
  TEST_ACP_WINDOW_TOKEN as TOKEN,
} from './helpers/acp-client-fixture.mjs'

const tempDirs = []

afterEach(async () => {
  const dirs = tempDirs.splice(0)
  await Promise.all(
    dirs.map(dir => rm(dir, { recursive: true, force: true }).catch(() => undefined)),
  )
})

const RESETTING_ACP_SERVER_SCRIPT = `
import { appendFileSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'

const RPC_LOG = __RPC_LOG__
const SUPPORTS_RESUME = __SUPPORTS_RESUME__
const LOAD_DELAY_MS = __LOAD_DELAY_MS__
const REJECT_MODEL = __REJECT_MODEL__
const EMIT_DEFAULT_UPDATE_ON_LOAD = __EMIT_DEFAULT_UPDATE_ON_LOAD__

const decoder = new StringDecoder('utf8')
let buffer = ''
let sessionCounter = 0
let currentModel = 'model-a'
let currentThought = 'high'
let currentMode = 'default'

function logRpc(method, params) {
  appendFileSync(RPC_LOG, JSON.stringify({ method, params }) + '\\n')
}

function buildConfigOptions() {
  const options = [
    {
      id: 'model',
      category: 'model',
      type: 'select',
      currentValue: currentModel,
      options: [
        { value: 'model-a', name: '模型 A' },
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
    ],
  })
  return options
}

function send(frame) {
  process.stdout.write(JSON.stringify(frame) + '\\n')
}

async function handle(msg) {
  logRpc(msg.method, msg.params ?? null)
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'Resetting ACP', version: '1.0.0' },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: {
            load: {},
            ...(SUPPORTS_RESUME ? { resume: {} } : {}),
            close: {},
          },
        },
      },
    })
    return
  }
  if (msg.method === 'session/new') {
    sessionCounter += 1
    currentModel = 'model-a'
    currentThought = 'high'
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'remote-' + sessionCounter,
        configOptions: buildConfigOptions(),
      },
    })
    return
  }
  if (msg.method === 'session/resume' || msg.method === 'session/load') {
    // 故意模拟真实 ACP CLI：恢复/加载时总是回落为引擎全局默认值 model-a + high。
    currentModel = 'model-a'
    currentThought = 'high'
    const sessionId = String(msg.params?.sessionId || 'remote-1')
    if (msg.method === 'session/load') {
      if (EMIT_DEFAULT_UPDATE_ON_LOAD) {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: {
              sessionUpdate: 'config_option_update',
              configOptions: buildConfigOptions(),
            },
          },
        })
      }
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: '历史提问' },
          },
        },
      })
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '历史回答' },
          },
        },
      })
      if (LOAD_DELAY_MS > 0) {
        await new Promise(resolve => setTimeout(resolve, LOAD_DELAY_MS))
      }
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId,
        configOptions: buildConfigOptions(),
      },
    })
    return
  }
  if (msg.method === 'session/set_config_option') {
    if (msg.params?.configId === 'model') {
      if (REJECT_MODEL && msg.params.value === REJECT_MODEL) {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: '模型不可用' } })
        return
      }
      currentModel = msg.params.value
      // 模拟引擎切模型时重置推理强度为默认 high。
      currentThought = 'high'
    }
    if (msg.params?.configId === 'thought_level') {
      currentThought = msg.params.value
    }
    if (msg.params?.configId === 'mode') {
      currentMode = msg.params.value
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: buildConfigOptions() } })
    return
  }
  if (msg.method === 'session/prompt') {
    const sessionId = String(msg.params?.sessionId || 'remote-1')
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: JSON.stringify({ model: currentModel, thought: currentThought }),
          },
        },
      },
    })
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
    return
  }
  if (msg.method === 'session/close') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
  }
}

process.stdin.on('data', chunk => {
  buffer += decoder.write(chunk)
  let idx = buffer.indexOf('\\n')
  while (idx >= 0) {
    const line = buffer.slice(0, idx).trim()
    buffer = buffer.slice(idx + 1)
    if (line) void handle(JSON.parse(line))
    idx = buffer.indexOf('\\n')
  }
})
`

async function writeResettingServer(root, options = {}) {
  const rpcLog = join(root, `rpc-${Math.random().toString(16).slice(2, 8)}.log`)
  const scriptPath = join(root, `resetting-acp-${Math.random().toString(16).slice(2, 8)}.mjs`)
  await writeFile(rpcLog, '', 'utf8')
  const code = RESETTING_ACP_SERVER_SCRIPT.replace('__RPC_LOG__', JSON.stringify(rpcLog))
    .replace('__SUPPORTS_RESUME__', JSON.stringify(Boolean(options.supportsResume)))
    .replace('__LOAD_DELAY_MS__', JSON.stringify(options.loadDelayMs ?? 0))
    .replace('__REJECT_MODEL__', JSON.stringify(options.rejectModel ?? null))
    .replace(
      '__EMIT_DEFAULT_UPDATE_ON_LOAD__',
      JSON.stringify(Boolean(options.emitDefaultUpdateOnLoad)),
    )
  await writeFile(scriptPath, code, 'utf8')
  return { scriptPath, rpcLog }
}

async function readRpcLog(rpcLog) {
  const text = (await readFile(rpcLog, 'utf8')).trim()
  return text ? text.split(/\r?\n/u).map(line => JSON.parse(line)) : []
}

async function waitForIdleSession(service, sessionId) {
  const abort = new AbortController()
  let lastSummary = null
  const seenModels = []
  for await (const event of service.events(TOKEN, sessionId, abort.signal)) {
    let summary = null
    if (event.type === 'snapshot') summary = event.snapshot.session
    else if (event.type === 'session') summary = event.session
    if (summary) {
      lastSummary = summary
      seenModels.push({ model: summary.currentModelId, thought: summary.currentThoughtLevelId })
      if (summary.status === 'idle' || summary.status === 'error') {
        abort.abort()
      }
    }
  }
  return { lastSummary, seenModels }
}

async function runSimplePrompt(service, sessionId, text) {
  const abort = new AbortController()
  let replyText = ''
  const task = (async () => {
    for await (const event of service.events(TOKEN, sessionId, abort.signal)) {
      if (
        event.type === 'item-upsert' &&
        event.item.kind === 'assistant' &&
        !event.item.streaming
      ) {
        replyText = event.item.text
      }
      if (replyText && event.type === 'session' && event.session.status === 'idle') {
        abort.abort()
      }
    }
  })()
  service.prompt(TOKEN, sessionId, text)
  await task
  return replyText
}

describe('ACP 历史会话模型与推理强度持久化与恢复', () => {
  it('session/load 重开时即使快照被淘汰且回放推送默认值，也能按先模型后强度无闪烁恢复', async () => {
    const { ctx, service, dataDir } = await createAcpTestHarness(tempDirs)
    try {
      const { scriptPath, rpcLog } = await writeResettingServer(dataDir, {
        supportsResume: false,
        emitDefaultUpdateOnLoad: true,
      })
      const profile = await service.saveProfile(TOKEN, {
        id: null,
        revision: null,
        name: 'Resetting Load ACP',
        command: process.execPath,
        args: [scriptPath],
        sandbox: false,
        defaultDomains: [],
        disabled: false,
      })

      const created = await service.createSession(
        TOKEN,
        { profileId: profile.id, projectId: 'ws-1', workspaceId: 'ws-1', enabledDomains: [] },
        new AbortController().signal,
      )
      await service.setModel(TOKEN, created.id, 'model-b')
      await service.setThoughtLevel(TOKEN, created.id, 'low')
      const firstReply = await runSimplePrompt(service, created.id, '先测试一次对话')
      expect(JSON.parse(firstReply)).toEqual({ model: 'model-b', thought: 'low' })
      await service.closeSession(TOKEN, created.id)

      // 确认 sessions.json 已持久记录 modelId 与 thoughtLevelId，并清空快照目录模拟 LRU 淘汰。
      const storage = new AcpStorage(join(dataDir, 'acp'))
      const stored = await storage.loadHistory()
      expect(stored[0]?.modelId).toBe('model-b')
      expect(stored[0]?.thoughtLevelId).toBe('low')
      await rm(join(dataDir, 'acp', 'snapshots'), { recursive: true, force: true })
      await writeFile(rpcLog, '', 'utf8')

      const reopened = await service.openSession(
        TOKEN,
        {
          profileId: profile.id,
          remoteSessionId: created.remoteSessionId,
          projectId: 'ws-1',
          workspaceId: 'ws-1',
          title: '先测试一次对话',
          enabledDomains: [],
        },
        new AbortController().signal,
      )
      const { lastSummary, seenModels } = await waitForIdleSession(service, reopened.id)
      expect(lastSummary?.currentModelId).toBe('model-b')
      expect(lastSummary?.currentThoughtLevelId).toBe('low')
      // 重开过程中界面不得闪现引擎默认 model-a。
      expect(seenModels.every(item => item.model === 'model-b')).toBe(true)

      const rpcs = await readRpcLog(rpcLog)
      const configCalls = rpcs.filter(item => item.method === 'session/set_config_option')
      expect(configCalls.map(item => [item.params.configId, item.params.value])).toEqual([
        ['model', 'model-b'],
        ['thought_level', 'low'],
      ])

      const secondReply = await runSimplePrompt(service, reopened.id, '确认远端真实模型')
      expect(JSON.parse(secondReply)).toEqual({ model: 'model-b', thought: 'low' })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('session/resume 快路径、旧版无字段历史回退旧快照以及固定无强度模型均能准确恢复', async () => {
    const { ctx, service, dataDir } = await createAcpTestHarness(tempDirs)
    try {
      const { scriptPath, rpcLog } = await writeResettingServer(dataDir, { supportsResume: true })
      const profile = await service.saveProfile(TOKEN, {
        id: null,
        revision: null,
        name: 'Resetting Resume ACP',
        command: process.execPath,
        args: [scriptPath],
        sandbox: false,
        defaultDomains: [],
        disabled: false,
      })

      // 1) session/resume 快路径恢复 model-b + low，且切模型/强度不发新消息也会立即触发快照落盘。
      const session = await service.createSession(
        TOKEN,
        { profileId: profile.id, projectId: 'ws-1', workspaceId: 'ws-1', enabledDomains: [] },
        new AbortController().signal,
      )
      await runSimplePrompt(service, session.id, '快路径历史')
      await service.setModel(TOKEN, session.id, 'model-b')
      await service.setThoughtLevel(TOKEN, session.id, 'low')
      await service.closeSession(TOKEN, session.id)

      const snapStore = new AcpSnapshotStore(join(dataDir, 'acp'))
      const savedSnap = await snapStore.load(profile.id, session.remoteSessionId)
      expect(savedSnap?.currentModelId).toBe('model-b')
      expect(savedSnap?.currentThoughtLevelId).toBe('low')

      await writeFile(rpcLog, '', 'utf8')
      const resumed = await service.openSession(
        TOKEN,
        {
          profileId: profile.id,
          remoteSessionId: session.remoteSessionId,
          projectId: 'ws-1',
          workspaceId: 'ws-1',
          title: '快路径历史',
          enabledDomains: [],
        },
        new AbortController().signal,
      )
      const resumedResult = await waitForIdleSession(service, resumed.id)
      expect(resumedResult.lastSummary?.currentModelId).toBe('model-b')
      expect(resumedResult.lastSummary?.currentThoughtLevelId).toBe('low')
      const resumeRpcs = await readRpcLog(rpcLog)
      expect(resumeRpcs.some(item => item.method === 'session/resume')).toBe(true)
      expect(
        resumeRpcs
          .filter(item => item.method === 'session/set_config_option')
          .map(item => [item.params.configId, item.params.value]),
      ).toEqual([
        ['model', 'model-b'],
        ['thought_level', 'low'],
      ])

      // 2) 切到不支持推理强度的 model-c，关闭后重开不应发无效 thought_level 请求。
      await service.setModel(TOKEN, resumed.id, 'model-c')
      await service.closeSession(TOKEN, resumed.id)
      await writeFile(rpcLog, '', 'utf8')

      const reopenedFixed = await service.openSession(
        TOKEN,
        {
          profileId: profile.id,
          remoteSessionId: session.remoteSessionId,
          projectId: 'ws-1',
          workspaceId: 'ws-1',
          title: '快路径历史',
          enabledDomains: [],
        },
        new AbortController().signal,
      )
      const fixedResult = await waitForIdleSession(service, reopenedFixed.id)
      expect(fixedResult.lastSummary?.currentModelId).toBe('model-c')
      expect(fixedResult.lastSummary?.currentThoughtLevelId).toBeNull()
      const fixedRpcs = (await readRpcLog(rpcLog)).filter(
        item => item.method === 'session/set_config_option',
      )
      expect(fixedRpcs.map(item => [item.params.configId, item.params.value])).toEqual([
        ['model', 'model-c'],
      ])
      await service.closeSession(TOKEN, reopenedFixed.id)

      // 3) 模拟升级前旧数据：sessions.json 缺少 modelId/thoughtLevelId，且快照过期但保留旧选型。
      const sessionsFile = join(dataDir, 'acp', 'sessions.json')
      const rawDoc = JSON.parse(await readFile(sessionsFile, 'utf8'))
      delete rawDoc.sessions[0].modelId
      delete rawDoc.sessions[0].thoughtLevelId
      rawDoc.sessions[0].updatedAt = Date.now() + 60_000
      await writeFile(sessionsFile, JSON.stringify(rawDoc, null, 2), 'utf8')
      await snapStore.save({
        ...savedSnap,
        updatedAt: 1_000,
        currentModelId: 'model-b',
        currentThoughtLevelId: 'low',
      })

      const legacyReopened = await service.openSession(
        TOKEN,
        {
          profileId: profile.id,
          remoteSessionId: session.remoteSessionId,
          projectId: 'ws-1',
          workspaceId: 'ws-1',
          title: '快路径历史',
          enabledDomains: [],
          updatedAt: rawDoc.sessions[0].updatedAt,
        },
        new AbortController().signal,
      )
      const legacyResult = await waitForIdleSession(service, legacyReopened.id)
      expect(legacyResult.lastSummary?.currentModelId).toBe('model-b')
      expect(legacyResult.lastSummary?.currentThoughtLevelId).toBe('low')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('恢复失败时优雅降级、启动期间用户主动切模型优先，且工作区重绑保留当前模型与强度', async () => {
    const { ctx, service, dataDir, projectDir } = await createAcpTestHarness(tempDirs)
    try {
      // 1) 远端拒绝恢复模型时优雅降级为引擎默认，不阻断打开。
      const rejectServer = await writeResettingServer(dataDir, { rejectModel: 'model-b' })
      const rejectClient = new LiveAcpSessionClient({
        id: '00000000-0000-4000-8000-000000000011',
        profile: {
          id: 'reject-acp',
          revision: 1,
          name: 'Reject ACP',
          builtin: null,
          command: process.execPath,
          args: [rejectServer.scriptPath],
          sandbox: false,
          defaultDomains: [],
          disabled: false,
        },
        projectId: 'ws-1',
        workspaceId: 'ws-1',
        cwd: projectDir,
        enabledDomains: [],
        resumeRemoteSessionId: 'remote-reject-1',
        initialTitle: '降级测试',
        initialModelId: 'model-b',
        initialThoughtLevelId: 'low',
      })
      const degraded = await rejectClient.start()
      expect(degraded.status).toBe('idle')
      expect(degraded.currentModelId).toBe('model-a')
      expect(degraded.currentThoughtLevelId).toBe('low')
      await rejectClient.close()

      // 2) 启动耗时期间用户主动切模型，跳过旧历史恢复且不死锁。
      const slowServer = await writeResettingServer(dataDir, { loadDelayMs: 80 })
      const slowClient = new LiveAcpSessionClient({
        id: '00000000-0000-4000-8000-000000000012',
        profile: {
          id: 'slow-acp',
          revision: 1,
          name: 'Slow ACP',
          builtin: null,
          command: process.execPath,
          args: [slowServer.scriptPath],
          sandbox: false,
          defaultDomains: [],
          disabled: false,
        },
        projectId: 'ws-1',
        workspaceId: 'ws-1',
        cwd: projectDir,
        enabledDomains: [],
        resumeRemoteSessionId: 'remote-slow-1',
        initialTitle: '抢占测试',
        initialModelId: 'model-b',
        initialThoughtLevelId: 'low',
      })
      const startTask = slowClient.start()
      const userSwitchTask = slowClient.setModel('model-c')
      await Promise.all([startTask, userSwitchTask])
      expect(slowClient.getSummary().currentModelId).toBe('model-c')
      expect(slowClient.getSummary().currentThoughtLevelId).toBeNull()
      await slowClient.close()

      // 3) 活动会话变更挂载目录触发工作区重绑后，仍保留当前选定的 model-b + low。
      const rebindServer = await writeResettingServer(dataDir, { supportsResume: true })
      const extraDir = join(dataDir, 'extra-mount')
      await mkdir(extraDir, { recursive: true })
      const rebindProfile = await service.saveProfile(TOKEN, {
        id: null,
        revision: null,
        name: 'Rebind ACP',
        command: process.execPath,
        args: [rebindServer.scriptPath],
        sandbox: false,
        defaultDomains: [],
        disabled: false,
      })
      const live = await service.createSession(
        TOKEN,
        {
          profileId: rebindProfile.id,
          projectId: 'ws-1',
          workspaceId: 'ws-1',
          enabledDomains: [],
        },
        new AbortController().signal,
      )
      await service.setModel(TOKEN, live.id, 'model-b')
      await service.setThoughtLevel(TOKEN, live.id, 'low')
      await service.notifyProjectPathsChanged({ id: 'ws-1', paths: [projectDir, extraDir] })
      const afterRebindReply = await runSimplePrompt(service, live.id, '重绑后验证选型')
      expect(JSON.parse(afterRebindReply)).toEqual({ model: 'model-b', thought: 'low' })
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
