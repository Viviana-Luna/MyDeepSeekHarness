/**
 * MyDSH 后台 Runtime 入口进程：仅经 Electron `process.parentPort` 接受主进程指令，
 * 装配固定版本 Cordis 服务、桌面业务 Remote 契约与插件管理器；不监听 HTTP 端口，也不发现外部 DSH。
 * 拥有 Cordis 根上下文、共享模块解析钩子、插件服务以及在途 RPC/事件流句柄，由 `stopRuntime()` 统一回收。
 */
/* oxlint-disable unicorn/require-post-message-target-origin -- Electron ParentPort 属于进程间通道，不接收浏览器 targetOrigin。 */
import { existsSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context, FiberState } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import { Group, Loader } from '@deepseek-ai/cordis-plugin-loader'
import { CordisInspectRegistryService } from '@deepseek-ai/dsh-cordis-host-runner'
import * as DesktopServices from '@mydsh/desktop-services'
import { TYPERT as desktopContract } from '@mydsh/desktop-services/typert'
import { rgPath } from '@vscode/ripgrep'
import { MydshConfigEditor, applyPersistedConfigOverrides } from './config-editor.js'
import { readRuntimeCredentialSecret } from './credential-read.mjs'
import { installDirectoryPicker } from './directory-picker.js'
import { installPluginResolution } from './plugin-resolution.js'
import { installPluginTools } from './plugin-tools.js'
import { privateFileSystem } from './private-files.mjs'
import { createMydshPluginServices } from './services/plugins.js'
import { MydshSubprocessRuntime } from './subprocess.js'
import { protectPrivateDirectory } from './windows-private-directory.js'

const MAX_MESSAGE_BYTES = 64 * 1024 * 1024
const STREAM_WINDOW_SIZE = 32
const REQUIRED_SERVICES = (
  'subprocess shell sandbox ptcRuntime configEditor settings agents agentLoop sessions ' +
  'llm tools typert typertGateway connection sessionController workspaceRegistry ' +
  'workspaceController directoryPickerController mydshCliBridge'
).split(' ')
const EMPTY_UPLINK = {
  [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ value: undefined, done: true }) }),
}

const parentPort = process.parentPort
if (!parentPort) throw new Error('MyDSH Runtime 必须由桌面宿主启动')
const home = process.env.MYDSH_HOME
if (!home) throw new Error('MyDSH Runtime 缺少应用数据目录')
const runtimeDir = dirname(fileURLToPath(import.meta.url))
process.env.DSH_HOME = join(home, 'data')
process.env.DSH_TELEMETRY_DISABLED = '1'

const ctx = new Context()
const requests = new Map()
const replies = new Map()
const acknowledgements = new Map()
const activeTasks = new Set()
let mainCallSerial = 0
let services
let hooks
let stopping = false
let ready = false
let stopTask
let uiBusyReason

const stringBytes = text => Buffer.byteLength(text, 'utf8') + 2

/** 无需整包 JSON.stringify 即核查载荷大小上限与循环引用，避免高频流消息制造临时大字符串。 */
function assertPayloadWithinLimit(value, limit, errorMessage) {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    throw new Error(errorMessage)
  }
  const seen = new WeakSet()
  let total = 0
  const bump = bytes => {
    total += bytes
    if (total > limit) throw new Error(errorMessage)
  }
  const walk = node => {
    if (node === null || node === undefined) return bump(4)
    const kind = typeof node
    if (kind === 'string') return bump(stringBytes(node))
    if (kind === 'number') return bump(Number.isFinite(node) ? String(node).length : 4)
    if (kind === 'boolean') return bump(node ? 4 : 5)
    if (kind === 'bigint') throw new Error(errorMessage)
    if (kind !== 'object') return
    if (node instanceof Uint8Array) return bump(node.byteLength)
    if (seen.has(node)) throw new Error(errorMessage)
    seen.add(node)
    try {
      bump(2)
      if (Array.isArray(node)) {
        for (const item of node) {
          bump(1)
          walk(item)
        }
        return
      }
      for (const [key, item] of Object.entries(node)) {
        if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue
        bump(stringBytes(key) + 2)
        walk(item)
      }
    } finally {
      seen.delete(node)
    }
  }
  walk(value)
}

