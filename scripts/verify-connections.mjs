/**
 * 服务器与数据库连接综合验收入口：基于本机固定 MySQL 镜像、回环端口与临时证书，
 * 支持 Electron utilityProcess 驱动验收、Node 协议回归与正式 MySQL/SSH 工作区验收，
 * 并在结束时按所有权标签删除容器、SSH 隧道与临时目录。
 */
import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { verifyDatabaseAgent } from './connections-verification/agent.mjs'
import { runRuntimeVerification } from './runtime-verification.mjs'
import { removeTestKeychainItem, testKeychainItemExists } from './verify-connection-credentials.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const MYSQL_PINNED_IMAGE =
  'mysql@sha256:d36d39a64cd12a5c1cc9e6aa2bfb5f8d4c81a2f6586e0a04a9ae13939db02209'
const RESULT_PREFIX = 'MYDSH_CONNECTIONS_RESULT '
const CONTAINER_OWNER_LABEL = 'mydsh.connections-verification'
const HELP_TEXT = [
  '用法：node scripts/verify-connections.mjs [--node|--workspace]',
  '默认验证真实 Electron utilityProcess；--node 仅用于协议回归；--workspace 验证正式 MySQL 界面和 SSH 通道。',
  '需要本机已有固定 MySQL 镜像、Docker、OpenSSL 与 pnpm 缓存；不会下载镜像或使用真实账号。',
].join('\n')

function runHostCommand(program, args, options = {}) {
  return execFileSync(program, args, {
    encoding: 'utf8',
    timeout: 30_000,
    killSignal: 'SIGKILL',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  }).trim()
}

/**
 * 删除属于本次验收的随机名称 Docker 容器，并在删除后复核无残留。
 * 若容器名称或所有权标签不匹配则拒绝删除；Docker 不可用时抛出异常而非伪报清理成功。
 * @param {string} name 本次验收生成的容器名称。
 * @param {string} owner 写入容器标签的随机所有权标识。
 * @param {(program: string, args: string[]) => string} [run] 可替换命令执行器，供单测注入。
 */
export function removeFixtureContainer(name, owner, run = runHostCommand) {
  const containerId = run('docker', ['ps', '-aq', '--filter', `name=^/${name}$`])
  if (!containerId) return
  const [record] = JSON.parse(run('docker', ['inspect', containerId]))
  const matchesOwner =
    record?.Name === `/${name}` && record.Config?.Labels?.[CONTAINER_OWNER_LABEL] === owner
  if (!matchesOwner) {
    throw new Error('容器所有权不匹配，拒绝删除。')
  }
  run('docker', ['rm', '-f', record.Id])
  const remaining = run('docker', ['ps', '-aq', '--filter', `name=^/${name}$`])
  if (remaining) {
    throw new Error('本次数据库容器仍未删除。')
  }
}

function assertConnectionFixtureEnvironment(mode) {
  if (!['electron', 'node', 'workspace'].includes(mode)) {
    throw new Error('验收模式无效。')
  }
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    throw new Error('本次夹具仅支持 macOS Apple Silicon。')
  }
  if (mode !== 'node') {
    try {
      runHostCommand('/usr/bin/sandbox-exec', [
        '-p',
        '(version 1) (allow default)',
        '/usr/bin/true',
      ])
    } catch {
      throw new Error(
        '当前进程不能应用 macOS 沙箱，请在系统终端运行本命令；不能用关闭 sandbox 替代验收。',
      )
    }
  }
  runHostCommand('docker', ['image', 'inspect', MYSQL_PINNED_IMAGE])
}

