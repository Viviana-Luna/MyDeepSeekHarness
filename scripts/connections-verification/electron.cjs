/**
 * 连接驱动验收 Electron 主进程外壳：在隔离目录下拉起 `utilityProcess` 执行 `worker.mjs`，
 * 登记后台 PID 以便外层清理，并在子进程退出后汇总结构化验收结果。
 */
const { app, utilityProcess } = require('electron')
const { rmSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')

const RESULT_PREFIX = 'MYDSH_CONNECTIONS_RESULT '

function resolveVerifyHome() {
  const verifyHome = process.env.MYDSH_VERIFY_HOME
  if (!verifyHome) {
    throw new Error('缺少隔离验收目录，请使用 verify-connections.mjs 入口。')
  }
  return verifyHome
}

function configureAppPaths(verifyHome) {
  app.setPath('userData', join(verifyHome, 'electron'))
  app.setPath('sessionData', join(verifyHome, 'electron-session'))
  app.setPath('logs', join(verifyHome, 'logs'))
}

function launchDriverWorker(verifyHome) {
  console.log(`真实 Electron ${process.versions.electron}，启动独立 utilityProcess。`)
  const child = utilityProcess.fork(join(__dirname, 'worker.mjs'), [], {
    cwd: __dirname,
    env: { ...process.env },
    stdio: 'pipe',
    serviceName: 'MyDSH 连接驱动验收',
  })
  const pidPath = join(verifyHome, 'runtime.pid')
  let reportedResult

  const terminateChild = () => {
    child.kill()
  }
  process.once('SIGTERM', terminateChild)
  process.once('SIGINT', terminateChild)

  child.once('spawn', () => {
    if (child.pid) writeFileSync(pidPath, String(child.pid), { mode: 0o600 })
  })
  child.stdout.on('data', chunk => process.stdout.write(chunk))
  child.stderr.on('data', chunk => process.stderr.write(chunk))
  child.on('message', message => {
    if (message?.type === 'connections-result') reportedResult = message.result
  })
  child.once('exit', code => {
    process.removeListener('SIGTERM', terminateChild)
    process.removeListener('SIGINT', terminateChild)
    rmSync(pidPath, { force: true })
    const passed =
      code === 0 && reportedResult?.success === true && reportedResult.runtime === 'utilityProcess'
    if (passed) {
      const payload = { ...reportedResult, electron: process.versions.electron }
      console.log(`${RESULT_PREFIX}${JSON.stringify(payload)}`)
      app.exit(0)
      return
    }
    console.error(`后台驱动验收未完成，退出码 ${code}。`)
    app.exit(1)
  })
}

const verifyHome = resolveVerifyHome()
configureAppPaths(verifyHome)

app
  .whenReady()
  .then(() => {
    launchDriverWorker(verifyHome)
  })
  .catch(error => {
    console.error(`Electron 验收启动失败：${error.message}`)
    app.exit(1)
  })
