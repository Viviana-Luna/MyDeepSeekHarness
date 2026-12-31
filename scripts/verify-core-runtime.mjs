/**
 * 真实 Electron 核心与原生依赖验收脚本：在隔离临时目录下拉起随包 `runtime.asar` 的
 * `utilityProcess`，通过标准目录选择、Session 与插件安装 Remote 验收原生 PTY、沙箱与队列取消，
 * 并在退出后核验所有受管子进程及后代均已彻底终止。
 */
/* oxlint-disable unicorn/require-post-message-target-origin -- Electron utilityProcess 父子通道不使用浏览器 targetOrigin。 */
import { app, utilityProcess } from 'electron'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const POSIX_SMOKE_BODY = `
export const inject = ['tools', 'subprocess', 'connection', 'agents', 'agentPresets', 'jobs']
export async function apply(ctx) {
  // 本地 Connection 只保留共享分发；外部网络准入和独立 HTTP 通道必须明确拒绝。
  if (ctx.connection.admit({ headers: { host: 'localhost' } })?.rejection !== 403) throw new Error('本地 Connection 错误地接受了外部网络准入')
  let rejected = false
  try { ctx.connection.rpc.handle('/legacy', async () => ({ ok: true, value: null })) } catch { rejected = true }
  if (!rejected) throw new Error('本地 Connection 没有拒绝 HTTP 专属方法')
  const coreRequire = createRequire(join(core, 'node_modules/@deepseek-ai/dsh-subprocess-local/package.json'))
  const desktopRequire = createRequire(join(core, 'node_modules/@mydsh/desktop-services/package.json'))
  const versions = { abi: process.versions.modules, subprocessPty: coreRequire('node-pty/package.json').version, desktopPty: desktopRequire('node-pty/package.json').version }
  // 工具随真实 Agent 预设装配，不能把旧的全局 bash 注册当作核心就绪条件。
  for (const preset of ['standard', 'minimal', 'gpt-coding']) {
    const handle = await ctx.agents.create({
      sessionId: 'mydsh-native-smoke-' + preset,
      agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
      meta: { cwd: home, agentPreset: preset },
      setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, preset) },
    })
    try {
      const codex = preset === 'gpt-coding'
      const command = "mydsh --help >/dev/null && printf 'mydsh-shell-ok' > shell-smoke.txt; printf 'mydsh-shell-ok'"
      const batch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: 'mydsh-native-smoke-' + preset,
          name: codex ? 'exec_command' : 'bash',
          arguments: JSON.stringify(codex ? { cmd: command, yield_time_ms: 10000 } : { command, timeout: 10 }),
        }],
        agent: handle.agent,
        signal: AbortSignal.timeout(20000),
      })
      const result = batch.results[0].result
      const job = result.value?.session_id ? ctx.jobs.get(result.value.session_id, handle.agent.id) : undefined
      const ready = !result.isError && (codex
        ? result.value.status === 'completed' && job?.detail === 'exit code: 0' && result.value.output.includes('mydsh-shell-ok')
        : result.value.exitCode === 0 && result.value.stdout.text.includes('mydsh-shell-ok'))
      if (!ready || await readFile(join(home, 'shell-smoke.txt'), 'utf8') !== 'mydsh-shell-ok') throw new Error('实际模式命令失败：' + JSON.stringify({ preset, result, job }))
    } finally { await handle.dispose() }
  }
  const options = { cwd: home, rows: 24, cols: 80, terminalType: 'xterm-256color', graceMs: 200 }
  const terminal = await ctx.subprocess.spawnTerminal({ ...options, argv: ['/bin/sh', '-c', 'printf mydsh-dsh-pty'] })
  let output = ''
  terminal.output.on('data', data => { output += data })
  try {
    const outcome = await terminal.done
    if (outcome.exitCode !== 0 || !output.includes('mydsh-dsh-pty')) throw new Error('DSH PTY 输出或退出状态无效')
  } finally { await terminal.terminate() }
  const desktopPty = desktopRequire('node-pty').spawn('/bin/sh', ['-c', 'printf mydsh-desktop-pty'], { cwd: home, name: 'xterm-256color', cols: 80, rows: 24, env: { PATH: '/usr/bin:/bin', TERM: 'xterm-256color' } })
  try {
    await new Promise((resolveDone, rejectDone) => {
      let text = ''
      const timer = setTimeout(() => rejectDone(new Error('桌面 PTY 未在期限内退出')), 5000)
      desktopPty.onData(data => { text += data })
      desktopPty.onExit(event => {
        clearTimeout(timer)
        if (event.exitCode !== 0 || !text.includes('mydsh-desktop-pty')) rejectDone(new Error('桌面 PTY 输出或退出状态无效'))
        else resolveDone()
      })
    })
  } finally { try { desktopPty.kill() } catch {} }
  // 保留一个实际存活的受管进程，主进程停止 Runtime 后必须证明它已经消失。
  const owned = await ctx.subprocess.spawnTerminal({ ...options, argv: ['/bin/sleep', '30'] })
  owned.output.resume()
  await writeFile(join(home, 'owned.pid'), String(owned.pid))
  const launch = await import(pathToFileURL(join(core, 'node_modules/@deepseek-ai/dsh-subprocess-local/lib/runner-launch.js')).href)
  const invocation = launch.spawnRunnerInvocation()
  if (invocation[0] !== process.env.MYDSH_NODE_EXECUTABLE || !launch.runnerInvocationAvailable(invocation)) throw new Error('私有 runner 未定位到应用 Node 与随包入口')
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  delete env.DSH_SUBPROCESS_RUNNER
  let runnerExit = 0
  try { await run(invocation[0], invocation.slice(1), { cwd: home, env, timeout: 5000 }) } catch (error) { runnerExit = error.code }
  await writeFile(join(home, 'native-result.json'), JSON.stringify({ ...versions, runnerExit }))
  console.log('原生依赖验收', JSON.stringify({ ...versions, runnerExit }))
  if (runnerExit !== 127) throw new Error('私有 runner 未实际进入无 selector 的拒绝分支')
}
`

