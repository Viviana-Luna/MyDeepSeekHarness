/**
 * SSH Agent 工具集真实 ssh2（exec + SFTP）端到端测试（运行在 Vitest Node 进程）：
 * 启动本地回环 ssh2 测试服务端与 SFTP 映射桩，覆盖连接过滤与指纹守卫、SFTP 目录/文件读取、
 * 二进制与软链逃逸拦截、Unified Diff 写入审批与 mtime 冲突检测、命令分级授权、输出脱敏、
 * 超时控制、子 Agent 拦截以及重置指纹即时失效连接池。
 * 每个用例在 afterEach 中关闭 ssh2 服务端、销毁 Cordis 容器并清理临时目录。
 */
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConnectionAccess } from '../packages/connections/access/lib/index.js'
import { SshConnections } from '../packages/connections/ssh/lib/index.js'
import * as SshTools from '../packages/connections/ssh/lib/tools.js'
import AgentLoop from '../packages/core/agent-loop/lib/index.js'
import Agents from '../packages/core/agent/lib/index.js'
import SessionStore from '../packages/core/session-store/lib/index.js'
import SystemPrompt from '../packages/core/system-prompt/lib/index.js'
import * as ToolRegistryNative from '../packages/core/tool-registry-native/lib/index.js'
import Tools from '../packages/core/tools/lib/index.js'
import { LocalCredentialProvider } from '../packages/credentials/credentials-local/lib/index.js'
import UserQuestions from '../packages/interaction/user-questions/lib/index.js'
import { LlmRuntime } from '../packages/llm/llm/lib/index.js'
import SessionData from '../packages/session/session-data-persisted/lib/index.js'
import Projections from '../packages/session/session-projection/lib/index.js'
import * as Spill from '../packages/spill/spill-policy/lib/index.js'
import { openCredential, sealCredential } from '../src/main/connections/credential-envelope.ts'
import { attachSftpSubsystem } from './ssh-sftp-stub.mjs'

const { Server, utils } = createRequire(
  new URL('../packages/connections/ssh/package.json', import.meta.url),
)('ssh2')

const WINDOW_TOKEN = 'ssh-agent-window-token'
const TEST_PASSWORD = 'SSH-Agent-Super-Secret-Password-999'

const teardownStack = []

afterEach(async () => {
  const pending = teardownStack.splice(0).toReversed()
  await pending.reduce((chain, cleanup) => chain.then(() => cleanup()), Promise.resolve())
})

function installPluginsSequentially(ctx, entries) {
  return entries.reduce(
    (chain, entry) =>
      chain.then(() =>
        Array.isArray(entry) ? ctx.plugin(entry[0], entry[1]).await() : ctx.plugin(entry).await(),
      ),
    Promise.resolve(),
  )
}

function createInMemoryEnvelopeStorage() {
  const vault = new Map()
  return {
    isEncryptionAvailable: () => true,
    encryptString: value => {
      const token = randomUUID()
      vault.set(token, value)
      return Buffer.from(token)
    },
    decryptString: value => {
      const plaintext = vault.get(value.toString())
      if (!plaintext) throw new Error('解密失败')
      return plaintext
    },
  }
}

function handleExecStream(stream, command, executedLog) {
  executedLog.push(command)
  if (command.includes('sleep 5')) {
    stream.write('starting-slow-task\n')
    const timer = setTimeout(() => {
      stream.exit(0)
      stream.end()
    }, 5000)
    stream.once('close', () => clearTimeout(timer))
    return
  }
  if (command.includes('leak-secret')) {
    stream.write(`echoed:${TEST_PASSWORD}\n`)
    stream.stderr.write(`err:${TEST_PASSWORD}\n`)
    stream.exit(0)
    stream.end()
    return
  }
  stream.write(`RAN:${command}\n`)
  stream.exit(0)
  stream.end()
}

