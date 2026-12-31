/**
 * 官方插件真实转换端到端验收入口：在隔离临时目录内通过 Electron `utilityProcess` 与隐藏
 * `BrowserWindow` 验收模型转换、编译校验、插件安装、共享 SDK 渲染与卸载清理。
 * 显式传入 `--use-dsh-model` 才读取本机模型凭据，`--check-setup` 仅离线验证装配链路；
 * 所有临时目录、子进程与 IPC 处理器在 finally 中统一回收。
 */
/* oxlint-disable unicorn/require-post-message-target-origin -- Electron ParentPort 不使用浏览器 targetOrigin。 */
import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildRendererHarnessSource,
  buildSetupFrontendFixture,
  computeSourceDigest,
  CONVERSION_BUDGET,
  PLUGIN_ID,
  resolveConversionModelConfig,
  runConversionWorker,
  SESSION_ID,
} from './plugin-conversion-harness.mjs'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const REPO_ROOT = resolve(dirname(SCRIPT_PATH), '..')
const RUNTIME_PAYLOAD =
  process.env.MYDSH_VERIFICATION_RUNTIME ?? join(REPO_ROOT, 'lib/mydsh-runtime/runtime.asar')
const localRequire = createRequire(join(REPO_ROOT, 'package.json'))

async function buildRendererHarnessBundle(home) {
  const { build } = localRequire('esbuild')
  const outfile = join(home, 'harness.js')
  // 在调用真实模型前先行编译前端验收容器，尽早暴露本地装配错误。
  await build({
    stdin: {
      contents: buildRendererHarnessSource({ id: PLUGIN_ID }),
      resolveDir: REPO_ROOT,
      loader: 'ts',
    },
    bundle: true,
    platform: 'browser',
    format: 'iife',
    outfile,
    jsx: 'automatic',
    alias: {
      '@umijs/max': join(REPO_ROOT, 'src/renderer/src/.umi-production/plugin-model/index.tsx'),
    },
    logLevel: 'silent',
  })
}

async function stageIsolatedRuntime(home) {
  const isAsar = RUNTIME_PAYLOAD.toLowerCase().endsWith('.asar')
  const isolatedBundle = join(home, 'runtime')
  await cp(isAsar ? dirname(RUNTIME_PAYLOAD) : RUNTIME_PAYLOAD, isolatedBundle, { recursive: true })
  return isAsar ? join(isolatedBundle, 'runtime.asar') : isolatedBundle
}

function awaitWorkerCompletion({ child, initPayload, remotePending, redact }) {
  return new Promise((resolveDone, rejectFail) => {
    const timer = setTimeout(
      () => rejectFail(new Error('真实模型转换超过六分钟预算')),
      CONVERSION_BUDGET.milliseconds,
    )
    child.once('exit', code => {
      clearTimeout(timer)
      rejectFail(new Error(`验收运行时提前退出：${code}`))
    })
    child.on('message', message => {
      if (message.type === 'boot') {
        child.postMessage({ type: 'init', ...initPayload })
        return
      }
      if (message.type === 'progress') {
        console.log(redact(message.message))
        return
      }
      if (message.type === 'failed') {
        clearTimeout(timer)
        rejectFail(new Error(redact(message.error)))
        return
      }
      if (message.type === 'installed' || message.type === 'setup-ready') {
        clearTimeout(timer)
        resolveDone(message)
        return
      }
      if (message.type === 'remote-result') {
        const pending = remotePending.get(message.id)
        remotePending.delete(message.id)
        if (message.error) pending?.reject(new Error(redact(message.error)))
        else pending?.resolve(message.value)
      }
    })
  })
}

function registerConversionIpcHandlers({
  ipcMain,
  getWindow,
  child,
  remotePending,
  rendererCalls,
}) {
  let serial = 0
  const assertTrustedRenderer = event => {
    const win = getWindow()
    assert(
      event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame,
      '拒绝其他页面调用',
    )
  }

  ipcMain.handle('mydsh-conversion-remote', (event, endpoint, args, callId) => {
    assertTrustedRenderer(event)
    assert(
      endpoint === 'workspaceFiles/list' && args.workspaceFileScopeId === SESSION_ID,
      '只允许验收会话的文件读取',
    )
    assert(
      callId === undefined ||
        (typeof callId === 'string' &&
          /^[1-9][0-9]{0,11}$/.test(callId) &&
          !rendererCalls.has(callId)),
      '调用标识无效',
    )
    serial += 1
    const id = `remote-${serial}`
    if (callId !== undefined) rendererCalls.set(callId, id)
    return new Promise((resolveCall, rejectCall) => {
      remotePending.set(id, { resolve: resolveCall, reject: rejectCall })
      child.postMessage({ type: 'remote', id, endpoint, args })
    }).finally(() => {
      if (callId !== undefined) rendererCalls.delete(callId)
    })
  })

  ipcMain.handle('mydsh-conversion-cancel', (event, callId) => {
    assertTrustedRenderer(event)
    const id = rendererCalls.get(callId)
    if (id) child.postMessage({ type: 'cancel-remote', id })
  })

  return () => serial
}