function buildPosixSmokeSource(home, core) {
  return [
    "import { createRequire } from 'node:module'",
    "import { execFile } from 'node:child_process'",
    "import { promisify } from 'node:util'",
    "import { readFile, writeFile } from 'node:fs/promises'",
    "import { join } from 'node:path'",
    "import { pathToFileURL } from 'node:url'",
    `const home = ${JSON.stringify(home)}, core = ${JSON.stringify(core)}`,
    'const run = promisify(execFile)',
    POSIX_SMOKE_BODY,
  ].join('\n')
}

async function createSmokePlugin(home, core) {
  const directory = join(home, 'native-smoke-source')
  await mkdir(directory)
  await writeFile(join(directory, 'package.json'), JSON.stringify({ type: 'module' }))
  await writeFile(
    join(directory, 'mydsh.plugin.json'),
    JSON.stringify({
      id: 'verification.native-smoke',
      name: '隔离原生依赖验收',
      version: '1.0.0',
      apiVersion: 1,
      backend: 'index.js',
    }),
  )
  const nativeBody =
    process.platform === 'win32'
      ? await readFile(new URL('./core-smoke-windows.mjs', import.meta.url), 'utf8')
      : buildPosixSmokeSource(home, core)
  await writeFile(
    join(directory, 'verify-queued-cancellation.mjs'),
    await readFile(new URL('./verify-queued-cancellation.mjs', import.meta.url), 'utf8'),
  )
  const applyExportPattern = /^export async function apply\(ctx\)/mu
  if (!applyExportPattern.test(nativeBody)) {
    throw new Error('验收插件源码缺少顶层 `export async function apply(ctx)` 入口声明')
  }
  const wrappedEntry =
    nativeBody.replace(applyExportPattern, 'async function applyNative(ctx)') +
    `
import { verifyQueuedCancellation } from './verify-queued-cancellation.mjs'
export async function apply(ctx) {
  const cases = await verifyQueuedCancellation((name, file = 'index.js') => import(pathToFileURL(join(core, 'node_modules/@deepseek-ai', name, 'lib', file)).href))
  console.log('真实 Electron 队列停止与接续通过', cases)
  await applyNative(ctx)
}
`
  await writeFile(join(directory, 'index.js'), wrappedEntry)
  return directory
}