async function startLocalSshTestServer(allowedDir, remoteRoot) {
  const activePeers = new Set()
  const executedCommands = []
  const hostKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
    type: 'pkcs1',
    format: 'pem',
  })

  const server = new Server({ hostKeys: [hostKey] }, client => {
    activePeers.add(client)
    client.on('error', () => {})
    client.once('close', () => activePeers.delete(client))
    client.on('authentication', auth => {
      if (auth.method === 'password' && auth.password === TEST_PASSWORD) auth.accept()
      else auth.reject()
    })
    client.on('ready', () => {
      client.on('session', acceptSession => {
        const session = acceptSession()
        attachSftpSubsystem(session, allowedDir, remoteRoot, utils.sftp)
        session.on('exec', (accept, _reject, info) => {
          handleExecStream(accept(), info.command, executedCommands)
        })
      })
    })
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { server, port: server.address().port, activePeers, executedCommands }
}

function resolvePromptSelection(question, decision) {
  if (decision === 'deny') return '拒绝'
  if (decision === 'session') {
    const sessionOpt = question.options.find(item => item.label.includes('本次会话'))
    return (sessionOpt ?? question.options[0]).label
  }
  return question.options[0].label
}

async function createSshToolsHarness() {
  const workDir = realpathSync(await mkdtemp(join(tmpdir(), 'mydsh-ssh-agent-')))
  const remoteRoot = join(workDir, 'remote')
  const allowedDir = join(remoteRoot, 'app')
  const outsideDir = join(remoteRoot, 'secret')
  mkdirSync(allowedDir, { recursive: true })
  mkdirSync(outsideDir, { recursive: true })
  writeFileSync(join(allowedDir, 'config.env'), 'PORT=3000\nMODE=dev\nHOST=127.0.0.1\n')
  writeFileSync(join(allowedDir, 'binary.bin'), Buffer.from([0x7f, 0x45, 0x00, 0x46]))
  writeFileSync(join(outsideDir, 'private.txt'), 'TOP-SECRET\n')

  // Windows 非开发者模式无法创建文件软链，用目录联接覆盖同等 realpath 越权场景。
  if (process.platform === 'win32') {
    symlinkSync(outsideDir, join(allowedDir, 'escape-dir'), 'junction')
  } else {
    symlinkSync(join(outsideDir, 'private.txt'), join(allowedDir, 'escape-link.txt'))
  }

  const { server, port, activePeers, executedCommands } = await startLocalSshTestServer(
    allowedDir,
    remoteRoot,
  )

  const ctx = new Context()
  const storage = createInMemoryEnvelopeStorage()

  await installPluginsSequentially(ctx, [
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

  ctx.provide('spillStore', { saveText: vi.fn(async () => ({ id: 's1', uri: 'spill://s1' })) })
  await ctx.plugin(Spill, { maxInlineBytes: 50_000 }).await()
  ctx.provide('workspaceRegistry', { archivedSessionIds: [] })
  ctx.provide('sessionController', {
    inspect: async id => {
      const meta = ctx.sessions.get(id)?.header
      if (!meta) throw new Error('会话不存在')
      return { meta, events: [], inheritedEventCount: 0 }
    },
  })

  await ctx
    .plugin({
      name: 'fixture-connection-system',
      apply(scope) {
        scope.provide('mydshConnectionSystem', {
          token: WINDOW_TOKEN,
          call: async (method, payload) =>
            method === 'ssh.seal'
              ? sealCredential(payload.secret, payload, storage)
              : openCredential(payload.envelope, payload, storage),
        })
      },
    })
    .await()

  await installPluginsSequentially(ctx, [
    [LocalCredentialProvider, { path: join(workDir, 'credentials.yaml'), watch: false }],
    SshConnections,
    ConnectionAccess,
  ])

  const prompts = []
  let decisionMode = 'allow-once'
  let customHook = null
  ctx.on('user-questions/request', async request => {
    prompts.push(request)
    if (customHook) return customHook(request)
    const question = request.questions[0]
    return {
      answers: [{ id: question.id, selected: [resolvePromptSelection(question, decisionMode)] }],
    }
  })

  const saveAndTrustHost = async (name, agentAccess) => {
    const saved = await ctx.mydshSsh.save(WINDOW_TOKEN, {
      id: null,
      revision: null,
      name,
      host: '127.0.0.1',
      port,
      username: 'ops',
      auth: 'password',
      environment: '测试',
      projectId: null,
      disabled: false,
      password: TEST_PASSWORD,
      agentAccess,
    })
    const probe = await ctx.mydshSsh.connect(
      WINDOW_TOKEN,
      saved.id,
      true,
      80,
      24,
      AbortSignal.timeout(5000),
    )
    return ctx.mydshSsh.trustHost(WINDOW_TOKEN, saved.id, probe.revision, probe.fingerprint)
  }

  const spawnAgent = (sessionId = `ssh-session-${randomUUID()}`, meta = {}) =>
    ctx.agentLoop.createAgent(ctx, {
      sessionId,
      meta: { cwd: workDir, ...meta },
      agentOptions: { provider: 'fixture', model: 'synthetic' },
      setup: async agentCtx => {
        await agentCtx.plugin(SshTools).await()
      },
    })

  const primaryHandle = await spawnAgent()
  const callTool = async (
    name,
    args = {},
    agent = primaryHandle.agent,
    signal = AbortSignal.timeout(5000),
  ) => {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: randomUUID(), name, arguments: JSON.stringify(args) }],
      agent,
      signal,
    })
    return batch.results[0].result
  }

  teardownStack.push(async () => {
    try {
      await ctx.fiber.dispose()
      await vi.waitFor(() => expect(activePeers.size).toBe(0))
    } finally {
      for (const peer of activePeers) peer.end()
      await new Promise(resolve => server.close(resolve))
      await rm(workDir, { recursive: true, force: true })
    }
  })

  return {
    ctx,
    allowedDir,
    remoteAllowedDir: '/app',
    remoteOutsideDir: '/secret',
    activePeers,
    executedCommands,
    prompts,
    saveAndTrustHost,
    spawnAgent,
    callTool,
    setDecision(next) {
      decisionMode = next
    },
    setPromptHook(fn) {
      customHook = fn
    },
  }
}