function prepareDriverDependencies(home, mode) {
  const manifest = {
    name: 'mydsh-connections-verification',
    private: true,
    packageManager: 'pnpm@11.7.0',
    dependencies: { ssh2: '1.17.0', mysql2: '3.24.6' },
  }
  writeFileSync(join(home, 'package.json'), `${JSON.stringify(manifest)}\n`, { mode: 0o600 })
  const logMessage =
    mode === 'workspace'
      ? '使用正式应用随包交付的数据库驱动。'
      : '从本机缓存离线准备候选驱动，不执行依赖安装脚本。'
  console.log(logMessage)
  if (mode !== 'workspace') {
    runHostCommand('pnpm', ['install', '--offline', '--ignore-scripts', '--ignore-workspace'], {
      cwd: home,
      timeout: 60_000,
    })
  }
}

function generateMysqlTlsCertificates(fixtureDir) {
  runHostCommand(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      'ca-key.pem',
      '-out',
      'ca.pem',
      '-days',
      '1',
      '-subj',
      '/CN=MyDSH verification CA',
    ],
    { cwd: fixtureDir },
  )
  runHostCommand(
    'openssl',
    [
      'req',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      'server-key.pem',
      '-out',
      'server.csr',
      '-subj',
      '/CN=localhost',
    ],
    { cwd: fixtureDir },
  )
  writeFileSync(
    join(fixtureDir, 'server.ext'),
    'subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n',
  )
  runHostCommand(
    'openssl',
    [
      'x509',
      '-req',
      '-in',
      'server.csr',
      '-CA',
      'ca.pem',
      '-CAkey',
      'ca-key.pem',
      '-CAcreateserial',
      '-out',
      'server.pem',
      '-days',
      '1',
      '-extfile',
      'server.ext',
    ],
    { cwd: fixtureDir },
  )
  // 容器内 mysql 进程以非 root 用户读取私钥；外层临时目录依然保持仅当前用户可进入。
  chmodSync(join(fixtureDir, 'server-key.pem'), 0o444)
}

function writeMysqlInitSql(fixtureDir, password) {
  const pageValues = Array.from(
    { length: 650 },
    (_, index) => `(${index + 1},'分页数据${index + 1}')`,
  ).join(',')
  const initSql = [
    'SET NAMES utf8mb4;',
    'CREATE DATABASE mydsh_probe;',
    'CREATE TABLE mydsh_probe.samples (id BIGINT UNSIGNED, amount DECIMAL(30,10), note VARCHAR(32), payload VARBINARY(4));',
    "INSERT INTO mydsh_probe.samples VALUES (18446744073709551615,12345678901234567890.1234567890,'测试数据',X'00FF');",
    'CREATE TABLE mydsh_probe.pages (id INT PRIMARY KEY, note VARCHAR(32));',
    `INSERT INTO mydsh_probe.pages VALUES ${pageValues};`,
    'CREATE VIEW mydsh_probe.slow_view AS SELECT id FROM mydsh_probe.samples WHERE SLEEP(30) = 0;',
    `CREATE USER 'mydsh_reader'@'%' IDENTIFIED BY '${password}' REQUIRE SSL;`,
    "GRANT SELECT ON mydsh_probe.* TO 'mydsh_reader'@'%';",
    `CREATE USER 'mydsh_local'@'%' IDENTIFIED BY '${password}';`,
    "GRANT SELECT ON mydsh_probe.* TO 'mydsh_local'@'%';",
    `CREATE USER 'mydsh_writer'@'%' IDENTIFIED BY '${password}' REQUIRE SSL;`,
    "GRANT SELECT, UPDATE ON mydsh_probe.* TO 'mydsh_writer'@'%';",
  ].join('\n')
  writeFileSync(join(fixtureDir, 'init.sql'), `${initSql}\n`, { mode: 0o444 })
}

function generateFixtureCertificatesAndSql(fixtureDir, password) {
  mkdirSync(fixtureDir, { mode: 0o755 })
  writeFileSync(join(fixtureDir, 'root-password'), password, { mode: 0o444 })
  generateMysqlTlsCertificates(fixtureDir)
  writeMysqlInitSql(fixtureDir, password)
}