function buildUtilityProcessEnv(home, core) {
  // Electron utilityProcess 要求环境变量全部为字符串，过滤掉当前平台未定义的条目。
  const raw = {
    HOME: home,
    USERPROFILE: home,
    TMPDIR: home,
    TMP: home,
    TEMP: home,
    SystemRoot: process.env.SystemRoot,
    COMSPEC: process.env.COMSPEC,
    PATH:
      process.platform === 'win32'
        ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
        : '/usr/bin:/bin:/usr/sbin:/sbin',
    SHELL: '/bin/sh',
    MYDSH_VERIFY_CORE: core,
    MYDSH_HOME: home,
    MYDSH_NODE_EXECUTABLE: process.execPath,
  }
  return Object.fromEntries(Object.entries(raw).filter(([, value]) => typeof value === 'string'))
}

function createShutdownController(child) {
  let exitCode
  const exited = new Promise(resolveExit => {
    child.once('exit', code => {
      exitCode = code
      resolveExit(code)
    })
  })
  return async () => {
    if (exitCode !== undefined) return
    const forceTimer = setTimeout(() => {
      child.kill()
    }, 20_000)
    const hardTimer = setTimeout(() => {
      if (exitCode === undefined && child.pid) process.kill(child.pid, 'SIGKILL')
    }, 22_000)
    try {
      child.postMessage({ type: 'stop' })
      await exited
    } finally {
      clearTimeout(forceTimer)
      clearTimeout(hardTimer)
    }
  }
}

function handleMainCallMessage({ child, message, home, state, fail }) {
  if (message.method === 'directory.pick') {
    state.pickerCalls += 1
    // 仅模拟系统弹窗返回值，确保目录选择完整经过 Gateway、控制器与 Cordis 服务。
    if (state.pickerCalls <= 2) {
      child.postMessage({
        type: 'main-result',
        id: message.id,
        value: state.pickerCalls === 1 ? home : null,
      })
    } else if (state.pickerCalls === 3) {
      state.pendingPicker = message.id
      child.postMessage({ type: 'cancel', id: 'directory-abort' })
    } else {
      fail(new Error('目录选择重复发起了系统调用'))
    }
    return
  }
  if (message.method === 'ssh.window-token') {
    child.postMessage({ type: 'main-result', id: message.id, value: 'verify-window-token' })
    return
  }
  if (!['credentials.keys', 'credentials.get'].includes(message.method)) {
    child.postMessage({
      type: 'main-result',
      id: message.id,
      error: '无凭据的核心启动不得写入系统凭据',
    })
    fail(new Error(`无凭据核心启动触发了写入：${message.method}`))
    return
  }
  child.postMessage({
    type: 'main-result',
    id: message.id,
    value: message.method === 'credentials.keys' ? [] : undefined,
  })
}

function handleRemoteResultMessage({ child, message, home, plugin, state, onComplete, fail }) {
  if (message.id === 'directory-abort') {
    const cancelledOk =
      !message.result.ok && message.result.error.code === 'gateway/cancelled' && state.pickerAborted
    if (!cancelledOk) {
      fail(new Error('目录请求取消没有释放主进程对话框调用'))
      return
    }
    console.log('真实目录选择 Remote 的选择、取消与请求释放已通过')
    child.postMessage({
      type: 'call',
      id: 'session-smoke',
      endpoint: 'session/list',
      payload: { args: { _request: {} } },
    })
    return
  }
  if (!message.result.ok) {
    fail(new Error(JSON.stringify(message.result.error)))
    return
  }
  if (message.id === 'directory-selected' || message.id === 'directory-cancelled') {
    const isSelected = message.id === 'directory-selected'
    if (message.result.value !== (isSelected ? home : null)) {
      fail(new Error('目录选择结果没有保持所选路径或 null 取消语义'))
      return
    }
    child.postMessage({
      type: 'call',
      id: isSelected ? 'directory-cancelled' : 'directory-abort',
      endpoint: 'directoryPicker/pick',
      payload: { args: {} },
    })
    return
  }
  if (message.id === 'session-smoke') {
    console.log('真实 Session Remote 已通过')
    child.postMessage({
      type: 'call',
      id: 'native-smoke',
      endpoint: 'mydshPlugins/install',
      payload: { path: plugin },
    })
    return
  }
  if (message.id === 'native-smoke') onComplete()
}

