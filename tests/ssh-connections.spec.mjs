/**
 * SSH 连接管理与交互式终端单元测试（运行在 Vitest Node 进程）：
 * 通过本地回环 ssh2 测试服务端验证私钥导入加密、主机指纹确认与轮换拒绝、
 * 交互终端输入回显与尺寸同步、资源删除清理，以及非桌面令牌与握手取消防护。
 * 每个用例在 finally 块内释放 ssh2 服务端、挂起套接字、Cordis 容器与临时目录。
 */
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { SshConnections } from '../packages/connections/ssh/lib/index.js'
import { LocalCredentialProvider } from '../packages/credentials/credentials-local/lib/index.js'
import { openCredential, sealCredential } from '../src/main/connections/credential-envelope.ts'

const { Server, utils } = createRequire(
  new URL('../packages/connections/ssh/package.json', import.meta.url),
)('ssh2')

const WINDOW_TOKEN = '隔离窗口凭证'
const TEST_PASSWORD = '仅用于SSH验收的密码'

function createEnvelopeStorage() {
  const keyRing = new Map()
  return {
    isEncryptionAvailable: () => true,
    encryptString: value => {
      const id = randomUUID()
      keyRing.set(id, value)
      return Buffer.from(id)
    },
    decryptString: value => {
      const secret = keyRing.get(value.toString())
      if (!secret) throw new Error('测试密钥不可用')
      return secret
    },
  }
}

function handleConnectionSystemCall({ method, payload, getClientKey, storage }) {
  if (method === 'ssh.import-key') {
    return sealCredential(
      getClientKey(),
      { connectionId: payload.connectionId, purpose: 'ssh-private-key' },
      storage,
    )
  }
  if (method === 'ssh.seal') {
    return sealCredential(payload.secret, payload, storage)
  }
  return openCredential(payload.envelope, payload, storage)
}

async function createSshConnectionsHarness() {
  const workDir = await mkdtemp(join(tmpdir(), 'mydsh-ssh-test-'))
  const ctx = new Context()
  const peers = new Set()
  const storage = createEnvelopeStorage()

  let sshServer
  let boundPort = 0
  let activePrivateKey = ''

  const startServer = async () => {
    const generatedKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
      type: 'pkcs1',
      format: 'pem',
    })
    activePrivateKey = generatedKey
    const parsedPublicKey = utils.parseKey(generatedKey)

    sshServer = new Server({ hostKeys: [generatedKey] }, peer => {
      peers.add(peer)
      peer.on('error', () => {})
      peer.once('close', () => peers.delete(peer))
      peer.on('authentication', auth => {
        const passwordValid = auth.method === 'password' && auth.password === TEST_PASSWORD
        const pubkeyValid =
          auth.method === 'publickey' &&
          auth.key.data.equals(parsedPublicKey.getPublicSSH()) &&
          (!auth.signature ||
            parsedPublicKey.verify(auth.blob, auth.signature, auth.hashAlgo) === true)
        if (passwordValid || pubkeyValid) auth.accept()
        else auth.reject()
      })
      peer.on('ready', () => {
        peer.on('session', acceptSession => {
          const session = acceptSession()
          let shellStream
          session.on('pty', accept => accept())
          session.on('window-change', (accept, _reject, size) => {
            accept?.()
            shellStream?.write(`尺寸 ${size.cols}×${size.rows}\r\n`)
          })
          session.on('shell', accept => {
            shellStream = accept()
            shellStream.write('隔离 SSH 已连接\r\n')
            shellStream.on('data', chunk => shellStream.write(chunk))
          })
        })
      })
    })

    sshServer.listen(boundPort, '127.0.0.1')
    await once(sshServer, 'listening')
    boundPort = sshServer.address().port
  }

  await startServer()

  ctx.provide('mydshConnectionSystem', {
    token: WINDOW_TOKEN,
    call: async (method, payload) =>
      handleConnectionSystemCall({
        method,
        payload,
        getClientKey: () => activePrivateKey,
        storage,
      }),
  })
  await ctx
    .plugin(LocalCredentialProvider, { path: join(workDir, 'credentials.yaml'), watch: false })
    .await()
  await ctx.plugin(SshConnections).await()

  const baseRequest = {
    id: null,
    revision: null,
    name: '测试服务器',
    host: '127.0.0.1',
    port: boundPort,
    username: 'tester',
    auth: 'password',
    environment: '测试',
    projectId: null,
    disabled: false,
    password: TEST_PASSWORD,
  }

  return {
    ctx,
    workDir,
    peers,
    baseRequest,
    service: ctx.mydshSsh,
    storage,
    rotateHostKey: async () => {
      await new Promise(resolve => sshServer.close(resolve))
      await startServer()
    },
    dispose: async () => {
      try {
        await ctx.fiber.dispose()
        await vi.waitFor(() => expect(peers.size).toBe(0))
      } finally {
        for (const peer of peers) peer.end()
        await new Promise(resolve => sshServer.close(resolve))
        await rm(workDir, { recursive: true, force: true })
      }
    },
  }
}