function launchLoopbackMysqlContainer({ name, owner, fixtureDir, home, password }) {
  runHostCommand('docker', [
    'create',
    '--name',
    name,
    '--label',
    `${CONTAINER_OWNER_LABEL}=${owner}`,
    '--pull=never',
    '--memory',
    '1g',
    '--cpus',
    '1',
    '--tmpfs',
    '/var/lib/mysql:rw,size=512m',
    '-p',
    '127.0.0.1::3306',
    '-e',
    'MYSQL_ROOT_PASSWORD_FILE=/probe/root-password',
    '-v',
    `${fixtureDir}:/probe:ro`,
    '-v',
    `${fixtureDir}/init.sql:/docker-entrypoint-initdb.d/init.sql:ro`,
    MYSQL_PINNED_IMAGE,
    '--mysqlx=0',
    '--skip-log-bin',
    '--innodb-buffer-pool-size=64M',
    '--innodb-redo-log-capacity=64M',
    '--max-connections=20',
    '--ssl-ca=/probe/ca.pem',
    '--ssl-cert=/probe/server.pem',
    '--ssl-key=/probe/server-key.pem',
  ])
  runHostCommand('docker', ['start', name])
  const portBindings = JSON.parse(
    runHostCommand('docker', ['inspect', '--format', '{{json .NetworkSettings.Ports}}', name]),
  )['3306/tcp']
  if (portBindings?.length !== 1 || portBindings[0].HostIp !== '127.0.0.1') {
    throw new Error('测试数据库没有仅绑定本机回环地址。')
  }
  const connectionPayload = {
    port: Number(portBindings[0].HostPort),
    password,
    ca: readFileSync(join(fixtureDir, 'ca.pem'), 'utf8'),
  }
  writeFileSync(join(home, 'connection.json'), `${JSON.stringify(connectionPayload)}\n`, {
    mode: 0o600,
  })
}

async function runDriverSuite({ mode, home, electron, signal }) {
  for (const file of ['electron.cjs', 'worker.mjs', 'tls-errors.mjs']) {
    copyFileSync(join(REPO_ROOT, 'scripts/connections-verification', file), join(home, file))
  }
  const isElectron = mode === 'electron'
  const result = await runRuntimeVerification({
    command: isElectron ? electron : process.execPath,
    args: [join(home, isElectron ? 'electron.cjs' : 'worker.mjs')],
    cwd: home,
    label: '服务器与数据库驱动',
    timeoutMs: 120_000,
    signal,
  })
  const reports = result.stdout.split('\n').filter(line => line.startsWith(RESULT_PREFIX))
  if (reports.length !== 1) throw new Error('驱动验收未返回唯一结果。')
  const report = JSON.parse(reports[0].slice(RESULT_PREFIX.length))
  const expectedRuntime = isElectron ? 'utilityProcess' : 'node'
  if (report.success !== true || report.runtime !== expectedRuntime || report.checks !== 12) {
    throw new Error('驱动验收结果或进程类型不符合要求。')
  }
  console.log(
    `通过：${report.runtime} 完成 ${report.checks} 项检查；Node ${report.node}，MySQL ${report.mysql}。`,
  )
}

function createLoopbackTunnelServer(ServerCtor, hostKey, config) {
  const peers = new Set()
  const sockets = new Set()
  const server = new ServerCtor({ hostKeys: [hostKey] }, peer => {
    peers.add(peer)
    peer.on('error', () => {})
    peer.once('close', () => peers.delete(peer))
    peer.on('authentication', auth => {
      if (auth.method === 'password' && auth.password === config.password) auth.accept()
      else auth.reject()
    })
    peer.on('ready', () => {
      peer.on('tcpip', (accept, reject, target) => {
        if (target.destIP !== '127.0.0.1' || target.destPort !== config.port) {
          reject()
          return
        }
        const socket = net.connect({ host: '127.0.0.1', port: config.port })
        sockets.add(socket)
        socket.on('error', () => {})
        socket.once('close', () => sockets.delete(socket))
        socket.once('connect', () => {
          const channel = accept()
          channel.on('error', () => {})
          channel.pipe(socket).pipe(channel)
          channel.once('close', () => socket.destroy())
          socket.once('close', () => channel.destroy())
        })
      })
    })
  })
  return { server, peers, sockets }
}