async function decodeSharedFetchEnvelope(response) {
  const mediaType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
  if (mediaType !== 'multipart/form-data') return response.json()
  const form = await response.formData()
  const rawMetadata = form.get('metadata')
  if (typeof rawMetadata !== 'string') throw new Error('运行核心返回的二进制响应缺少元数据')
  const envelope = JSON.parse(rawMetadata)
  if (!envelope?.result?.ok || !Array.isArray(envelope.attachments)) return envelope

  await Promise.all(
    envelope.attachments.map(async item => {
      const part = form.get(item.part)
      if (!(part instanceof Blob)) return
      const bytes = new Uint8Array(await part.arrayBuffer())
      if (!Array.isArray(item.path) || item.path.length === 0) {
        envelope.result.value = bytes
        return
      }
      let cursor = envelope.result.value
      for (let i = 0; i < item.path.length - 1; i += 1) cursor = cursor?.[item.path[i]]
      if (cursor && typeof cursor === 'object') cursor[item.path.at(-1)] = bytes
    }),
  )
  return envelope
}

function formatFailure(error) {
  return {
    code: typeof error?.code === 'string' ? error.code.slice(0, 120) : 'mydsh/runtime',
    message: (error instanceof Error ? error.message : String(error)).slice(0, 64 * 1024),
    details: {},
  }
}

function postParent(message) {
  assertPayloadWithinLimit(message, MAX_MESSAGE_BYTES, '运行消息超过允许的大小')
  try {
    parentPort.postMessage(message)
    return true
  } catch {
    return false
  }
}

function replyWithError(message, error) {
  const formatted = formatFailure(error)
  postParent({
    type: message.type === 'open' ? 'stream-error' : 'result',
    id: message.id,
    result: { ok: false, error: formatted },
    error: formatted,
  })
}

function mainCall(method, payload, signal) {
  if (stopping || replies.size >= 64) {
    return Promise.reject(new Error('系统调用正在关闭或超过并发上限'))
  }
  if (signal?.aborted) return Promise.reject(signal.reason)
  mainCallSerial += 1
  const id = `main-${mainCallSerial}`
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort)
      replies.delete(id)
    }
    const cancel = reason => {
      cleanup()
      postParent({ type: 'cancel-main-call', id })
      reject(reason)
    }
    const onAbort = () => cancel(signal.reason)
    replies.set(id, {
      resolve: value => {
        cleanup()
        resolve(value)
      },
      reject: error => {
        cleanup()
        reject(error)
      },
      cancel,
    })
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      if (!postParent({ type: 'main-call', id, method, payload })) {
        throw new Error('桌面宿主通信已关闭')
      }
    } catch (error) {
      cleanup()
      reject(error)
    }
  })
}

function isRuntimeBusy() {
  return (
    ctx.agents.list().some(agent => agent.status === 'running') ||
    Boolean(ctx.get('mydshAcp')?.hasRunningSessions?.())
  )
}

async function handlePluginCall(method, payload = {}) {
  if (method === 'list') return services.manager.list()
  if (method === 'install' || method === 'update') return services.manager[method](payload.path)
  if (['enable', 'disable', 'uninstall', 'rollback'].includes(method)) {
    return services.manager[method](payload.id)
  }
  throw new Error('未知的插件管理操作')
}

async function handleConverterCall(method, payload = {}, signal) {
  signal.throwIfAborted()
  if (method === 'prepare') return services.converter.prepare(payload, signal)
  if (method === 'validate') return services.converter.validate(payload.id, signal)
  if (method === 'install' || method === 'cancel') return services.converter[method](payload.id)
  if (method === 'list') return services.converter.list()
  throw new Error('未知的插件转换操作')
}