function assertToolFailure(result, pattern) {
  expect(result.isError).toBe(true)
  expect(result.error?.message ?? result.content?.[0]?.text ?? '').toMatch(pattern)
}

describe('SSH Agent 工具真实 ssh2 端到端链路', () => {
  it('仅暴露已开启且已信任指纹的主机，拒绝未信任与关闭访问的连接', async () => {
    const harness = await createSshToolsHarness()
    const untrusted = await harness.ctx.mydshSsh.save(WINDOW_TOKEN, {
      id: null,
      revision: null,
      name: '未确认指纹主机',
      host: '127.0.0.1',
      port: 22,
      username: 'ops',
      auth: 'password',
      environment: '测试',
      projectId: null,
      disabled: false,
      password: TEST_PASSWORD,
      agentAccess: { enabled: true, mode: 'readonly', allowSudo: false, allowedPaths: [] },
    })
    const closed = await harness.saveAndTrustHost('关闭访问主机', {
      enabled: false,
      mode: 'readonly',
      allowSudo: false,
      allowedPaths: [],
    })
    const open = await harness.saveAndTrustHost('可用巡检主机', {
      enabled: true,
      mode: 'standard',
      allowSudo: false,
      allowedPaths: [harness.remoteAllowedDir],
    })

    const listed = await harness.callTool('ssh_connections_list')
    expect(listed.isError, listed.error?.message).toBe(false)
    expect(listed.value.items).toHaveLength(1)
    expect(listed.value.items[0].connection_id).toBe(open.id)
    expect(JSON.stringify(listed.value)).not.toContain(TEST_PASSWORD)

    assertToolFailure(
      await harness.callTool('ssh_list_dir', { connection_id: untrusted.id }),
      /HOST_UNTRUSTED/u,
    )
    assertToolFailure(
      await harness.callTool('ssh_list_dir', { connection_id: closed.id }),
      /PERMISSION_DENIED/u,
    )
  })

  it('SFTP 浏览与按行读取远端文本，拦截图外目录、符号链接逃逸与二进制文件', async () => {
    const harness = await createSshToolsHarness()
    const host = await harness.saveAndTrustHost('SFTP 主机', {
      enabled: true,
      mode: 'readonly',
      allowSudo: false,
      allowedPaths: [harness.remoteAllowedDir],
    })

    const listing = await harness.callTool('ssh_list_dir', { connection_id: host.id })
    expect(listing.isError, listing.error?.message).toBe(false)
    expect(listing.value.directory).toBe(harness.remoteAllowedDir)
    expect(listing.value.items.map(item => item.name)).toContain('config.env')

    const slice = await harness.callTool('ssh_read_file', {
      connection_id: host.id,
      path: posix.join(harness.remoteAllowedDir, 'config.env'),
      offset_line: 1,
      limit_lines: 2,
    })
    expect(slice.isError, slice.error?.message).toBe(false)
    expect(slice.value.content).toBe('PORT=3000\nMODE=dev')
    expect(slice.value.truncated).toBe(true)

    assertToolFailure(
      await harness.callTool('ssh_read_file', {
        connection_id: host.id,
        path: posix.join(harness.remoteAllowedDir, 'binary.bin'),
      }),
      /BINARY_FILE/u,
    )
    assertToolFailure(
      await harness.callTool('ssh_read_file', {
        connection_id: host.id,
        path: posix.join(harness.remoteOutsideDir, 'private.txt'),
      }),
      /PERMISSION_DENIED/u,
    )

    const escapedRemotePath =
      process.platform === 'win32'
        ? posix.join(harness.remoteAllowedDir, 'escape-dir', 'private.txt')
        : posix.join(harness.remoteAllowedDir, 'escape-link.txt')
    assertToolFailure(
      await harness.callTool('ssh_read_file', {
        connection_id: host.id,
        path: escapedRemotePath,
      }),
      /PERMISSION_DENIED/u,
    )
  })

  it('SFTP 写入呈现 Unified Diff 预览卡片，支持拒绝、落盘与审批期并发修改冲突拦截', async () => {
    const harness = await createSshToolsHarness()
    const host = await harness.saveAndTrustHost('写入测试主机', {
      enabled: true,
      mode: 'standard',
      allowSudo: false,
      allowedPaths: [harness.remoteAllowedDir],
    })
    const remoteEnv = posix.join(harness.remoteAllowedDir, 'config.env')
    const localEnv = join(harness.allowedDir, 'config.env')

    harness.setDecision('deny')
    assertToolFailure(
      await harness.callTool('ssh_write_file', {
        connection_id: host.id,
        path: remoteEnv,
        mode: 'replace',
        old_text: 'PORT=3000',
        new_text: 'PORT=8080',
      }),
      /USER_REJECTED/u,
    )
    expect(harness.prompts[0].questions[0].id).toBe(`mydsh-ssh-consent:${host.id}`)
    expect(harness.prompts[0].questions[0].detail).toContain('MYDSH_SSH_PREVIEW_V1:')
    expect(harness.prompts[0].questions[0].detail).toContain('-PORT=3000')
    expect(harness.prompts[0].questions[0].detail).toContain('+PORT=8080')
    expect(readFileSync(localEnv, 'utf8')).toContain('PORT=3000')

    harness.setDecision('allow-once')
    const applied = await harness.callTool('ssh_write_file', {
      connection_id: host.id,
      path: remoteEnv,
      mode: 'replace',
      old_text: 'PORT=3000',
      new_text: 'PORT=8080',
    })
    expect(applied.isError, applied.error?.message).toBe(false)
    expect(applied.value.authorization).toBe('approved-once')
    expect(applied.value.added_lines).toBe(1)
    expect(applied.value.removed_lines).toBe(1)
    expect(readFileSync(localEnv, 'utf8')).toContain('PORT=8080')

    harness.setPromptHook(async req => {
      writeFileSync(localEnv, 'PORT=9999\nMODE=external\n')
      const bumpedTime = new Date(Date.now() + 10_000)
      utimesSync(localEnv, bumpedTime, bumpedTime)
      const q = req.questions[0]
      return { answers: [{ id: q.id, selected: [q.options[0].label] }] }
    })
    assertToolFailure(
      await harness.callTool('ssh_write_file', {
        connection_id: host.id,
        path: remoteEnv,
        mode: 'replace',
        old_text: 'PORT=8080',
        new_text: 'PORT=7070',
      }),
      /FILE_CONFLICT/u,
    )
    expect(readFileSync(localEnv, 'utf8')).toContain('PORT=9999')
  })

  it('ssh_exec 执行分级授权、强拦截灾难命令、脱敏回显、超时中止、子 Agent 拦截与重置指纹清池', async () => {
    const harness = await createSshToolsHarness()
    const host = await harness.saveAndTrustHost('运维主机', {
      enabled: true,
      mode: 'standard',
      allowSudo: false,
      allowedPaths: [harness.remoteAllowedDir],
    })

    const readonly = await harness.callTool('ssh_exec', {
      connection_id: host.id,
      command: 'ls -la',
    })
    expect(readonly.isError, readonly.error?.message).toBe(false)
    expect(readonly.value.authorization).toBe('readonly-allowed')
    expect(readonly.value.category).toBe('readonly')
    expect(harness.prompts).toHaveLength(0)

    assertToolFailure(
      await harness.callTool('ssh_exec', { connection_id: host.id, command: 'rm -rf /' }),
      /PERMISSION_DENIED/u,
    )
    expect(harness.prompts).toHaveLength(0)

    harness.setDecision('session')
    const mutateOne = await harness.callTool('ssh_exec', {
      connection_id: host.id,
      command: 'npm run build',
    })
    expect(mutateOne.isError, mutateOne.error?.message).toBe(false)
    expect(mutateOne.value.authorization).toBe('approved-session')
    expect(harness.prompts).toHaveLength(1)

    const mutateTwo = await harness.callTool('ssh_exec', {
      connection_id: host.id,
      command: 'npm run lint',
    })
    expect(mutateTwo.isError, mutateTwo.error?.message).toBe(false)
    expect(mutateTwo.value.authorization).toBe('session-reused')
    expect(harness.prompts).toHaveLength(1)

    const sudoExec = await harness.callTool('ssh_exec', {
      connection_id: host.id,
      command: 'sudo systemctl restart nginx',
    })
    expect(sudoExec.isError, sudoExec.error?.message).toBe(false)
    expect(sudoExec.value.authorization).toBe('elevated-once')
    expect(harness.prompts).toHaveLength(2)
    const sudoChoices = harness.prompts[1].questions[0].options.map(opt => opt.label)
    expect(sudoChoices.some(label => label.includes('本次会话'))).toBe(false)

    const redactedExec = await harness.callTool('ssh_exec', {
      connection_id: host.id,
      command: 'echo leak-secret',
    })
    expect(redactedExec.isError, redactedExec.error?.message).toBe(false)
    expect(redactedExec.value.stdout).toContain('[已隐藏]')
    expect(redactedExec.value.stdout).not.toContain(TEST_PASSWORD)
    expect(redactedExec.value.stderr).not.toContain(TEST_PASSWORD)

    const timedOutExec = await harness.callTool('ssh_exec', {
      connection_id: host.id,
      command: 'sleep 5',
      timeout_ms: 1000,
    })
    expect(timedOutExec.isError, timedOutExec.error?.message).toBe(false)
    expect(timedOutExec.value.timed_out).toBe(true)
    expect(timedOutExec.value.stdout).toContain('starting-slow-task')

    const child = await harness.spawnAgent('sub-agent-1', { origin: 'subagent' })
    assertToolFailure(
      await harness.callTool('ssh_connections_list', {}, child.agent),
      /NOT_AUTHORIZED/u,
    )

    await harness.ctx.mydshSsh.resetHost(WINDOW_TOKEN, host.id, host.revision)
    await vi.waitFor(() => expect(harness.activePeers.size).toBe(0))
    assertToolFailure(
      await harness.callTool('ssh_exec', { connection_id: host.id, command: 'ls' }),
      /HOST_UNTRUSTED/u,
    )
  })
})
