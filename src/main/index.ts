/**
 * Electron 主进程总入口与桌面应用生命周期装配器（运行在 Electron 主进程）：
 * 负责在 `app.whenReady()` 前声明特权协议并取得应用单实例锁，初始化运行核心监督器、
 * 桌面自动化系统、外观设置存储与主窗口，并在窗口关闭、系统注销或进程信号到达时执行有序释放。
 * 持有单实例窗口引用、验收超时定时器及核心运行时监督句柄，均随关闭信号统一回收。
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  app,
  BrowserWindow,
  nativeImage,
  protocol,
  type BrowserWindowConstructorOptions,
  type IpcMainInvokeEvent,
} from 'electron'
import { LEGACY_USER_DATA_DIRECTORIES, PRODUCT_NAME } from '../shared/product.ts'
import { createAutomationSystem } from './automation/automation-system.ts'
import { BROWSER_PREVIEW_SCHEME } from './browser/browser-preview.ts'
import { connectionSystem } from './connections/connection-system.ts'
import type { HostIpcController } from './host/host-ipc-controller.ts'
import { createHostStateOrchestrator } from './host/host-state-orchestrator.ts'
import { focusPrimaryWindow } from './lifecycle/app-lifecycle.ts'
import type { installWindowCloseGuard } from './lifecycle/window-close-guard.ts'
import { pickWorkspaceDirectory } from './runtime/directory-picker.ts'
import { PLUGIN_CUSTOM_SCHEME } from './runtime/plugin-controller.ts'
import { createRuntimeStreamCarrier } from './runtime/runtime-stream.ts'
import { MydshRuntimeSupervisor } from './runtime/runtime-supervisor.ts'
import type { installWindowNavigationGuards } from './security/window-navigation.ts'
import { DesktopSettingsStore, migrateLegacyDesktopSettings } from './settings/desktop-settings.ts'
import type { VerifyReport, VerifyStage } from './verification/desktop-verifier.ts'
import type { HostVerificationBridge } from './verification/host-verify-context.ts'
import {
  createStartupFailedVerifyReport,
  initializeProcessEnvironment,
  prepareVerifyBackgroundFixtures,
  VERIFY_TOTAL_TIMEOUT_MS,
  type VerifyEnvironment,
} from './verification/verify-environment.ts'
import {
  assemblePrimarySession,
  bindDidFinishLoadHandler,
  buildVerificationBridge,
  type MainSessionState,
} from './workspace/primary-session-assembler.ts'

// Electron 强制要求所有特权自定义协议在 app ready 前通过单次调用注册完毕。
protocol.registerSchemesAsPrivileged([PLUGIN_CUSTOM_SCHEME, BROWSER_PREVIEW_SCHEME])

const verifyEnv = initializeProcessEnvironment()

const MAIN_ASSETS = Object.freeze({
  preloadPath: fileURLToPath(new URL('../preload/index.cjs', import.meta.url)),
  rendererPath: fileURLToPath(new URL('../renderer/index.html', import.meta.url)),
  startupPath: fileURLToPath(new URL('../startup.html', import.meta.url)),
  appIconPath: fileURLToPath(new URL('../app-icon.png', import.meta.url)),
  devBundleDir: fileURLToPath(new URL('../mydsh-runtime/', import.meta.url)),
})
const RENDERER_URL = pathToFileURL(MAIN_ASSETS.rendererPath).href
const STARTUP_URL = pathToFileURL(MAIN_ASSETS.startupPath).href
const INTERNAL_HOST_ORIGIN = 'http://mydsh.internal/'
const STARTUP_WINDOW_WIDTH = 760
const STARTUP_WINDOW_HEIGHT = 480
const MAC_TRAFFIC_LIGHT_OFFSET = Object.freeze({ x: 18, y: 18 })

const processState: {
  primaryWindow: BrowserWindow | undefined
  pendingSecondInstance: boolean
  verificationStage: VerifyStage
} = {
  primaryWindow: undefined,
  pendingSecondInstance: false,
  verificationStage: 'initializing',
}

function updateVerificationStage(stage: VerifyStage): void {
  processState.verificationStage = stage
  if (verifyEnv.isVerifyMode) console.log(`desktop-shell-verify-stage: ${stage}`)
}

if (verifyEnv.isVerifyMode) updateVerificationStage('initializing')

function isTrustedRendererUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    return parsed.protocol === 'file:' && parsed.href === RENDERER_URL
  } catch {
    return false
  }
}

function assertTrustedRendererSender(event: IpcMainInvokeEvent, win: BrowserWindow): void {
  const fromMainRendererFrame =
    event.sender === win.webContents &&
    event.senderFrame !== null &&
    event.senderFrame === win.webContents.mainFrame &&
    isTrustedRendererUrl(event.senderFrame.url)
  if (!fromMainRendererFrame) {
    throw new Error('桌面请求不是来自受信任的本地 renderer')
  }
}

function createRuntimeInfrastructure(env: VerifyEnvironment) {
  const verifyHome = env.verifyHome
  const runtimeHome = env.runtimeHome
  const automationSystem = createAutomationSystem({
    settingsPath: join(runtimeHome, 'config', 'automation.json'),
    headless: env.isVerifyMode,
  })
  const bundleDirectory = app.isPackaged
    ? join(process.resourcesPath, 'mydsh-runtime')
    : MAIN_ASSETS.devBundleDir
  const supervisor = new MydshRuntimeSupervisor({
    bundleDirectory,
    mydshHome: runtimeHome,
    pickDirectory: signal => pickWorkspaceDirectory(processState.primaryWindow, signal),
    connectionSystem: (method, payload, signal) =>
      connectionSystem(method, payload, signal, processState.primaryWindow),
    automationSystem: (method, payload, signal) =>
      automationSystem.handleRuntimeCall(method, payload, signal),
    ...(verifyHome === undefined
      ? {}
      : {
          onSpawned: (child: { pid?: number }) => {
            if (child.pid === undefined) return
            writeFileSync(join(verifyHome, 'runtime.pid'), `${String(child.pid)}\n`, {
              mode: 0o600,
            })
          },
        }),
  })
  const runtimeCall = async (endpoint: string, args: Record<string, unknown>): Promise<unknown> => {
    const response = (await supervisor.call(endpoint, { args })) as {
      readonly ok: boolean
      readonly value?: unknown
      readonly error?: { readonly message: string }
    }
    if (!response.ok) throw new Error(response.error?.message ?? '运行核心操作失败')
    return response.value
  }
  return {
    runtimeHome,
    automationSystem,
    supervisor,
    runtimeStream: createRuntimeStreamCarrier(supervisor),
    runtimeCall,
  }
}

function initializeAppReadyResources(env: VerifyEnvironment): {
  readonly appIcon: Electron.NativeImage
  readonly settingsStore: DesktopSettingsStore
  readonly verifyBackgroundSource: string | undefined
} {
  app.setAboutPanelOptions({
    applicationName: env.displayName,
    applicationVersion: app.getVersion(),
  })
  if (env.shouldMigrateLegacySettings) {
    try {
      const legacyDirs = LEGACY_USER_DATA_DIRECTORIES.map(dir => join(env.appDataPath, dir))
      const migratedFrom = migrateLegacyDesktopSettings(app.getPath('userData'), legacyDirs)
      if (migratedFrom !== undefined) console.log('已迁移旧版桌面外观设置。')
    } catch (error) {
      console.warn('旧版桌面外观设置迁移失败，已保留原文件并使用当前设置：', error)
    }
  }
  const appIcon = nativeImage.createFromPath(MAIN_ASSETS.appIconPath)
  if (appIcon.isEmpty()) throw new Error('无法加载桌面应用图标')
  if (process.platform === 'darwin') {
    if (app.dock === undefined) throw new Error('无法访问 macOS Dock')
    app.dock.setIcon(appIcon)
  }
  return {
    appIcon,
    settingsStore: new DesktopSettingsStore(app.getPath('userData')),
    verifyBackgroundSource: prepareVerifyBackgroundFixtures(env),
  }
}

function buildPrimaryWindowOptions(
  appIcon: Electron.NativeImage,
  nativeTransparency: boolean,
  env: VerifyEnvironment,
): BrowserWindowConstructorOptions {
  const platformChrome: Partial<BrowserWindowConstructorOptions> =
    process.platform === 'darwin'
      ? {
          titleBarStyle: 'hiddenInset',
          // 让 12px 原生红绿灯居中落在 8px 外缘留白 + 32px 顶行内（垂直中线 24px、与胶囊四边均留 10px）。
          trafficLightPosition: { ...MAC_TRAFFIC_LIGHT_OFFSET },
        }
      : { frame: false, thickFrame: false, autoHideMenuBar: true }
  return {
    icon: appIcon,
    width: STARTUP_WINDOW_WIDTH,
    height: STARTUP_WINDOW_HEIGHT,
    minWidth: STARTUP_WINDOW_WIDTH,
    minHeight: STARTUP_WINDOW_HEIGHT,
    // 离屏后台验收在 Windows 1024×720 工作区 + 1.5x 缩放下禁用居中，避免启动小窗被自动压窄。
    ...(env.isVerifyBackground ? { x: 0, y: 0, center: false } : {}),
    show: false,
    resizable: false,
    title: env.displayName,
    ...platformChrome,
    roundedCorners: true,
    transparent: nativeTransparency,
    backgroundColor: nativeTransparency ? '#00000000' : '#151517',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      backgroundThrottling: !env.isVerifyBackground,
      offscreen: env.isVerifyBackground,
      preload: MAIN_ASSETS.preloadPath,
    },
  }
}

function createPrimaryWindow(
  appIcon: Electron.NativeImage,
  nativeTransparency: boolean,
  env: VerifyEnvironment,
): BrowserWindow {
  const win = new BrowserWindow(buildPrimaryWindowOptions(appIcon, nativeTransparency, env))
  if (process.platform === 'darwin') win.setWindowButtonVisibility(false)
  if (env.isVerifyMode) {
    win.webContents.on('console-message', event => {
      console.error(
        `renderer-console[${event.level}]: ${event.message} (${event.sourceId}:${String(event.lineNumber)})`,
      )
    })
    win.webContents.on('render-process-gone', (_event, details) => {
      console.error(`renderer-process-gone: ${details.reason} (${String(details.exitCode)})`)
    })
  }
  return win
}

function createEmptySessionState(): MainSessionState {
  return {
    quitting: false,
    exitCode: 0,
    revealed: false,
    workspaceOpened: false,
    currentHost: undefined,
    unsubscribeHostState: undefined,
    verifyReported: false,
    startupScreenVerified: false,
    verifyDeadlineTimer: undefined,
    shutdownPreparation: undefined,
  }
}

function createVerifyAndRevealControls(
  win: BrowserWindow,
  state: MainSessionState,
  session: ReturnType<typeof assemblePrimarySession>,
) {
  const reveal = (): void => {
    if (state.revealed || win.isDestroyed()) return
    state.revealed = true
    if (!verifyEnv.isVerifyBackground) win.show()
  }
  const finishVerify = (report: VerifyReport, code: number): void => {
    if (state.verifyReported) return
    state.verifyReported = true
    if (state.verifyDeadlineTimer !== undefined) clearTimeout(state.verifyDeadlineTimer)
    session.hostIpc.abortPendingExport()
    console.log(`desktop-shell-verify: ${JSON.stringify(report)}`)
    state.exitCode = code
    if (code === 0) win.close()
    else void session.shutdown(code)
  }
  if (verifyEnv.isVerifyMode && verifyEnv.verifyDeadline !== undefined) {
    const remainingMs = Math.max(1, verifyEnv.verifyDeadline - Date.now())
    state.verifyDeadlineTimer = setTimeout(() => {
      finishVerify(
        createStartupFailedVerifyReport(
          processState.verificationStage,
          new Error(`验收总时限超过 ${String(VERIFY_TOTAL_TIMEOUT_MS)}ms`),
          state.currentHost !== undefined,
        ),
        1,
      )
    }, remainingMs)
  }
  return { reveal, finishVerify }
}

function bindLifecycleAndQuitSignals(params: {
  readonly win: BrowserWindow
  readonly closeGuard: ReturnType<typeof installWindowCloseGuard>
  readonly hostIpc: HostIpcController
  readonly navigationGuards: ReturnType<typeof installWindowNavigationGuards>
  readonly getExitCode: () => number
  readonly shutdown: (code: number) => Promise<void>
}): void {
  const { win, closeGuard, hostIpc, navigationGuards, getExitCode, shutdown } = params
  if (verifyEnv.isVerifyMode) {
    process.on('uncaughtException', error => {
      console.error('desktop-shell-verify-uncaught:', error)
      void shutdown(1)
    })
  }
  win.on('closed', () => {
    hostIpc.abortPendingSearch()
    navigationGuards.disposePermissions()
    processState.primaryWindow = undefined
    void shutdown(getExitCode())
  })
  // Windows 系统注销或关机时绕过托盘常驻逻辑，立即走有序退出释放核心与句柄。
  if (process.platform === 'win32') {
    win.on('session-end', () => {
      closeGuard.setBypassTray(true)
      void shutdown(getExitCode())
    })
  }
  app.on('window-all-closed', () => {
    void shutdown(getExitCode())
  })
  app.on('before-quit', event => {
    if (closeGuard.handleBeforeQuit(event)) return
    event.preventDefault()
    void shutdown(getExitCode())
  })
  process.once('SIGINT', () => {
    void shutdown(130)
  })
  process.once('SIGTERM', () => {
    void shutdown(143)
  })
}

async function maybeVerifyStartupScreen(
  state: MainSessionState,
  createBridge: () => HostVerificationBridge,
): Promise<boolean> {
  if (!verifyEnv.isVerifyMode || verifyEnv.isVerifyInteractive) return true
  const { shouldVerifyStartupScreen } = await import('./verification/entry.ts')
  if (shouldVerifyStartupScreen(process.argv)) {
    const { verifyStartupScreen } = await import('./verification/startup-screen-verifier.ts')
    return verifyStartupScreen(createBridge())
  }
  state.startupScreenVerified = true
  updateVerificationStage('host')
  return true
}

function connectHostOrchestration(params: {
  readonly win: BrowserWindow
  readonly targetUrl: URL
  readonly nativeTransparency: boolean
  readonly infra: ReturnType<typeof createRuntimeInfrastructure>
  readonly settingsStore: DesktopSettingsStore
  readonly state: MainSessionState
  readonly session: ReturnType<typeof assemblePrimarySession>
}) {
  const { win, targetUrl, nativeTransparency, infra, settingsStore, state, session } = params
  const { reveal, finishVerify } = createVerifyAndRevealControls(win, state, session)
  const hostOrchestrator = createHostStateOrchestrator({
    win,
    targetUrl,
    startupPath: MAIN_ASSETS.startupPath,
    startupUrl: STARTUP_URL,
    rendererPath: MAIN_ASSETS.rendererPath,
    verifyEnv,
    supervisor: infra.supervisor,
    settingsStore,
    menu: session.menu,
    liveStreams: session.liveStreams,
    projectController: session.projectController,
    syncPluginBusy: session.hostIpc.syncPluginBusy,
    isQuitting: () => state.quitting,
    isWorkspaceOpened: () => state.workspaceOpened,
    isTrustedRendererPage: isTrustedRendererUrl,
    getVerificationStage: () => processState.verificationStage,
    setCurrentHost: host => {
      state.currentHost = host
    },
    reveal,
    finishVerify,
    shutdown: session.shutdown,
  })
  const createBridge = (): HostVerificationBridge =>
    buildVerificationBridge({
      win,
      targetUrl,
      startupUrl: STARTUP_URL,
      nativeTransparency,
      verifyEnv,
      supervisor: infra.supervisor,
      settingsStore,
      session,
      hostOrchestrator,
      runtimeCall: infra.runtimeCall,
      state,
      sameRendererPage: isTrustedRendererUrl,
      getStage: () => processState.verificationStage,
      setStage: updateVerificationStage,
      finishVerify,
    })
  return { reveal, hostOrchestrator, createBridge }
}

async function main(): Promise<void> {
  const targetUrl = new URL(INTERNAL_HOST_ORIGIN)
  updateVerificationStage('host')
  const infra = createRuntimeInfrastructure(verifyEnv)
  await app.whenReady()
  const { appIcon, settingsStore, verifyBackgroundSource } = initializeAppReadyResources(verifyEnv)
  const nativeTransparency = process.platform === 'darwin'
  const win = createPrimaryWindow(appIcon, nativeTransparency, verifyEnv)
  processState.primaryWindow = win
  if (processState.pendingSecondInstance && !verifyEnv.isVerifyBackground) {
    processState.pendingSecondInstance = false
    focusPrimaryWindow(processState.primaryWindow)
  }

  const state = createEmptySessionState()
  const session = assemblePrimarySession({
    win,
    appIcon,
    targetUrl,
    startupUrl: STARTUP_URL,
    rendererPath: MAIN_ASSETS.rendererPath,
    verifyEnv,
    ...infra,
    settingsStore,
    verifyBackgroundSource,
    state,
    sameRendererPage: isTrustedRendererUrl,
    assertTrustedSender: assertTrustedRendererSender,
  })
  const { reveal, hostOrchestrator, createBridge } = connectHostOrchestration({
    win,
    targetUrl,
    nativeTransparency,
    infra,
    settingsStore,
    state,
    session,
  })

  bindDidFinishLoadHandler({
    win,
    verifyEnv,
    session,
    state,
    sameRendererPage: isTrustedRendererUrl,
    reveal,
    createBridge,
  })
  bindLifecycleAndQuitSignals({
    win,
    closeGuard: session.closeGuard,
    hostIpc: session.hostIpc,
    navigationGuards: session.navigationGuards,
    getExitCode: () => state.exitCode,
    shutdown: session.shutdown,
  })

  await hostOrchestrator.loadStartup('initializing')
  reveal()
  if (!(await maybeVerifyStartupScreen(state, createBridge))) return
  state.unsubscribeHostState = infra.supervisor.subscribe(hostOrchestrator.queueHostState)
  void infra.supervisor.ensureReady().catch((error: unknown) => {
    if (state.quitting) return
    console.error('MyDSH 启动失败：', error)
    void session.shutdown(1)
  })
}

// 必须在创建窗口与准备核心运行时之前取得单实例锁，防止多实例并发竞争同一用户数据目录。
const hasSingleInstanceLock = app.requestSingleInstanceLock()
if (!hasSingleInstanceLock) {
  if (!verifyEnv.isVerifyMode) {
    console.warn(
      `检测到已有 ${verifyEnv.displayName} 实例正在运行，已请求聚焦现有窗口后退出。若屏幕上未显示窗口，旧实例可能仍在后台或隔离终端中运行，请先结束残留的 electron 进程后再试。`,
    )
  }
  app.quit()
} else {
  if (verifyEnv.isDevIsolated) {
    console.info(
      `[dev] 开发态已启用独立实例与数据目录，可与已安装的 ${PRODUCT_NAME} 并行运行（userData: ${verifyEnv.userDataDirectory}，MYDSH_HOME: ${verifyEnv.runtimeHome}）。`,
    )
  }
  app.on('second-instance', () => {
    if (verifyEnv.isVerifyBackground) return
    if (!focusPrimaryWindow(processState.primaryWindow)) {
      processState.pendingSecondInstance = true
    }
  })
  app.on('activate', () => {
    if (verifyEnv.isVerifyBackground) return
    focusPrimaryWindow(processState.primaryWindow)
  })
  void main().catch((error: unknown) => {
    console.error(`${verifyEnv.displayName} 启动失败：`, error)
    app.exit(1)
  })
}