async function pumpGatewayStream(message, abort) {
  const stream = await ctx.typertGateway.wireStream.open(
    message.endpoint,
    message.payload,
    EMPTY_UPLINK,
    ctx.connection.browserPeer,
    abort.signal,
  )
  // 32 条在途信用窗口消除逐帧停等往返延迟，同时保留主进程消费背压。
  let inFlight = 0
  let wakeProducer = null
  const isWindowFull = () => inFlight >= STREAM_WINDOW_SIZE && !abort.signal.aborted
  acknowledgements.set(message.id, () => {
    inFlight = Math.max(0, inFlight - 1)
    const wake = wakeProducer
    wakeProducer = null
    wake?.()
  })
  for await (const value of stream) {
    if (abort.signal.aborted) break
    while (isWindowFull()) {
      // oxlint-disable-next-line no-await-in-loop -- 在途流事件达到窗口上限时等待主进程消费 ACK。
      await new Promise(resolve => {
        wakeProducer = resolve
      })
    }
    if (abort.signal.aborted) break
    inFlight += 1
    if (!postParent({ type: 'item', id: message.id, value })) {
      abort.abort()
      break
    }
  }
  acknowledgements.delete(message.id)
  if (!abort.signal.aborted) postParent({ type: 'end', id: message.id })
}

async function resolveBuiltinEndpoint(message, signal) {
  const { endpoint, payload } = message
  if (message.type === 'internal-call') {
    if (endpoint === 'mydshCredentials/read') {
      return { handled: true, value: await readRuntimeCredentialSecret(ctx, payload) }
    }
    throw new Error(`运行核心未提供内部接口：${endpoint}`)
  }
  if (endpoint === 'mydshRuntime/status') {
    return { handled: true, value: { busy: isRuntimeBusy() } }
  }
  if (endpoint === 'mydshRuntime/uiBusy') {
    if (typeof payload?.reason !== 'string' || payload.reason.length > 4096) {
      throw new Error('界面资源占用信息无效')
    }
    uiBusyReason = payload.reason || undefined
    return { handled: true, value: true }
  }
  if (endpoint.startsWith('mydshCredentials/')) {
    throw new Error('运行核心拒绝经普通调用通道访问本机凭据接口')
  }
  if (endpoint.startsWith('mydshPlugins/')) {
    return {
      handled: true,
      value: await handlePluginCall(endpoint.slice('mydshPlugins/'.length), payload),
    }
  }
  if (endpoint.startsWith('mydshConverter/')) {
    return {
      handled: true,
      value: await handleConverterCall(endpoint.slice('mydshConverter/'.length), payload, signal),
    }
  }
  return { handled: false, value: undefined }
}