async function waitForDatabaseReady(mysql, config, signal) {
  const deadline = Date.now() + 45_000
  /* oxlint-disable no-await-in-loop -- 数据库初始化需要按固定间隔串行重连直至就绪。 */
  while (Date.now() < deadline) {
    signal.throwIfAborted()
    const connection = mysql.createConnection({
      host: 'localhost',
      port: config.port,
      stream: () => net.connect({ host: '127.0.0.1', port: config.port }),
      user: 'mydsh_reader',
      password: config.password,
      database: 'mydsh_probe',
      connectTimeout: 1500,
      ssl: { ca: config.ca, rejectUnauthorized: true, verifyIdentity: true },
    })
    try {
      await new Promise((done, reject) =>
        connection.connect(error => (error ? reject(error) : done())),
      )
      return
    } catch {
      await delay(300, undefined, { signal })
    } finally {
      connection.destroy()
    }
  }
  /* oxlint-enable no-await-in-loop */
  throw new Error('临时数据库未就绪')
}

async function verifyDatabaseApplication(home, signal) {
  const configPath = join(home, 'connection.json')
  const config = JSON.parse(readFileSync(configPath, 'utf8'))
  const mysql = createRequire(join(REPO_ROOT, 'packages/connections/database/package.json'))(
    'mysql2',
  )
  const { Server, utils } = createRequire(join(REPO_ROOT, 'packages/connections/ssh/package.json'))(
    'ssh2',
  )
  const hostKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
    type: 'pkcs1',
    format: 'pem',
  })
  const { server, peers, sockets } = createLoopbackTunnelServer(Server, hostKey, config)
  const owner = {
    name: `mydsh-credentials-verify-${randomBytes(16).toString('hex')}`,
    absentBefore: false,
  }
  const previousFixture = process.env.MYDSH_DATABASE_FIXTURE
  const previousName = process.env.MYDSH_SSH_VERIFY_APP_NAME
  try {
    await waitForDatabaseReady(mysql, config, signal)
    await verifyDatabaseAgent(config, signal)
    if (testKeychainItemExists(owner.name)) {
      throw new Error('数据库测试应用身份已存在，拒绝复用')
    }
    owner.absentBefore = true
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const sshFingerprint = `SHA256:${createHash('sha256')
      .update(utils.parseKey(hostKey).getPublicSSH())
      .digest('base64')
      .replace(/=+$/u, '')}`
    writeFileSync(
      configPath,
      `${JSON.stringify({ ...config, sshPort: server.address().port, sshFingerprint })}\n`,
      { mode: 0o600 },
    )
    process.env.MYDSH_DATABASE_FIXTURE = configPath
    process.env.MYDSH_SSH_VERIFY_APP_NAME = owner.name
    const result = await runRuntimeVerification({
      command: createRequire(import.meta.url)('electron'),
      args: ['.', '--verify', '--verify-database'],
      cwd: REPO_ROOT,
      label: 'MySQL 工作区',
      requireRuntime: true,
      useSystemKeychain: true,
      signal,
      timeoutMs: 180_000,
    })
    if (!result.stdout.includes('mydsh-database-verify: complete')) {
      throw new Error('数据库工作区未完成验收')
    }
    if (testKeychainItemExists(owner.name)) {
      throw new Error('数据库业务不应继续依赖系统钥匙串存储新凭据')
    }
    await delay(300)
    if (peers.size || sockets.size) {
      throw new Error('数据库应用退出后仍有 SSH 通道未释放')
    }
    console.log('MySQL 工作区、真实 TLS、SSH 通道及退出清理验收通过。')
  } finally {
    if (previousFixture === undefined) delete process.env.MYDSH_DATABASE_FIXTURE
    else process.env.MYDSH_DATABASE_FIXTURE = previousFixture
    if (previousName === undefined) delete process.env.MYDSH_SSH_VERIFY_APP_NAME
    else process.env.MYDSH_SSH_VERIFY_APP_NAME = previousName
    for (const socket of sockets) socket.destroy()
    for (const peer of peers) peer.end()
    await new Promise(done => server.close(done))
    if (owner.absentBefore) removeTestKeychainItem(owner)
  }
}

