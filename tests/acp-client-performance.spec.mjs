/**
 * `@mydsh/acp` 后台载荷截断、用量去重、事件队列合帧与 NDJSON 游标解帧回归测试。
 */
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { AcpStorage } from '../packages/acp/client/lib/profiles.js'
import { JsonRpcStdioTransport } from '../packages/acp/client/lib/protocol.js'
import { streamAcpSessionEvents } from '../packages/acp/client/lib/session-events.js'
import { AcpSnapshotStore } from '../packages/acp/client/lib/session-snapshots.js'
import {
  mergeSessionUsage,
  normalizeSessionUpdate,
} from '../packages/acp/client/lib/update-normalizer.js'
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

describe('@mydsh/acp 后台事件合帧与载荷收紧', () => {
  it('截断超大 diff 载荷并限制单次工具更新的 diff 数量', () => {
    const oversizedOld = 'a'.repeat(12_000)
    const oversizedNew = 'b'.repeat(12_000)
    const manyDiffs = Array.from({ length: 28 }, (_, index) => ({
      type: 'diff',
      path: `src/file-${String(index)}.ts`,
      oldText: oversizedOld,
      newText: oversizedNew,
    }))
    const normalized = normalizeSessionUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-big',
      title: '批量编辑',
      status: 'completed',
      content: manyDiffs,
    })
    expect(normalized.kind).toBe('tool')
    if (normalized.kind === 'tool') {
      expect(normalized.diffs).toHaveLength(20)
      expect(normalized.diffs[0].patch.length).toBeGreaterThan(0)
      // 已生成 unified diff 时回退文本收紧为极短预览，大幅压低大历史快照体积。
      expect(normalized.diffs[0].oldText.length).toBeLessThanOrEqual(257)
      expect(normalized.diffs[0].newText.length).toBeLessThanOrEqual(257)
      expect(normalized.diffs[0].newText.endsWith('…')).toBe(true)
    }
  })

  it('在截断之前从完整前后文本计算带真实行号的 Unified Diff，并清理 Windows 前导斜杠路径与空输出噪声', () => {
    const prefix = Array.from(
      { length: 120 },
      (_, index) => `const line${String(index + 1)} = ${String(index + 1)}`,
    ).join('\n')
    const oldText = `${prefix}\nconst target = 'old-value'\nconst tail = true`
    const newText = `${prefix}\nconst target = 'new-value'\nconst extra = 42\nconst tail = true`
    const normalized = normalizeSessionUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-diff',
      title: '编辑文件',
      kind: 'edit',
      status: 'completed',
      rawInput: { Path: '/E:/Projects/MyDeepSeekHarness/src/demo.ts' },
      rawOutput: {},
      locations: [{ path: '/E:/Projects/MyDeepSeekHarness/src/demo.ts', line: 121 }],
      content: [
        {
          type: 'diff',
          path: '/E:/Projects/MyDeepSeekHarness/src/demo.ts',
          oldText,
          newText,
        },
      ],
    })
    expect(normalized.kind).toBe('tool')
    if (normalized.kind === 'tool') {
      expect(normalized.outputText).toBeNull()
      expect(normalized.diffs).toHaveLength(1)
      const diff = normalized.diffs[0]
      expect(diff.path).toBe('E:/Projects/MyDeepSeekHarness/src/demo.ts')
      expect(diff.additions).toBe(2)
      expect(diff.deletions).toBe(1)
      expect(diff.patch).toContain('@@ -118,')
      expect(diff.patch).toContain("-const target = 'old-value'")
      expect(diff.patch).toContain("+const target = 'new-value'")
      expect(diff.patch).toContain('+const extra = 42')
    }
  })

  it('用量读数无实质变化时 mergeSessionUsage 返回原对象引用', () => {
    const initial = mergeSessionUsage(null, {
      contextUsed: 4_096,
      contextSize: 32_768,
      totalTokens: 1_500,
    })
    const identical = mergeSessionUsage(initial, {
      contextUsed: 4_096,
      contextSize: 32_768,
    })
    expect(identical).toBe(initial)
    const updated = mergeSessionUsage(initial, { contextUsed: 5_000 })
    expect(updated).not.toBe(initial)
    expect(updated.contextUsed).toBe(5_000)
  })

  it('streamAcpSessionEvents 在消费前自动合并相邻的 item-delta、同 ID item-upsert 与 session 事件', async () => {
    const listeners = new Set()
    const fakeClient = {
      subscribe(fn) {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
      getSnapshot() {
        return {
          session: { id: 's1' },
          timeline: [],
          pendingPermissions: [],
          pendingInteractions: [],
        }
      },
      isClosed() {
        return false
      },
    }
    const emit = event => {
      for (const fn of listeners) fn(event)
    }

    const controller = new AbortController()
    const iterator = streamAcpSessionEvents(fakeClient, controller.signal)[Symbol.asyncIterator]()
    const first = await iterator.next()
    expect(first.value.type).toBe('snapshot')

    // 连续推送多条相邻 delta、同 ID tool upsert 与重复 session 更新
    emit({ type: 'item-delta', id: 'a1', kind: 'assistant', delta: '你' })
    emit({ type: 'item-delta', id: 'a1', kind: 'assistant', delta: '好' })
    emit({ type: 'item-delta', id: 'a1', kind: 'assistant', delta: '，世界' })
    emit({
      type: 'item-upsert',
      item: { kind: 'tool', id: 't1', status: 'in_progress', title: '编辑' },
    })
    emit({
      type: 'item-upsert',
      item: { kind: 'tool', id: 't1', status: 'completed', title: '编辑' },
    })
    emit({ type: 'session', session: { id: 's1', updatedAt: 1 } })
    emit({ type: 'session', session: { id: 's1', updatedAt: 2 } })

    const e1 = await iterator.next()
    const e2 = await iterator.next()
    const e3 = await iterator.next()
    expect(e1.value).toEqual({
      type: 'item-delta',
      id: 'a1',
      kind: 'assistant',
      delta: '你好，世界',
    })
    expect(e2.value).toEqual({
      type: 'item-upsert',
      item: { kind: 'tool', id: 't1', status: 'completed', title: '编辑' },
    })
    expect(e3.value).toEqual({ type: 'session', session: { id: 's1', updatedAt: 2 } })

    controller.abort()
    await iterator.next()
  })

  it('JsonRpcStdioTransport 游标解帧能完整处理单块多行突发与半行分片', () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const transport = new JsonRpcStdioTransport(stdin, stdout)
    const received = []
    transport.onNotification((method, params) => {
      received.push({ method, params })
    })

    stdout.write(
      '{"jsonrpc":"2.0","method":"session/update","params":{"n":1}}\n' +
        '{"jsonrpc":"2.0","method":"session/update","params":{"n":2}}\n' +
        '{"jsonrpc":"2.0","method":"session/up',
    )
    stdout.write('date","params":{"n":3}}\n')

    expect(received).toEqual([
      { method: 'session/update', params: { n: 1 } },
      { method: 'session/update', params: { n: 2 } },
      { method: 'session/update', params: { n: 3 } },
    ])
    transport.close('测试结束')
  })

  it('恢复历史 ACP 会话与切模型不改写原 updatedAt，仅真正发送新消息时推进时间', async () => {
    const { ctx, service, mockScript, dataDir, projectDir } = await createAcpTestHarness(tempDirs)
    try {
      const custom = await service.saveProfile(TOKEN, {
        id: null,
        revision: null,
        name: 'Mock History ACP',
        command: process.execPath,
        args: [mockScript],
        sandbox: false,
        defaultDomains: ['database'],
        disabled: false,
      })
      const historicalUpdatedAt = 1_700_000_000_000
      const storage = new AcpStorage(join(dataDir, 'acp'))
      await storage.recordHistory({
        remoteSessionId: 'remote-hist-1',
        profileId: custom.id,
        projectId: 'ws-1',
        workspaceId: 'ws-1',
        cwd: projectDir,
        title: '旧历史会话',
        source: 'local',
        updatedAt: historicalUpdatedAt,
      })
      const opened = await service.openSession(
        TOKEN,
        {
          profileId: custom.id,
          remoteSessionId: 'remote-hist-1',
          projectId: 'ws-1',
          workspaceId: 'ws-1',
          title: '旧历史会话',
          enabledDomains: ['database'],
          updatedAt: historicalUpdatedAt,
        },
        new AbortController().signal,
      )
      expect(opened.updatedAt).toBe(historicalUpdatedAt)

      // 切换模型与模式不推进原历史时间戳
      const afterModel = await service.setModel(TOKEN, opened.id, 'model-b')
      expect(afterModel.updatedAt).toBe(historicalUpdatedAt)
      const afterMode = await service.setMode(TOKEN, opened.id, 'plan')
      expect(afterMode.updatedAt).toBe(historicalUpdatedAt)

      // 真正发送新消息后，updatedAt 才推进到当前时间
      const eventsDone = new Promise(resolve => {
        const abort = new AbortController()
        void (async () => {
          for await (const event of service.events(TOKEN, opened.id, abort.signal)) {
            if (event.type === 'session' && event.session.updatedAt > historicalUpdatedAt) {
              abort.abort()
              resolve(event.session.updatedAt)
              return
            }
          }
        })()
      })
      service.prompt(TOKEN, opened.id, '继续追问')
      const bumpedAt = await eventsDone
      expect(bumpedAt).toBeGreaterThan(historicalUpdatedAt)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('命中新鲜本地快照时优先走 session/resume 秒开，远端更新后自动回退 session/load 并支持删除清理', async () => {
    const { ctx, service, dataDir, projectDir } = await createAcpTestHarness(tempDirs)
    const rpcLogPath = join(dataDir, 'rpc-methods.log')
    const resumeMockScript = join(dataDir, 'resume-mock-acp.mjs')
    await writeFile(
      resumeMockScript,
      `
import { appendFileSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'

const LOG_FILE = ${JSON.stringify(rpcLogPath)}
const decoder = new StringDecoder('utf8')
let buf = ''
let loadCount = 0

function send(frame) {
  process.stdout.write(JSON.stringify(frame) + '\\n')
}

function handle(msg) {
  appendFileSync(LOG_FILE, msg.method + '\\n')
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'Resume Mock ACP', version: '1.0.0' },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { list: {}, load: {}, resume: {}, close: {} },
        },
      },
    })
    return
  }
  if (msg.method === 'session/load') {
    loadCount += 1
    const sid = String(msg.params?.sessionId || 'hist-fast-1')
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '历史提问 #' + loadCount } },
      },
    })
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '历史答复 #' + loadCount } },
      },
    })
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid } })
    return
  }
  if (msg.method === 'session/resume') {
    const sid = String(msg.params?.sessionId || 'hist-fast-1')
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid } })
    return
  }
  if (msg.method === 'session/close') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
  }
}

process.stdin.on('data', chunk => {
  buf += typeof chunk === 'string' ? chunk : decoder.write(chunk)
  let idx = buf.indexOf('\\n')
  while (idx >= 0) {
    const line = buf.slice(0, idx).trim()
    buf = buf.slice(idx + 1)
    if (line) handle(JSON.parse(line))
    idx = buf.indexOf('\\n')
  }
})
`,
      'utf8',
    )

    try {
      const profile = await service.saveProfile(TOKEN, {
        id: null,
        revision: null,
        name: 'Resume Fast ACP',
        command: process.execPath,
        args: [resumeMockScript],
        sandbox: false,
        defaultDomains: [],
        disabled: false,
      })
      const baseUpdatedAt = 1_750_000_000_000
      const storage = new AcpStorage(join(dataDir, 'acp'))
      await storage.recordHistory({
        remoteSessionId: 'hist-fast-1',
        profileId: profile.id,
        projectId: 'ws-1',
        workspaceId: 'ws-1',
        cwd: projectDir,
        title: '快速恢复测试',
        source: 'local',
        updatedAt: baseUpdatedAt,
      })
      const waitReadySnapshot = async (sessionId, requireImmediate = false) => {
        const abort = new AbortController()
        let latest = null
        for await (const event of service.events(TOKEN, sessionId, abort.signal)) {
          if (event.type === 'snapshot') {
            latest = event.snapshot
            if (requireImmediate || latest.session.status !== 'starting') {
              abort.abort()
              return latest
            }
          } else if (
            event.type === 'session' &&
            event.session.status !== 'starting' &&
            latest &&
            latest.timeline.length > 0
          ) {
            abort.abort()
            return { ...latest, session: event.session }
          }
        }
        return latest
      }

      // 1. 首次打开无本地缓存，走 session/load 全量回放并持久化快照
      const first = await service.openSession(
        TOKEN,
        {
          profileId: profile.id,
          remoteSessionId: 'hist-fast-1',
          projectId: 'ws-1',
          workspaceId: 'ws-1',
          title: '快速恢复测试',
          enabledDomains: [],
          updatedAt: baseUpdatedAt,
        },
        new AbortController().signal,
      )
      const firstSnap = await waitReadySnapshot(first.id)
      expect(firstSnap.timeline.map(item => item.text)).toEqual(['历史提问 #1', '历史答复 #1'])
      await service.closeSession(TOKEN, first.id)

      // 2. 再次以相同 updatedAt 打开：命中本地快照，首帧快照即含历史并走 session/resume 而非 session/load
      const second = await service.openSession(
        TOKEN,
        {
          profileId: profile.id,
          remoteSessionId: 'hist-fast-1',
          projectId: 'ws-1',
          workspaceId: 'ws-1',
          title: '快速恢复测试',
          enabledDomains: [],
          updatedAt: baseUpdatedAt,
        },
        new AbortController().signal,
      )
      const secondSnap = await waitReadySnapshot(second.id, true)
      expect(secondSnap.timeline.map(item => item.text)).toEqual(['历史提问 #1', '历史答复 #1'])
      // 等后台 resume/初始化完成再关闭，确保 RPC 日志记录完整
      await waitReadySnapshot(second.id)
      await service.closeSession(TOKEN, second.id)

      // 3. 远端 updatedAt 推进超过时钟误差阈值：缓存判过期，自动回退 session/load 拉取最新内容
      const third = await service.openSession(
        TOKEN,
        {
          profileId: profile.id,
          remoteSessionId: 'hist-fast-1',
          projectId: 'ws-1',
          workspaceId: 'ws-1',
          title: '快速恢复测试',
          enabledDomains: [],
          updatedAt: baseUpdatedAt + 10_000,
        },
        new AbortController().signal,
      )
      const thirdSnap = await waitReadySnapshot(third.id)
      expect(thirdSnap.timeline.map(item => item.text)).toEqual(['历史提问 #2', '历史答复 #2'])
      await service.closeSession(TOKEN, third.id)

      const methods = (await readFile(rpcLogPath, 'utf8'))
        .trim()
        .split(/\r?\n/u)
        .filter(item => item === 'session/load' || item === 'session/resume')
      expect(methods).toEqual(['session/load', 'session/resume', 'session/load'])

      // 4. 删除会话后必须同步删除磁盘快照，且不得再次恢复
      const snapshotStore = new AcpSnapshotStore(join(dataDir, 'acp'))
      expect(await snapshotStore.load(profile.id, 'hist-fast-1')).not.toBeNull()
      await service.deleteSession(TOKEN, {
        profileId: profile.id,
        sessionId: null,
        remoteSessionId: 'hist-fast-1',
      })
      expect(await snapshotStore.load(profile.id, 'hist-fast-1')).toBeNull()
      await expect(
        service.openSession(
          TOKEN,
          {
            profileId: profile.id,
            remoteSessionId: 'hist-fast-1',
            projectId: 'ws-1',
            workspaceId: 'ws-1',
            title: '快速恢复测试',
            enabledDomains: [],
          },
          new AbortController().signal,
        ),
      ).rejects.toThrow('仅支持恢复由 MyDSH 创建的 ACP 历史会话')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('严格隔离外部引擎的历史会话，仅列举并允许恢复归属于 MyDSH 且匹配工作区的记录', async () => {
    const { ctx, service, mockScript, dataDir } = await createAcpTestHarness(tempDirs)
    try {
      const custom = await service.saveProfile(TOKEN, {
        id: null,
        revision: null,
        name: 'Isolated History ACP',
        command: process.execPath,
        args: [mockScript],
        sandbox: false,
        defaultDomains: [],
        disabled: false,
      })
      // 即使远端 session/list 返回同工作区外部会话，MyDSH 列表与恢复接口都必须隔离阻断。
      expect(
        await service.listSessions(
          TOKEN,
          { profileId: custom.id, projectId: 'ws-1', workspaceId: 'ws-1' },
          new AbortController().signal,
        ),
      ).toEqual([])
      await expect(
        service.openSession(
          TOKEN,
          {
            profileId: custom.id,
            remoteSessionId: 'remote-hist-1',
            projectId: 'ws-1',
            workspaceId: 'ws-1',
            title: '外部工具历史会话',
            enabledDomains: [],
          },
          new AbortController().signal,
        ),
      ).rejects.toThrow('仅支持恢复由 MyDSH 创建的 ACP 历史会话')

      // 本地索引中属于其他工作目录的 MyDSH 会话也不能在当前工作区被恢复。
      const storage = new AcpStorage(join(dataDir, 'acp'))
      await storage.recordHistory({
        remoteSessionId: 'other-ws-session',
        profileId: custom.id,
        projectId: 'ws-other',
        workspaceId: 'ws-other',
        cwd: join(dataDir, 'other-workspace'),
        title: '其他工作区自建会话',
        source: 'local',
        updatedAt: 1_750_000_000_000,
      })
      await expect(
        service.openSession(
          TOKEN,
          {
            profileId: custom.id,
            remoteSessionId: 'other-ws-session',
            projectId: 'ws-1',
            workspaceId: 'ws-1',
            title: '其他工作区自建会话',
            enabledDomains: [],
          },
          new AbortController().signal,
        ),
      ).rejects.toThrow('不属于当前项目工作区')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