async function dispatchRequest(message) {
  const abort = new AbortController()
  requests.set(message.id, abort)
  try {
    if (message.type === 'open') {
      await pumpGatewayStream(message, abort)
      return
    }
    const local = await resolveBuiltinEndpoint(message, abort.signal)
    if (local.handled) {
      postParent({ type: 'result', id: message.id, result: { ok: true, value: local.value } })
      return
    }
    const request = new Request(`http://mydsh.internal/api/${message.endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: message.id,
        method: message.endpoint,
        payload: message.payload,
      }),
      signal: abort.signal,
    })
    const response = await ctx.connection
      .createSharedFetchHandler('/api')
      .fetch(request, ctx.connection.browserPeer)
    if (!response.ok) throw new Error(`运行核心未提供接口：${message.endpoint}`)
    const envelope = await decodeSharedFetchEnvelope(response)
    postParent({ type: 'result', id: message.id, result: envelope.result })
  } catch (error) {
    replyWithError(message, error)
  } finally {
    requests.delete(message.id)
    acknowledgements.delete(message.id)
  }
}

function handleParentMessage(message) {
  if (!message || typeof message !== 'object' || typeof message.type !== 'string') return
  if (message.type === 'main-result') {
    const pending = replies.get(message.id)
    if (message.error) pending?.reject(new Error(message.error))
    else pending?.resolve(message.value)
    return
  }
  if (message.type === 'ack') return void acknowledgements.get(message.id)?.()
  if (message.type === 'cancel') {
    requests.get(message.id)?.abort()
    acknowledgements.get(message.id)?.()
    return
  }
  if (message.type === 'stop') return void stopRuntime()
  if (message.type !== 'call' && message.type !== 'internal-call' && message.type !== 'open') return
  if (
    typeof message.id !== 'string' ||
    message.id.length > 128 ||
    typeof message.endpoint !== 'string' ||
    message.endpoint.length > 512
  ) {
    return
  }
  if (stopping || !ready || requests.size >= 256 || requests.has(message.id)) {
    return replyWithError(message, new Error('运行核心未就绪、请求重复或超过并发上限'))
  }
  try {
    assertPayloadWithinLimit(message, MAX_MESSAGE_BYTES, '请求过大')
  } catch {
    return replyWithError(message, new Error('运行请求超过允许的大小'))
  }
  const task = dispatchRequest(message)
  activeTasks.add(task)
  void task.then(
    () => activeTasks.delete(task),
    () => activeTasks.delete(task),
  )
}

function configureWindowsToolchain(bundleRoot, resolvedRgPath) {
  const toolsDir = join(bundleRoot, 'tools')
  process.env.MYDSH_PWSH_EXECUTABLE = join(toolsDir, 'powershell/pwsh.exe')
  // 清空宿主环境残留的 PSModulePath，固定仅加载随包模块。
  for (const key of Object.keys(process.env)) {
    if (key.toUpperCase() === 'PSMODULEPATH') delete process.env[key]
  }
  process.env.PSModulePath = join(toolsDir, 'powershell/Modules')
  process.env.MYDSH_GIT_EXECUTABLE = join(toolsDir, 'git/cmd/git.exe')
  const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === 'PATH')
  const inheritedPath = pathKey ? process.env[pathKey] : ''
  for (const key of Object.keys(process.env)) {
    if (key.toUpperCase() === 'PATH') delete process.env[key]
  }
  process.env.PATH = [
    join(toolsDir, 'powershell'),
    join(toolsDir, 'git/cmd'),
    dirname(resolvedRgPath),
    inheritedPath,
  ]
    .filter(Boolean)
    .join(';')
}

async function prepareEnvironment() {
  await mkdir(join(home, 'data'), { recursive: true })
  await protectPrivateDirectory(join(home, 'config'))
  const isAsarRuntime = runtimeDir.toLowerCase().endsWith('.asar')
  const bundleRoot = isAsarRuntime ? dirname(runtimeDir) : runtimeDir
  const unpackedDir = isAsarRuntime ? `${runtimeDir}.unpacked` : runtimeDir
  const resolvedRgPath = isAsarRuntime
    ? rgPath.replace(/\.asar(?=[\\/])/iu, '.asar.unpacked')
    : rgPath
  const esbuildBinary = join(
    unpackedDir,
    'node_modules',
    `@esbuild/${process.platform}-${process.arch}`,
    process.platform === 'win32' ? 'esbuild.exe' : 'bin/esbuild',
  )
  if (existsSync(esbuildBinary)) process.env.ESBUILD_BINARY_PATH = esbuildBinary
  if (process.platform === 'win32') configureWindowsToolchain(bundleRoot, resolvedRgPath)
  return resolvedRgPath
}

async function installContextBuiltins(patchPath) {
  ctx.baseUrl = pathToFileURL(`${runtimeDir}/`).href
  ctx.provide('dshHomePath', (...parts) => join(home, 'data', ...parts))
  // 供受信任后台服务保存敏感配置，限定在受保护的 config 目录边界内。
  ctx.provide('mydshConfigPath', (...parts) => join(home, 'config', ...parts))
  // 仅向设置服务暴露 MyDSH 私有配置目录，不加载外部 DSH Profile。
  ctx.provide('profileContext', {
    name: 'mydsh',
    dir: join(home, 'config'),
    home: join(home, 'config'),
    patchPath,
    installAnchor: runtimeDir,
    cwd: process.cwd(),
    startedBundles: [],
    overlayPaths: [],
    telemetryDisabledEnv: '1',
  })
  ctx.logger.exporter({
    levels: { default: 2 },
    export: entry =>
      postParent({
        type: 'log',
        level: entry.type,
        message: entry.args.map(String).join(' ').slice(0, 1500),
      }),
  })
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  ctx.loader.builtins.group = Group
  ctx.loader.builtins['mydsh-subprocess'] = MydshSubprocessRuntime
  const { SandboxedFileSystem } = await import('@deepseek-ai/dsh-fs-sandbox')
  const protectedDirs = [
    join(home, 'config'),
    join(home, 'cache', 'updates'),
    process.env.MYDSH_CONNECTION_SECRETS_DIR,
  ].filter(Boolean)
  ctx.loader.builtins['mydsh-filesystem'] = privateFileSystem(SandboxedFileSystem, protectedDirs)
  // 兼容旧版或自定义预设的直接挂载别名；内置三预设均经 mydsh-cli-bridge 调度。
  ctx.loader.builtins['mydsh-plugin-tools'] = {
    name: 'mydsh-plugin-tools',
    async apply(scope) {
      await installPluginTools(scope, services).await()
    },
  }
  await ctx.plugin(CordisInspectRegistryService).await()
  await installDirectoryPicker(ctx, mainCall).await()
  ctx.provide('mydshConnectionSystem', {
    token: await mainCall('ssh.window-token', {}),
    call: mainCall,
  })
  ctx.provide('mydshAutomationSystem', {
    call: (method, payload = {}, signal) => {
      if (typeof method !== 'string' || !method.startsWith('automation.')) {
        return Promise.reject(new Error('非法自动化系统调用'))
      }
      return mainCall(method, payload, signal)
    },
  })
}

async function loadCoreRoster() {
  const roster = JSON.parse(await readFile(join(runtimeDir, 'roster.json'), 'utf8'))
  roster.find(row => row.id === 'subprocess').name = 'cordis:mydsh-subprocess'
  roster.find(row => row.name === '@deepseek-ai/dsh-fs-sandbox').name = 'cordis:mydsh-filesystem'
  roster.find(row => row.id === 'credentials').config = {
    path: join(home, 'config/credentials.yaml'),
  }
  roster.find(row => row.id === 'agent-presets').config = { default: 'standard' }
  const nodeExecutable = process.env.MYDSH_NODE_EXECUTABLE ?? process.execPath
  const cliBridge = roster.find(row => row.id === 'mydsh-cli-bridge')
  if (cliBridge) {
    cliBridge.config = {
      nodeExecutable,
      mountExtraTools: async isolatedScope => {
        await installPluginTools(isolatedScope, {
          get manager() {
            return services.manager
          },
          get converter() {
            return services.converter
          },
        }).await()
      },
    }
  }
  roster.find(row => row.id === 'ptc-runtime').config = {
    launch: {
      kind: 'node-script',
      executable: nodeExecutable,
      bootstrapPath: join(
        runtimeDir,
        'node_modules/@deepseek-ai/dsh-ptc-runtime-node/lib/process-entry.js',
      ),
    },
  }
  return roster
}

function buildBuiltinInventory(roster, coreVersion) {
  const entriesById = new Map([...ctx.loader.entries()].map(entry => [entry.options.id, entry]))
  return roster.map(row => {
    const entry = entriesById.get(row.id)
    const enabled = Boolean(entry && !entry.disabled)
    const running = entry?.fiber?.state === FiberState.ACTIVE
    let status = 'waiting'
    if (!enabled) status = 'disabled'
    else if (running) status = 'active'
    return {
      id: `mydsh.${row.id}`,
      name: row.id,
      version: coreVersion,
      apiVersion: 1,
      source: 'builtin',
      enabled,
      running,
      status,
      directory: runtimeDir,
    }
  })
}

async function initializeRuntime() {
  const resolvedRgPath = await prepareEnvironment()
  hooks = installPluginResolution(runtimeDir, home)
  const patchPath = join(home, 'config/cordis.patch.yml')
  await installContextBuiltins(patchPath)
  const roster = await loadCoreRoster()
  const { baselineConfigs, overrides } = await applyPersistedConfigOverrides(roster, patchPath)
  await ctx
    .plugin(MydshConfigEditor, { documentPath: patchPath, baselineConfigs, overrides })
    .await()
  await ctx.loader.root.update(roster)
  await ctx.loader.await()
  if (stopping) throw new Error('核心启动已取消')

  const failed = [...ctx.loader.entries()].filter(entry => entry.fiber?.state === FiberState.FAILED)
  if (failed.length > 0) {
    throw new Error(`核心插件加载失败：${failed.map(entry => entry.options.id).join('、')}`)
  }
  const missing = REQUIRED_SERVICES.filter(key => !ctx.get(key))
  if (missing.length > 0) throw new Error(`运行核心未就绪：${missing.join('、')}`)

  // 自有桌面服务先登记 Typert 契约再装配，保证所有业务能力统一经由网关分发。
  const desktopConfig = {
    ripgrepPath: resolvedRgPath,
    dataDirectory: join(home, 'data'),
    workDirectory: join(home, 'work'),
  }
  await ctx
    .plugin({
      name: 'mydsh-desktop',
      inject: ['typert'],
      async apply(scope) {
        scope.typert.register(desktopContract)
        await scope.plugin(DesktopServices, desktopConfig).await()
      },
    })
    .await()

  const coreVersion = JSON.parse(await readFile(join(runtimeDir, 'package.json'), 'utf8')).version
  services = createMydshPluginServices(ctx, {
    home,
    subprocess: ctx.subprocess,
    nodeExecutable: process.env.MYDSH_NODE_EXECUTABLE ?? process.execPath,
    toolchainDirectory: runtimeDir,
    onChange: () => postParent({ type: 'plugins-changed' }),
    isBusy: () => (isRuntimeBusy() ? '有任务正在运行' : uiBusyReason),
    builtin: buildBuiltinInventory(roster, coreVersion),
  })
  await services.initialize()
  if (stopping) throw new Error('核心启动已取消')
  ready = true
  postParent({ type: 'ready', version: coreVersion })
}

/** 停止与异常退出共用同一收束点；单个子系统释放失败仍会继续清理其余资源。 */
function stopRuntime(exitCode = 0) {
  if (stopTask) return stopTask
  stopping = true
  ready = false
  for (const abort of requests.values()) abort.abort()
  for (const ack of acknowledgements.values()) ack()
  for (const reply of replies.values()) reply.cancel(new Error('运行核心正在停止'))
  replies.clear()
  stopTask = (async () => {
    let finalCode = exitCode
    await startup.catch(() => {})
    const settled = await Promise.allSettled([
      Promise.resolve().then(() => services?.dispose()),
      Promise.resolve().then(() => ctx.fiber.dispose()),
      ...activeTasks,
    ])
    try {
      hooks?.deregister()
    } catch {
      finalCode = 1
    }
    if (settled.some(result => result.status === 'rejected')) finalCode = 1
    postParent({ type: 'stopped' })
    process.exit(finalCode)
  })()
  return stopTask
}

parentPort.on('message', ({ data }) => handleParentMessage(data))
process.once('SIGTERM', () => void stopRuntime())
process.once('SIGINT', () => void stopRuntime())
const startup = initializeRuntime()
void startup.catch(error => {
  if (!stopping) postParent({ type: 'failed', error: formatFailure(error) })
  void stopRuntime(1)
})