async function verifyFrontendInWindow({ BrowserWindow, home, frontendCode, redact }) {
  const preload = join(home, 'preload.cjs')
  await writeFile(
    preload,
    `const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('dshDesktop',{version:12,remote:{call:(endpoint,args,id)=>ipcRenderer.invoke('mydsh-conversion-remote',endpoint,args,id),cancelCall:id=>ipcRenderer.invoke('mydsh-conversion-cancel',id)}});`,
  )
  const html = join(home, 'harness.html')
  await writeFile(
    html,
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>MyDSH 插件隔离验收</title><body><script src="harness.js"></script></body></html>',
  )
  const win = new BrowserWindow({
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, preload },
  })
  win.webContents.on('console-message', event => {
    if (event.level === 'error') console.error(redact(`Renderer：${event.message}`))
  })
  return {
    win,
    async runVerification() {
      await win.loadFile(html)
      await win.webContents.executeJavaScript(frontendCode)
      return win.webContents.executeJavaScript(
        `Promise.resolve().then(()=>globalThis.verifyConvertedPlugin(${JSON.stringify(SESSION_ID)})).catch(error=>({verificationError:error.stack||error.message}))`,
      )
    },
  }
}

function stopWorkerGracefully(child, timeoutMs) {
  return new Promise(resolveExit => {
    const timer = setTimeout(resolveExit, timeoutMs)
    child.once('exit', () => {
      clearTimeout(timer)
      resolveExit()
    })
    child.postMessage({ type: 'stop' })
  })
}

function forkConversionWorker({ utilityProcess, home, isolatedPayload, modelConfig }) {
  const child = utilityProcess.fork(SCRIPT_PATH, [], {
    cwd: home,
    stdio: 'pipe',
    serviceName: 'MyDSH 插件真实转换验收',
    env: {
      PATH: '/usr/bin:/bin',
      HOME: home,
      TMPDIR: tmpdir(),
      MYDSH_HOME: home,
      MYDSH_VERIFICATION_RUNTIME: isolatedPayload,
      MYDSH_NODE_EXECUTABLE: process.execPath,
      DSH_TELEMETRY_DISABLED: '1',
      ...(modelConfig.secret ? { [modelConfig.apiKeyEnv]: modelConfig.secret } : {}),
    },
  })
  // 屏蔽底层网络库任意标准输出，防止诊断日志意外打印认证头。
  child.stdout.on('data', () => {})
  child.stderr.on('data', () => {})
  return child
}

async function verifySetupModeRemoteList(child, remotePending) {
  const listing = await new Promise((resolveCall, rejectCall) => {
    remotePending.set('setup-list', { resolve: resolveCall, reject: rejectCall })
    child.postMessage({
      type: 'remote',
      id: 'setup-list',
      endpoint: 'workspaceFiles/list',
      args: { workspaceFileScopeId: SESSION_ID, path: '.' },
    })
  })
  assert(
    listing.entries.some(entry => entry.name === '验收文件.txt'),
    '隔离会话的真实文件 Remote 未通过',
  )
  console.log(
    '转换验收器装配、核心服务、共享 SDK 构建及真实文件 Remote 通过；继续用明确的本地夹具检查 React 挂载。',
  )
}

async function assertConversionOutcome({
  result,
  getSerial,
  remotePending,
  rendererCalls,
  source,
  originalDigest,
  setupOnly,
}) {
  assert(!result.verificationError, result.verificationError)
  assert(
    result.mounted > 0 &&
      result.released === 0 &&
      result.fileFound &&
      result.rendered &&
      result.cleaned &&
      getSerial() >= 2,
    '实际组件渲染、文件调用或插件卸载清理没有通过',
  )
  assert.equal(remotePending.size, 0, '卸载后仍有未结束的 Remote 调用')
  assert.equal(rendererCalls.size, 0, '卸载后仍有未释放的调用编号')
  assert.equal(await computeSourceDigest(source), originalDigest, '验收改变了官方插件原始源码')
  console.log(
    setupOnly
      ? '无模型装配检查通过：本地夹具实际挂载 React 模式、渲染真实文件名并卸载释放；未读取用户配置/凭据，未调用模型，不代表官方插件已由 AI 转换。'
      : '实际 Renderer 模式组件、共享 SDK、workspaceFiles Remote、文件名渲染及卸载清理通过；官方源码保持不变。',
  )
}