/**
 * 运行服务器与数据库连接验收流程。
 * 支持 `'electron'`（真实 Electron utilityProcess）、`'node'`（协议回归）与 `'workspace'`（完整界面与 SSH 隧道）。
 * 无论成功、失败或收到终止信号，均会按所有权标签清理临时容器与目录。
 * @param {'electron' | 'node' | 'workspace'} mode 验收模式。
 */
export async function verifyConnections(mode) {
  assertConnectionFixtureEnvironment(mode)
  const electron = createRequire(import.meta.url)('electron')
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'mydsh-connections-verify-')))
  const fixtureDir = join(home, 'fixture')
  const owner = randomBytes(16).toString('hex')
  const containerName = `mydsh-connections-verify-${owner}`
  const password = randomBytes(24).toString('hex')
  const controller = new AbortController()
  let containerAttempted = false
  let cleaned = false
  const onSignal = () => controller.abort()
  const assertNotCancelled = () => {
    if (controller.signal.aborted) throw new Error('连接验收已取消。')
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
  try {
    console.log(
      mode === 'node'
        ? '仅运行 Node 协议回归；此结果不能替代 Electron 验收。'
        : '开始真实 Electron utilityProcess 连接验收。',
    )
    prepareDriverDependencies(home, mode)
    assertNotCancelled()
    generateFixtureCertificatesAndSql(fixtureDir, password)
    assertNotCancelled()
    containerAttempted = true
    launchLoopbackMysqlContainer({
      name: containerName,
      owner,
      fixtureDir,
      home,
      password,
    })
    if (mode === 'workspace') {
      await verifyDatabaseApplication(home, controller.signal)
      return
    }
    assertNotCancelled()
    await runDriverSuite({ mode, home, electron, signal: controller.signal })
  } finally {
    try {
      if (containerAttempted) removeFixtureContainer(containerName, owner)
      cleaned = true
    } finally {
      process.removeListener('SIGINT', onSignal)
      process.removeListener('SIGTERM', onSignal)
      if (cleaned) {
        rmSync(home, { recursive: true, force: true })
        console.log('已清理本次容器、临时依赖、假凭据和验收数据。')
      } else {
        console.error(
          `清理未完成，保留夹具以便重试；仅处理容器 ${containerName}，临时目录 ${home}。`,
        )
      }
    }
  }
}

function parseCliMode(args) {
  if (args.length === 0) return 'electron'
  if (args.length === 1 && args[0] === '--node') return 'node'
  if (args.length === 1 && args[0] === '--workspace') return 'workspace'
  return undefined
}

async function runCliEntry() {
  const args = process.argv.slice(2)
  if (args.length === 1 && args[0] === '--help') {
    console.log(HELP_TEXT)
    return
  }
  const mode = parseCliMode(args)
  try {
    if (!mode) throw new Error('参数无效，请使用 --help 查看用法。')
    await verifyConnections(mode)
  } catch (error) {
    // 子进程错误对象可能携带环境变量或 SQL 参数，此处仅输出脱敏后的失败摘要。
    const summary =
      error?.status !== undefined
        ? `验收子命令失败，退出码 ${error.status}。请确认 Docker、本机固定镜像和 pnpm 离线缓存可用。`
        : error.message
    console.error(summary)
    process.exitCode = 1
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runCliEntry()
}
