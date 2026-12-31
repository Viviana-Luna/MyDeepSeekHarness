/**
 * 连接凭据独立 Electron 子进程验收器：运行在隔离 Electron 主进程内，验证系统钥匙串封装、
 * 跨进程恢复、身份绑定校验与篡改拒绝，不启动 MyDSH Runtime 也不访问用户真实凭据。
 */
const { app, safeStorage } = require('electron')
const assert = require('node:assert/strict')
const { mkdirSync, readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')

const VALID_APP_NAME = /^mydsh-credentials-verify-[0-9a-f]{32}$/
const FIXTURE_CONNECTION_ID = '8ea2df7a-2b7d-4f2b-9b68-438443a89472'
const OTHER_CONNECTION_ID = '2bfbfb67-d2f1-4ef9-bcd1-11cdc3ce8100'
const FIXTURE_CASES = [
  ['ssh-password', '仅用于验收的密码：测试🔒'],
  ['ssh-private-key', '仅用于验收的多行假私钥\n不用于认证\n'],
  ['ssh-passphrase', '仅用于验收的私钥口令'],
  ['database-password', ''],
]

function parseLaunchConfig() {
  const [phase, appName, directory] = process.argv.slice(2)
  const verifyHome = process.env.MYDSH_VERIFY_HOME
  const isValid =
    (phase === 'seal' || phase === 'restore') &&
    VALID_APP_NAME.test(appName ?? '') &&
    Boolean(directory) &&
    Boolean(verifyHome) &&
    process.platform === 'darwin'
  return isValid ? { phase, appName, directory, verifyHome } : null
}

function configureIsolatedApp(appName, verifyHome) {
  // 必须在 ready 前固定应用名称并在 ready 后首次调用 safeStorage，防止复用既有钥匙串条目。
  app.setName(appName)
  app.enableSandbox()
  for (const key of ['userData', 'sessionData']) {
    const targetPath = join(verifyHome, key)
    mkdirSync(targetPath, { recursive: true, mode: 0o700 })
    app.setPath(key, targetPath)
  }
  app.setAppLogsPath(join(verifyHome, 'logs'))
}

function runSealPhase(envelopeApi, snapshotFile) {
  const envelopes = FIXTURE_CASES.map(([purpose, secret]) => {
    const binding = { connectionId: FIXTURE_CONNECTION_ID, purpose }
    const sealed = envelopeApi.sealCredential(secret, binding, safeStorage)
    assert.ok(
      envelopeApi.openCredential(sealed, binding, safeStorage) === secret,
      '写入前必须验证可恢复',
    )
    return sealed
  })
  writeFileSync(snapshotFile, `${JSON.stringify(envelopes)}\n`, { mode: 0o600, flag: 'wx' })
  const rawText = readFileSync(snapshotFile, 'utf8')
  const leaked = FIXTURE_CASES.some(([, secret]) => Boolean(secret) && rawText.includes(secret))
  assert.ok(!leaked, '快照不能包含凭据明文')
}

function runRestorePhase(envelopeApi, snapshotFile) {
  const envelopes = JSON.parse(readFileSync(snapshotFile, 'utf8'))
  assert.ok(envelopes.length === FIXTURE_CASES.length, '持久化记录数必须匹配')
  for (const [index, [purpose, secret]] of FIXTURE_CASES.entries()) {
    const binding = { connectionId: FIXTURE_CONNECTION_ID, purpose }
    const record = envelopes[index]
    assert.ok(
      envelopeApi.openCredential(record, binding, safeStorage) === secret,
      '独立进程必须恢复相同凭据',
    )
    assert.throws(
      () =>
        envelopeApi.openCredential(
          record,
          { ...binding, connectionId: OTHER_CONNECTION_ID },
          safeStorage,
        ),
      /校验失败/,
    )
    const tamperedTag = Buffer.from(record.tag, 'base64')
    tamperedTag[0] ^= 1
    assert.throws(
      () =>
        envelopeApi.openCredential(
          { ...record, tag: tamperedTag.toString('base64') },
          binding,
          safeStorage,
        ),
      /校验失败/,
    )
  }
}

async function runVerification(config) {
  const envelopeApi = await import('./envelope.mjs')
  const snapshotFile = join(config.directory, 'envelopes.json')
  assert.ok(app.getName() === config.appName, '测试应用身份必须匹配')
  if (config.phase === 'seal') {
    runSealPhase(envelopeApi, snapshotFile)
  } else {
    runRestorePhase(envelopeApi, snapshotFile)
  }
  const summary = {
    success: true,
    phase: config.phase,
    records: FIXTURE_CASES.length,
    electron: process.versions.electron,
    node: process.versions.node,
  }
  console.log(`MYDSH_CREDENTIALS_RESULT ${JSON.stringify(summary)}`)
  app.exit(0)
}

const config = parseLaunchConfig()
if (!config) {
  console.error('凭据验收启动参数无效。')
  app.exit(1)
} else {
  configureIsolatedApp(config.appName, config.verifyHome)
  const exitOnSignal = () => app.exit(1)
  process.once('SIGINT', exitOnSignal)
  process.once('SIGTERM', exitOnSignal)
  app
    .whenReady()
    .then(() => runVerification(config))
    .catch(() => {
      // 避免把底层系统异常或断言上下文中的敏感测试值输出到标准错误。
      const phaseLabel = config.phase === 'seal' ? '加密' : '重启恢复'
      console.error(`凭据 ${phaseLabel} 验收失败；请检查系统钥匙串可用性与访问提示。`)
      app.exit(1)
    })
}