async function resolveLaunchContext() {
  const setupOnly = process.argv.includes('--check-setup')
  if (!setupOnly && !process.argv.includes('--use-dsh-model')) {
    throw new Error(
      '真实模型验收需要显式传入 --use-dsh-model，确认只为本次隔离验收读取已有 DSH 模型配置与凭据。',
    )
  }
  const sourceArg = process.argv.find(value => value.startsWith('--source='))?.slice(9)
  const source = await realpath(
    sourceArg ?? join(REPO_ROOT, '../deepseek-harness/packages/client/ui-sidebar-files'),
  )
  const originalDigest = await computeSourceDigest(source)
  const modelConfig = await resolveConversionModelConfig({ repository: REPO_ROOT, setupOnly })
  return { setupOnly, source, originalDigest, modelConfig }
}

async function main() {
  const { app, utilityProcess, BrowserWindow, ipcMain } = await import('electron')
  const { setupOnly, source, originalDigest, modelConfig } = await resolveLaunchContext()
  const home = await mkdtemp(join(tmpdir(), 'mydsh-plugin-conversion-'))
  const remotePending = new Map()
  const rendererCalls = new Map()
  let child
  let win
  let exitCode = 0

  app.setPath('userData', join(home, 'electron'))
  // 隐藏验收窗关闭后仍须执行 Runtime 与临时目录清理，最后由本脚本统一调用 app.exit。
  app.on('window-all-closed', () => {})
  try {
    await app.whenReady()
    await mkdir(join(home, 'project'), { recursive: true })
    await writeFile(join(home, 'project/验收文件.txt'), 'MyDSH 文件侧栏真实服务验收\n')
    await buildRendererHarnessBundle(home)

    const isolatedPayload = await stageIsolatedRuntime(home)
    child = forkConversionWorker({ utilityProcess, home, isolatedPayload, modelConfig })
    const installed = await awaitWorkerCompletion({
      child,
      remotePending,
      redact: modelConfig.redact,
      initPayload: {
        source,
        provider: modelConfig.provider,
        providerId: modelConfig.providerId,
        model: modelConfig.modelId,
        setupOnly,
        reasoningEffort: modelConfig.reasoningEffort,
      },
    })

    if (setupOnly) await verifySetupModeRemoteList(child, remotePending)
    else {
      console.log(
        `真实 Agent 转换完成：${installed.requests} 次模型请求，${installed.tokens} token；审批已记录。`,
      )
    }

    const getSerial = registerConversionIpcHandlers({
      ipcMain,
      getWindow: () => win,
      child,
      remotePending,
      rendererCalls,
    })
    const frontendCode = setupOnly
      ? buildSetupFrontendFixture()
      : await readFile(join(installed.plugin.directory, installed.plugin.frontend), 'utf8')
    const harness = await verifyFrontendInWindow({
      BrowserWindow,
      home,
      frontendCode,
      redact: modelConfig.redact,
    })
    win = harness.win
    const result = await harness.runVerification()

    await assertConversionOutcome({
      result,
      getSerial,
      remotePending,
      rendererCalls,
      source,
      originalDigest,
      setupOnly,
    })
    await stopWorkerGracefully(child, 10_000)
  } catch (error) {
    console.error(modelConfig.redact(error instanceof Error ? error.message : error))
    exitCode = 1
  } finally {
    ipcMain.removeHandler('mydsh-conversion-remote')
    ipcMain.removeHandler('mydsh-conversion-cancel')
    win?.destroy()
    // 先通知工作进程释放子进程组，再兜底强杀，防止构建器残留为孤儿进程。
    if (child?.pid) await stopWorkerGracefully(child, 5_000)
    child?.kill()
    await rm(home, { recursive: true, force: true })
    app.exit(exitCode)
  }
}

if (process.parentPort) {
  await runConversionWorker(RUNTIME_PAYLOAD)
} else {
  void main().catch(async error => {
    console.error(error instanceof Error ? error.message : '插件转换验收启动失败')
    const { app } = await import('electron')
    app.exit(1)
  })
}
