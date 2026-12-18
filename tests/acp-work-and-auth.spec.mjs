/**
 * `@mydsh/acp` Work 受控目录（`project:work`）与服务端 `-32000 Authentication required` 认证识别测试。
 * 使用系统临时目录中的确定性 Mock stdio ACP 脚本运行，不访问网络且不依赖真实账号。
 */
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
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

describe('@mydsh/acp Work 空间与未认证检测', () => {
  it('在 Work 空间（project:work）未登记持久工作区时仍可基于受控 work 目录创建与查询 ACP 会话', async () => {
    const { ctx, service, mockScript, dataDir } = await createAcpTestHarness(tempDirs)
    try {
      const custom = await service.saveProfile(TOKEN, {
        id: null,
        revision: null,
        name: 'Work ACP',
        command: process.execPath,
        args: [mockScript],
        sandbox: false,
        defaultDomains: ['database'],
        disabled: false,
      })
      const created = await service.createSession(
        TOKEN,
        {
          profileId: custom.id,
          projectId: 'project:work',
          workspaceId: null,
          enabledDomains: ['database'],
        },
        new AbortController().signal,
      )
      expect(created.projectId).toBe('project:work')
      expect(created.cwd.endsWith('work')).toBe(true)
      expect(
        created.cwd.startsWith(join(dataDir, '..')) || created.cwd.includes('mydsh-acp-test-'),
      ).toBe(true)

      const abort = new AbortController()
      const turn = (async () => {
        for await (const event of service.events(TOKEN, created.id, abort.signal)) {
          if (
            event.type === 'session' &&
            event.session.title !== '新 ACP 会话' &&
            event.session.status === 'idle'
          ) {
            abort.abort()
          }
        }
      })()
      service.prompt(TOKEN, created.id, '整理今天待办', [])
      await turn
      await service.closeSession(TOKEN, created.id)

      const history = await service.listSessions(
        TOKEN,
        { profileId: custom.id, projectId: 'project:work', workspaceId: null },
        new AbortController().signal,
      )
      expect(history).toHaveLength(1)
      expect(history[0]?.projectId).toBe('project:work')
      expect(history[0]?.title).toBe('整理今天待办')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('外部 ACP 返回 -32000 Authentication required 时如实标记探测不可用并清理陈旧缓存', async () => {
    const { ctx, service, dataDir } = await createAcpTestHarness(tempDirs)
    const unauthFlag = join(dataDir, '..', 'require-auth.flag')
    const authScriptPath = join(dataDir, '..', 'mock-auth-acp.mjs')
    const authScript = `
import { existsSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
const FLAG = ${JSON.stringify(unauthFlag)}
const decoder = new StringDecoder('utf8')
let buffer = ''
function send(frame) { process.stdout.write(JSON.stringify(frame) + '\\n') }
process.stdin.on('data', chunk => {
  buffer += decoder.write(chunk)
  for (let idx = buffer.indexOf('\\n'); idx >= 0; idx = buffer.indexOf('\\n')) {
    const line = buffer.slice(0, idx).trim()
    buffer = buffer.slice(idx + 1)
    if (!line) continue
    const msg = JSON.parse(line)
    if (msg.method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true },
          agentInfo: { name: 'Auth Mock Server', version: '1.0.0' },
          authMethods: [{ id: 'oauth', name: 'OAuth 登录', description: 'Run cli login' }],
        },
      })
    } else if (msg.method === 'session/new') {
      if (existsSync(FLAG)) {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32000, message: 'Authentication required' },
        })
      } else {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: 'ok-1', configOptions: [] },
        })
      }
    } else if (msg.id !== undefined) {
      send({ jsonrpc: '2.0', id: msg.id, result: {} })
    }
  }
})
`
    await writeFile(authScriptPath, authScript, 'utf8')
    try {
      const profile = await service.saveProfile(TOKEN, {
        id: null,
        revision: null,
        name: 'Auth Mock',
        command: process.execPath,
        args: [authScriptPath],
        sandbox: false,
        defaultDomains: [],
        disabled: false,
      })

      // 先完成一次成功探测缓存绿灯，随后切到未认证态，验证 createSession 报错并剔除陈旧绿灯缓存。
      const initialProbe = await service.probeProfile(
        TOKEN,
        profile.id,
        new AbortController().signal,
      )
      expect(initialProbe.available).toBe(true)
      await writeFile(unauthFlag, '1', 'utf8')

      await expect(
        service.createSession(
          TOKEN,
          { profileId: profile.id, projectId: 'ws-1', workspaceId: 'ws-1', enabledDomains: [] },
          new AbortController().signal,
        ),
      ).rejects.toThrow('尚未完成认证')
      const statusAfterFail = await service.status(TOKEN)
      expect(statusAfterFail.probes.some(item => item.profileId === profile.id)).toBe(false)

      // 再次显式探测，应直接返回 available: false 与中文认证指引，而不再亮绿灯。
      const failedProbe = await service.probeProfile(
        TOKEN,
        profile.id,
        new AbortController().signal,
      )
      expect(failedProbe.available).toBe(false)
      expect(failedProbe.error).toContain('OAuth 登录')
      expect(failedProbe.authMethods).toHaveLength(1)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
