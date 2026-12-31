/**
 * MySQL 与 SSH 驱动协议验收工作脚本：运行在 Electron `utilityProcess` 或 Node 进程中，
 * 验证 TLS 证书链与主机名校验、最小权限只读事务、查询取消、流式限流与 SSH 隧道转发，
 * 并在退出前逐一销毁并确认全部套接字、数据库连接与 SSH 服务端均已释放。
 */
/* oxlint-disable no-await-in-loop -- 数据库就绪等待、慢查询观测与分项检查必须串行有序执行。 */
/* oxlint-disable unicorn/require-post-message-target-origin -- Electron utilityProcess 父子通道不使用浏览器 targetOrigin。 */
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import net from 'node:net'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isUntrustedCertificateError } from './tls-errors.mjs'

const require = createRequire(import.meta.url)
const mysql = require('mysql2')
const ssh2 = require('ssh2')

const EXPECTED_MYSQL2_VERSION = '3.24.6'
const EXPECTED_SSH2_VERSION = '1.17.0'

function loadVerifiedConfig() {
  const config = JSON.parse(readFileSync(join(import.meta.dirname, 'connection.json'), 'utf8'))
  assert.ok(
    Number.isInteger(config.port) && config.port > 0 && config.port < 65536,
    '测试数据库端口无效',
  )
  assert.equal(require('mysql2/package.json').version, EXPECTED_MYSQL2_VERSION)
  assert.equal(require('ssh2/package.json').version, EXPECTED_SSH2_VERSION)
  return config
}