describe('SSH 连接生命周期与安全边界', () => {
  it('完成私钥加密导入、指纹信任、交互终端读写与尺寸变更，删除后回收凭据与会话', async () => {
    const harness = await createSshConnectionsHarness()
    const signalController = new AbortController()

    try {
      let profile = await harness.service.save(WINDOW_TOKEN, {
        ...harness.baseRequest,
        auth: 'key',
        password: undefined,
      })
      profile = await harness.service.importKey(
        WINDOW_TOKEN,
        profile.id,
        profile.revision,
        signalController.signal,
      )

      const persistedYaml = await readFile(join(harness.workDir, 'credentials.yaml'), 'utf8')
      expect(persistedYaml).not.toContain(TEST_PASSWORD)
      expect(persistedYaml).not.toContain('BEGIN RSA PRIVATE KEY')

      const probe = await harness.service.connect(
        WINDOW_TOKEN,
        profile.id,
        false,
        80,
        24,
        signalController.signal,
      )
      expect(probe.kind).toBe('confirm-host')
      expect((await harness.service.status(WINDOW_TOKEN)).terminals).toHaveLength(0)

      const trusted = await harness.service.trustHost(
        WINDOW_TOKEN,
        profile.id,
        probe.revision,
        probe.fingerprint,
      )
      const opened = await harness.service.connect(
        WINDOW_TOKEN,
        profile.id,
        false,
        80,
        24,
        signalController.signal,
      )
      expect(opened.kind).toBe('terminal')

      const receivedEvents = []
      const streamController = new AbortController()
      const streamTask = (async () => {
        for await (const event of harness.service.events(
          WINDOW_TOKEN,
          opened.terminal.id,
          streamController.signal,
        )) {
          receivedEvents.push(event)
        }
      })()

      await harness.service.input(WINDOW_TOKEN, opened.terminal.id, '中文终端输入\r\n')
      harness.service.resize(WINDOW_TOKEN, opened.terminal.id, 120, 40)

      await vi.waitFor(() => {
        const transcript = receivedEvents.map(entry => entry.data ?? '').join('')
        expect(transcript).toContain('中文终端输入')
        expect(transcript).toContain('尺寸 120×40')
      })

      await harness.service.remove(WINDOW_TOKEN, profile.id, trusted.revision)
      await streamTask

      expect(await harness.service.status(WINDOW_TOKEN)).toMatchObject({
        connections: [],
        terminals: [],
      })
      const remainingRecords = (await harness.ctx.credentials.listRecords()).filter(record =>
        record.key.startsWith('mydsh-ssh/'),
      )
      expect(remainingRecords).toHaveLength(0)
    } finally {
      await harness.dispose()
    }
  })

  it('拦截非桌面调用、加密失败保底、认证错误、主机指纹变更及握手取消', async () => {
    const harness = await createSshConnectionsHarness()
    const signalController = new AbortController()
    let stalledServer
    let acceptedSocket

    try {
      await expect(harness.service.save('其他调用者', harness.baseRequest)).rejects.toThrow(
        '桌面窗口',
      )

      const saved = await harness.service.save(WINDOW_TOKEN, {
        ...harness.baseRequest,
        password: '错误密码',
      })
      const credentialsFile = join(harness.workDir, 'credentials.yaml')
      const beforeFailure = await readFile(credentialsFile, 'utf8')

      harness.storage.isEncryptionAvailable = () => false
      await expect(
        harness.service.save(WINDOW_TOKEN, {
          ...harness.baseRequest,
          id: saved.id,
          revision: saved.revision,
        }),
      ).rejects.toThrow('加密失败')
      expect(await readFile(credentialsFile, 'utf8')).toBe(beforeFailure)
      harness.storage.isEncryptionAvailable = () => true

      const probe = await harness.service.connect(
        WINDOW_TOKEN,
        saved.id,
        true,
        80,
        24,
        signalController.signal,
      )
      const trusted = await harness.service.trustHost(
        WINDOW_TOKEN,
        saved.id,
        probe.revision,
        probe.fingerprint,
      )

      await expect(
        harness.service.connect(WINDOW_TOKEN, saved.id, true, 80, 24, signalController.signal),
      ).rejects.toThrow('authentication')
      await vi.waitFor(() => expect(harness.peers.size).toBe(0))

      await harness.rotateHostKey()
      await expect(
        harness.service.connect(WINDOW_TOKEN, saved.id, true, 80, 24, signalController.signal),
      ).rejects.toThrow('指纹不匹配')

      stalledServer = createServer(clientSocket => {
        acceptedSocket = clientSocket
        clientSocket.on('error', () => {})
      })
      stalledServer.listen(0, '127.0.0.1')
      await once(stalledServer, 'listening')

      const redirected = await harness.service.save(WINDOW_TOKEN, {
        ...harness.baseRequest,
        id: saved.id,
        revision: trusted.revision,
        port: stalledServer.address().port,
      })

      const cancelController = new AbortController()
      const connectRejection = expect(
        harness.service.connect(
          WINDOW_TOKEN,
          redirected.id,
          false,
          80,
          24,
          cancelController.signal,
        ),
      ).rejects.toThrow('取消')

      await vi.waitFor(() => expect(acceptedSocket).toBeTruthy())
      cancelController.abort(new Error('用户取消连接'))
      await connectRejection

      acceptedSocket.resume()
      await vi.waitFor(() => expect(acceptedSocket.destroyed).toBe(true))
      expect((await harness.service.status(WINDOW_TOKEN)).terminals).toHaveLength(0)
    } finally {
      acceptedSocket?.destroy()
      if (stalledServer) await new Promise(resolve => stalledServer.close(resolve))
      await harness.dispose()
    }
  })
})