function runRuntimeVerificationHandshake(child, home, plugin) {
  return new Promise((resolveReady, rejectReady) => {
    const state = { pickerCalls: 0, pendingPicker: undefined, pickerAborted: false }
    const timer = setTimeout(
      () => rejectReady(new Error('运行核心与原生依赖未在60秒内完成验收')),
      60_000,
    )
    const fail = error => {
      clearTimeout(timer)
      rejectReady(error)
    }
    const onComplete = () => {
      clearTimeout(timer)
      resolveReady()
    }
    child.once('exit', code => fail(new Error(`运行核心提前退出：${code}`)))
    child.on('message', message => {
      if (message.type === 'main-call') {
        handleMainCallMessage({ child, message, home, state, fail })
        return
      }
      if (message.type === 'cancel-main-call' && message.id === state.pendingPicker) {
        state.pickerAborted = true
        return
      }
      if (message.type === 'log') {
        console.log(message.message)
        return
      }
      if (message.type === 'failed') {
        fail(new Error(message.error.message))
        return
      }
      if (message.type === 'ready') {
        console.log('核心已就绪', message.version)
        child.postMessage({
          type: 'call',
          id: 'directory-selected',
          endpoint: 'directoryPicker/pick',
          payload: { args: {} },
        })
        return
      }
      if (message.type === 'result') {
        handleRemoteResultMessage({ child, message, home, plugin, state, onComplete, fail })
      }
    })
  })
}

async function assertRecordedPidStopped(pidFile, errorMessage) {
  const pid = Number(await readFile(pidFile, 'utf8'))
  if (!Number.isSafeInteger(pid) || pid <= 1) {
    throw new Error('验收子进程 PID 无效')
  }
  try {
    process.kill(pid, 0)
    throw new Error(errorMessage)
  } catch (error) {
    if (error.code !== 'ESRCH') throw error
  }
}

async function main() {
  const home = process.env.MYDSH_VERIFY_HOME ?? (await mkdtemp(join(tmpdir(), 'mydsh-core-check-')))
  const core = process.env.MYDSH_VERIFY_CORE_DIRECTORY ?? resolve('lib/mydsh-runtime/runtime.asar')
  app.setPath('userData', join(home, 'electron'))
  let shutdown
  try {
    await app.whenReady()
    const plugin = await createSmokePlugin(home, core)
    const child = utilityProcess.fork(join(core, 'entry.js'), [], {
      cwd: home,
      env: buildUtilityProcessEnv(home, core),
      stdio: 'pipe',
      serviceName: 'MyDSH 核心验收',
    })
    shutdown = createShutdownController(child)
    child.stdout.on('data', chunk => process.stdout.write(chunk))
    child.stderr.on('data', chunk => process.stderr.write(chunk))

    await runRuntimeVerificationHandshake(child, home, plugin)
    const nativeSummary = await readFile(join(home, 'native-result.json'), 'utf8')
    console.log('实际命令工具与两套 PTY 已通过', nativeSummary)

    await shutdown()
    await assertRecordedPidStopped(join(home, 'owned.pid'), '停止 Runtime 后受管 PTY 仍然存在')
    if (process.platform === 'win32') {
      await assertRecordedPidStopped(
        join(home, 'owned-descendant.pid'),
        '停止 Runtime 后终端后代仍然存在',
      )
    }
    console.log('运行核心、命令工具与受管 PTY 已完成退出清理')
  } catch (error) {
    console.error(error)
    process.exitCode = 1
  } finally {
    try {
      await shutdown?.()
    } finally {
      if (!process.env.MYDSH_VERIFY_HOME) {
        await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
      }
      app.exit(process.exitCode ?? 0)
    }
  }
}

void main().catch(error => {
  console.error(error)
  app.exit(1)
})
