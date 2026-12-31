/**
 * SSH 工作区真实 Electron 验收入口：在本机回环地址启动临时 ssh2 服务端并拉起隔离应用，
 * 验证 PTY 回显、窗口尺寸同步、本地受保护密钥及退出后服务端连接完全释放。
 */
import electron from 'electron'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve as resolvePath } from 'node:path'
import { runRuntimeVerification } from './runtime-verification.mjs'
import { removeTestKeychainItem, testKeychainItemExists } from './verify-connection-credentials.mjs'

const REPO_ROOT = resolvePath(import.meta.dirname, '..')

function createLoopbackSshFixture(password) {
  const { Server } = createRequire(join(REPO_ROOT, 'packages/connections/ssh/package.json'))('ssh2')
  const hostKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
    type: 'pkcs1',
    format: 'pem',
  })
  const peers = new Set()
  const server = new Server({ hostKeys: [hostKey] }, peer => {
    peers.add(peer)
    peer.on('error', () => {})
    peer.once('close', () => peers.delete(peer))
    peer.on('authentication', auth => {
      if (auth.method === 'password' && auth.password === password) auth.accept()
      else auth.reject()
    })
    peer.on('ready', () => {
      peer.on('session', acceptSession => {
        const session = acceptSession()
        let activeChannel
        session.on('pty', accept => accept())
        session.on('window-change', (accept, _reject, size) => {
          accept?.()
          activeChannel?.write(`\r\n窗口 ${size.cols} 列 ${size.rows} 行\r\n`)
        })
        session.on('shell', accept => {
          activeChannel = accept()
          activeChannel.write('MyDSH SSH 隔离验收\r\n连接目标：临时服务，仅接收测试输入\r\n$ ')
          activeChannel.on('data', chunk => activeChannel.write(chunk))
        })
      })
    })
  })
  return { server, peers }
}

function restoreEnvVariable(key, previousValue) {
  if (previousValue === undefined) delete process.env[key]
  else process.env[key] = previousValue
}

async function runSshWorkspaceVerification() {
  const fixtureDir = await mkdtemp(join(tmpdir(), 'mydsh-ssh-fixture-'))
  const password = randomBytes(24).toString('hex')
  const { server, peers } = createLoopbackSshFixture(password)
  const fixtureFile = join(fixtureDir, 'fixture.json')
  const previousFixture = process.env.MYDSH_SSH_FIXTURE
  const previousAppName = process.env.MYDSH_SSH_VERIFY_APP_NAME
  const owner = {
    name: `mydsh-credentials-verify-${randomBytes(16).toString('hex')}`,
    absentBefore: false,
  }
  const shouldCheckKeychain = process.platform === 'darwin'
  const controller = new AbortController()
  const onSignal = () => controller.abort()
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
  try {
    if (shouldCheckKeychain && testKeychainItemExists(owner.name)) {
      throw new Error('测试应用身份已有钥匙串条目，拒绝复用')
    }
    owner.absentBefore = true
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    await writeFile(fixtureFile, JSON.stringify({ port: server.address().port, password }), {
      mode: 0o600,
    })
    process.env.MYDSH_SSH_FIXTURE = fixtureFile
    process.env.MYDSH_SSH_VERIFY_APP_NAME = owner.name
    console.log(
      `真实 Electron／utilityProcess／SSH／本地受保护密钥验收；仅使用随机测试身份 ${owner.name}。`,
    )
    const result = await runRuntimeVerification({
      command: electron,
      args: ['.', '--verify', '--verify-ssh'],
      cwd: REPO_ROOT,
      label: 'SSH 工作区',
      requireRuntime: true,
      useSystemKeychain: shouldCheckKeychain,
      signal: controller.signal,
    })
    if (!result.stdout.includes('mydsh-ssh-verify: complete')) {
      throw new Error('SSH 工作区未返回完整验收结果')
    }
    if (shouldCheckKeychain && testKeychainItemExists(owner.name)) {
      throw new Error('SSH 业务不应继续依赖系统钥匙串存储新凭据')
    }
    if (peers.size > 0) {
      await new Promise(resolve => setTimeout(resolve, 300))
    }
    if (peers.size > 0) {
      throw new Error('应用退出后 SSH 服务端仍有连接')
    }
    console.log('SSH 工作区验收通过，应用退出后连接已全部释放。')
  } finally {
    process.removeListener('SIGINT', onSignal)
    process.removeListener('SIGTERM', onSignal)
    restoreEnvVariable('MYDSH_SSH_FIXTURE', previousFixture)
    restoreEnvVariable('MYDSH_SSH_VERIFY_APP_NAME', previousAppName)
    for (const peer of peers) peer.end()
    await new Promise(resolve => server.close(resolve))
    try {
      if (shouldCheckKeychain && owner.absentBefore) removeTestKeychainItem(owner)
    } finally {
      await rm(fixtureDir, { recursive: true, force: true })
    }
  }
  console.log('已清理本次 SSH 测试钥匙串条目、临时凭据与夹具。')
}

await runSshWorkspaceVerification()