async function bounded(promise, label, ms = 5000) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label}超时`)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function observeCondition(label, predicate) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (await predicate()) return
    await delay(40)
  }
  throw new Error(`${label}未在期限内得到确认`)
}

function isHostnameMismatchError(error) {
  return error?.code === 'HANDSHAKE_SSL_ERROR' && /Hostname\/IP does not match/.test(error.message)
}

function executeSql(connection, sql, values = []) {
  return connection.promise().query(sql, values)
}

function createDriverPool(config) {
  const databases = new Set()
  const clients = new Set()
  const peers = new Set()
  const sockets = new Set()

  const connectDbSocket = () => {
    const socket = net.connect({ host: '127.0.0.1', port: config.port })
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => sockets.delete(socket))
    return socket
  }

  const openDatabase = (overrides = {}) => {
    const connection = mysql.createConnection({
      host: 'localhost',
      port: config.port,
      stream: connectDbSocket,
      user: 'mydsh_reader',
      password: config.password,
      database: 'mydsh_probe',
      connectTimeout: 1500,
      ssl: { ca: config.ca, rejectUnauthorized: true, verifyIdentity: true },
      supportBigNumbers: true,
      bigNumberStrings: true,
      dateStrings: true,
      multipleStatements: false,
      flags: ['-LOCAL_FILES'],
      ...overrides,
    })
    databases.add(connection)
    connection.on('error', () => {})
    return connection
  }

  const disposeDatabase = connection => {
    connection.destroy()
    connection.stream.destroy()
    databases.delete(connection)
  }

  const connectDatabase = connection =>
    bounded(
      new Promise((resolve, reject) =>
        connection.connect(error => (error ? reject(error) : resolve(connection))),
      ),
      '数据库连接',
    )

  return {
    databases,
    clients,
    peers,
    sockets,
    connectDbSocket,
    openDatabase,
    disposeDatabase,
    connectDatabase,
    query: executeSql,
  }
}

async function waitForPrimaryMysql(pool) {
  const deadline = Date.now() + 45_000
  while (Date.now() < deadline) {
    const candidate = pool.openDatabase()
    try {
      return await pool.connectDatabase(candidate)
    } catch {
      pool.disposeDatabase(candidate)
    }
    await delay(300)
  }
  throw new Error('隔离 MySQL 未在45秒内就绪')
}

async function waitForSlowQuery(pool, primary, threadId) {
  await observeCondition('服务端慢查询', async () => {
    const [rows] = await pool.query(
      primary,
      'SELECT INFO FROM information_schema.PROCESSLIST WHERE ID = ? AND COMMAND = ?',
      [threadId, 'Query'],
    )
    return rows.some(row => row.INFO?.includes('SLEEP'))
  })
}

async function runMysqlTlsAndAuthChecks(pool, primary, check) {
  await check('MySQL TLS 与证书身份拒绝', async () => {
    const [[cipher]] = await pool.query(primary, "SHOW SESSION STATUS LIKE 'Ssl_cipher'")
    assert.ok(cipher.Value)
    const wrongHost = pool.openDatabase({ host: 'wrong.invalid' })
    try {
      await assert.rejects(pool.connectDatabase(wrongHost), isHostnameMismatchError)
    } finally {
      pool.disposeDatabase(wrongHost)
    }
    const untrusted = pool.openDatabase({
      ssl: { rejectUnauthorized: true, verifyIdentity: true },
    })
    try {
      await assert.rejects(pool.connectDatabase(untrusted), isUntrustedCertificateError)
    } finally {
      pool.disposeDatabase(untrusted)
    }
  })

  await check('MySQL 错误凭据拒绝', async () => {
    const wrongAuth = pool.openDatabase({ password: '错误的测试密码' })
    try {
      await assert.rejects(
        pool.connectDatabase(wrongAuth),
        error => error.code === 'ER_ACCESS_DENIED_ERROR',
      )
    } finally {
      pool.disposeDatabase(wrongAuth)
    }
  })
}

async function runMysqlDataAndPrivilegeChecks(pool, primary, check) {
  await check('MySQL 结构、参数和精确类型', async () => {
    const [columns] = await pool.query(
      primary,
      'SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
      ['mydsh_probe', 'samples'],
    )
    assert.equal(columns.length, 4)
    const [[row]] = await primary
      .promise()
      .execute('SELECT *, NULL AS missing FROM samples WHERE id = ?', ['18446744073709551615'])
    assert.equal(row.id, '18446744073709551615')
    assert.equal(row.amount, '12345678901234567890.1234567890')
    assert.equal(row.note, '测试数据')
    assert.equal(row.missing, null)
    assert.deepEqual(row.payload, Buffer.from([0, 255]))
    const injection = "' OR 1=1; DROP TABLE samples; --"
    const [[literal]] = await primary.promise().execute('SELECT ? AS value', [injection])
    assert.equal(literal.value, injection)
    await assert.rejects(
      pool.query(primary, 'SELECT 1; SELECT 2'),
      error => error.code === 'ER_PARSE_ERROR',
    )
  })

  await check('MySQL 最低权限和只读事务', async () => {
    await assert.rejects(
      pool.query(primary, "UPDATE samples SET note='不应写入'"),
      error => error.code === 'ER_TABLEACCESS_DENIED_ERROR',
    )
    const writer = await pool.connectDatabase(pool.openDatabase({ user: 'mydsh_writer' }))
    try {
      await pool.query(writer, 'START TRANSACTION READ ONLY')
      await assert.rejects(
        pool.query(writer, "UPDATE samples SET note='不应写入'"),
        error => error.code === 'ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION',
      )
      await pool.query(writer, 'ROLLBACK')
    } finally {
      pool.disposeDatabase(writer)
    }
    const [[row]] = await pool.query(primary, 'SELECT note FROM samples')
    assert.equal(row.note, '测试数据')
  })
}

async function runMysqlTimeoutAndLimitsChecks(pool, primary, check) {
  await check('MySQL 服务端执行时限', () =>
    assert.rejects(
      pool.query(
        primary,
        'SELECT /*+ MAX_EXECUTION_TIME(100) */ id FROM samples WHERE SLEEP(5) = 0',
      ),
      error => error.errno === 3024,
    ),
  )

  await check('MySQL 同账号独立连接确认查询取消', async () => {
    const target = await pool.connectDatabase(pool.openDatabase())
    const pending = pool.query(target, 'SELECT id FROM samples WHERE SLEEP(10) = 0').then(
      () => null,
      error => error,
    )
    await waitForSlowQuery(pool, primary, target.threadId)
    assert.ok(Number.isSafeInteger(target.threadId))
    await pool.query(primary, `KILL QUERY ${target.threadId}`)
    assert.equal((await bounded(pending, '查询取消'))?.errno, 1317)
    const [[row]] = await pool.query(target, 'SELECT 1 AS value')
    assert.equal(row.value, '1')
    pool.disposeDatabase(target)
  })

  await check('MySQL 行数、字节限制和服务端连接释放', async () => {
    const cases = [
      { rows: 3, bytes: 8192 },
      { rows: 10, bytes: 3072 },
    ]
    for (const limit of cases) {
      const target = await pool.connectDatabase(pool.openDatabase())
      const threadId = target.threadId
      const stats = await consumeBoundedStream(pool, target, limit)
      assert.equal(stats.rows, 3)
      assert.equal(stats.bytes, 3072)
      await observeCondition('数据库连接释放', async () => {
        const [remaining] = await pool.query(
          primary,
          'SELECT ID FROM information_schema.PROCESSLIST WHERE ID = ?',
          [threadId],
        )
        return remaining.length === 0
      })
    }
  })
}

async function consumeBoundedStream(pool, target, limit) {
  let rows = 0
  let bytes = 0
  const stream = target
    .query(
      "WITH RECURSIVE n AS (SELECT 1 AS i UNION ALL SELECT i+1 FROM n WHERE i<500) SELECT i, REPEAT('x',1024) AS body FROM n",
    )
    .stream({ highWaterMark: 1 })
  stream.on('error', () => {})
  await bounded(
    new Promise((resolve, reject) => {
      stream.on('error', reject)
      stream.on('data', row => {
        const rowBytes = Buffer.byteLength(row.body)
        if (rows + 1 > limit.rows || bytes + rowBytes > limit.bytes) {
          stream.destroy()
          pool.disposeDatabase(target)
          resolve()
          return
        }
        rows += 1
        bytes += rowBytes
      })
    }),
    '结果截断',
  )
  return { rows, bytes }
}

function attachSshSessionHandlers(session, events) {
  session.on('pty', (approve, _reject, info) => {
    events.emit('pty', info)
    approve?.()
  })
  session.on('window-change', (approve, _reject, info) => {
    events.emit('resize', info)
    approve?.()
  })
  session.on('shell', approve => {
    const channel = approve()
    channel.on('error', () => {})
    channel.on('data', data => channel.write(data))
    channel.on('end', () => channel.end())
  })
  session.on('exec', (approve, reject, info) => {
    if (info.command !== 'fixture-status' && info.command !== 'fixture-wait') {
      reject?.()
      return
    }
    const channel = approve()
    channel.on('error', () => {})
    channel.resume()
    if (info.command === 'fixture-status') {
      channel.write('夹具状态正常\n')
      channel.exit(0)
      channel.end()
    } else {
      channel.write('等待取消\n')
      channel.on('close', () => events.emit('cancelled'))
    }
  })
}

function attachSshForwardHandler(peer, config, connectDbSocket) {
  peer.on('tcpip', (accept, reject, info) => {
    if (info.destIP !== '127.0.0.1' || info.destPort !== config.port) {
      reject()
      return
    }
    const socket = connectDbSocket()
    const onError = () => reject()
    socket.once('error', onError)
    socket.once('connect', () => {
      socket.removeListener('error', onError)
      const channel = accept()
      channel.on('error', () => socket.destroy())
      channel.on('close', () => socket.destroy())
      socket.on('error', () => channel.close())
      socket.on('close', () => channel.close())
      socket.pipe(channel).pipe(socket)
    })
  })
}

async function startLoopbackSshServer(pool, config, events) {
  const hostKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
    type: 'pkcs1',
    format: 'pem',
  })
  const fingerprint = createHash('sha256')
    .update(ssh2.utils.parseKey(hostKey).getPublicSSH())
    .digest('hex')
  const server = new ssh2.Server({ hostKeys: [hostKey] }, peer => {
    pool.peers.add(peer)
    peer.on('error', () => {})
    peer.on('close', () => pool.peers.delete(peer))
    peer.on('authentication', context => {
      const valid =
        context.method === 'password' &&
        context.username === 'mydsh_fixture' &&
        context.password === config.password
      if (valid) context.accept()
      else context.reject(['password'])
    })
    peer.on('ready', () => {
      peer.on('session', accept => attachSshSessionHandlers(accept(), events))
      attachSshForwardHandler(peer, config, pool.connectDbSocket)
    })
  })
  server.listen(0, '127.0.0.1')
  await bounded(once(server, 'listening'), 'SSH 服务启动')
  return { server, fingerprint }
}

async function runSshSessionChecks({ openChannel, events, check }) {
  await check('SSH 终端回显、尺寸同步和独立诊断', async () => {
    const ptyEvent = once(events, 'pty')
    const shell = await openChannel('shell', { rows: 24, cols: 80, term: 'xterm-256color' })
    shell.on('error', () => {})
    assert.equal((await bounded(ptyEvent, 'PTY 请求'))[0].cols, 80)
    const echoed = once(shell, 'data')
    shell.write('测试输入\n')
    assert.equal((await bounded(echoed, '终端回显'))[0].toString(), '测试输入\n')
    const resized = once(events, 'resize')
    shell.setWindow(40, 120, 0, 0)
    assert.equal((await bounded(resized, '终端尺寸'))[0].cols, 120)
    const diagnostic = await openChannel('exec', 'fixture-status')
    let output = ''
    diagnostic.on('data', chunk => {
      output += chunk
    })
    diagnostic.stderr.resume()
    await bounded(once(diagnostic, 'close'), '独立诊断')
    assert.equal(output, '夹具状态正常\n')
    const closed = once(shell, 'close')
    shell.close()
    await bounded(closed, '终端关闭')
  })

  await check('SSH 取消收到服务端通道关闭事件', async () => {
    const channel = await openChannel('exec', 'fixture-wait')
    channel.on('error', () => {})
    channel.stderr.resume()
    await bounded(once(channel, 'data'), '等待通道输出')
    const cancelled = once(events, 'cancelled')
    channel.close()
    await bounded(cancelled, '通道取消')
  })
}

async function runSshMysqlTunnelChecks({ pool, primary, config, client, openChannel, check }) {
  await check('SSH direct-tcpip 中的 MySQL TLS 身份校验', async () => {
    const stream = await openChannel('forwardOut', '127.0.0.1', 0, '127.0.0.1', config.port)
    const tunneled = await pool.connectDatabase(pool.openDatabase({ stream }))
    const [[row]] = await pool.query(tunneled, 'SELECT COUNT(*) AS count FROM samples')
    assert.equal(row.count, '1')
    pool.disposeDatabase(tunneled)

    const wrongStream = await openChannel('forwardOut', '127.0.0.1', 0, '127.0.0.1', config.port)
    const wrongHost = pool.openDatabase({ stream: wrongStream, host: 'wrong.invalid' })
    try {
      await assert.rejects(pool.connectDatabase(wrongHost), isHostnameMismatchError)
    } finally {
      pool.disposeDatabase(wrongHost)
    }
  })

  await check('SSH 中断时 MySQL 查询失败而非伪成功', async () => {
    const stream = await openChannel('forwardOut', '127.0.0.1', 0, '127.0.0.1', config.port)
    const tunneled = await pool.connectDatabase(pool.openDatabase({ stream }))
    const pending = pool.query(tunneled, 'SELECT id FROM samples WHERE SLEEP(10) = 0').then(
      () => null,
      error => error,
    )
    await waitForSlowQuery(pool, primary, tunneled.threadId)
    client.destroy()
    assert.ok(await bounded(pending, '隧道中断'))
    pool.disposeDatabase(tunneled)
  })
}

async function runSshAndTunnelChecks({
  pool,
  primary,
  config,
  server,
  fingerprint,
  events,
  check,
}) {
  const connectSsh = async (overrides = {}) => {
    const client = new ssh2.Client()
    pool.clients.add(client)
    client.on('error', () => {})
    client.on('close', () => pool.clients.delete(client))
    const ready = once(client, 'ready')
    client.connect({
      host: '127.0.0.1',
      port: server.address().port,
      username: 'mydsh_fixture',
      password: config.password,
      hostHash: 'sha256',
      hostVerifier: hash => hash === fingerprint,
      readyTimeout: 3000,
      ...overrides,
    })
    try {
      await bounded(ready, 'SSH 连接')
      return client
    } catch (error) {
      client.destroy()
      throw error
    }
  }

  const client = await connectSsh()
  const openChannel = (method, ...args) =>
    bounded(
      new Promise((resolve, reject) =>
        client[method](...args, (error, channel) => (error ? reject(error) : resolve(channel))),
      ),
      `SSH ${method}`,
    )

  await check('SSH 主机指纹和错误认证拒绝', async () => {
    await assert.rejects(connectSsh({ hostVerifier: () => false }), /Host denied/)
    await assert.rejects(
      connectSsh({ password: '错误的测试密码' }),
      /authentication methods failed/,
    )
  })
  await runSshSessionChecks({ openChannel, events, check })
  await runSshMysqlTunnelChecks({ pool, primary, config, client, openChannel, check })
}

async function disposeAllResources(pool, server) {
  // 先挂接关闭监听再销毁句柄，确保所有连接在进程退出前真正关闭而不是依赖进程强制回收。
  const closePromises = [...pool.clients, ...pool.peers, ...pool.sockets].map(
    resource => new Promise(resolve => resource.once('close', resolve)),
  )
  for (const connection of pool.databases) pool.disposeDatabase(connection)
  for (const client of pool.clients) client.destroy()
  for (const peer of pool.peers) peer.end()
  for (const socket of pool.sockets) socket.destroy()
  if (server?.address()) {
    closePromises.push(
      new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve()))),
    )
  }
  await bounded(Promise.all(closePromises), '驱动资源关闭')
  const leftover = pool.clients.size + pool.peers.size + pool.sockets.size + pool.databases.size
  assert.equal(leftover, 0, '驱动连接未全部释放')
  assert.equal(server?.address() ?? null, null)
}

async function main() {
  const config = loadVerifiedConfig()
  const pool = createDriverPool(config)
  const events = new EventEmitter()
  const result = {
    success: false,
    runtime: process.parentPort ? 'utilityProcess' : 'node',
    node: process.versions.node,
    checks: 0,
  }
  const check = async (label, task) => {
    await task()
    result.checks += 1
    console.log(`通过：${label}`)
  }

  let server
  try {
    const primary = await waitForPrimaryMysql(pool)
    const [[versionRow]] = await pool.query(primary, 'SELECT VERSION() AS version')
    result.mysql = versionRow.version

    await runMysqlTlsAndAuthChecks(pool, primary, check)
    await runMysqlDataAndPrivilegeChecks(pool, primary, check)
    await runMysqlTimeoutAndLimitsChecks(pool, primary, check)

    const sshServer = await startLoopbackSshServer(pool, config, events)
    server = sshServer.server
    await runSshAndTunnelChecks({
      pool,
      primary,
      config,
      server,
      fingerprint: sshServer.fingerprint,
      events,
      check,
    })
    result.success = true
  } catch (error) {
    const sanitized = String(error?.message ?? error).replaceAll(
      config.password,
      '[测试凭据已隐藏]',
    )
    console.error(`驱动验收失败：${sanitized}`)
    process.exitCode = 1
  } finally {
    try {
      await disposeAllResources(pool, server)
    } catch (error) {
      result.success = false
      process.exitCode = 1
      console.error(`驱动资源清理失败：${error.message}`)
    }
    if (process.parentPort) {
      process.parentPort.postMessage({ type: 'connections-result', result })
      // utilityProcess 保持 parentPort 活跃；完成资源确认与结果回传后显式退出。
      process.exit(result.success ? 0 : 1)
    } else {
      console.log(`MYDSH_CONNECTIONS_RESULT ${JSON.stringify(result)}`)
    }
  }
}

await main()
