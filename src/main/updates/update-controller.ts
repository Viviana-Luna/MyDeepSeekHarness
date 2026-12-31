/**
 * 主进程应用更新控制器：管理后台静默检查、手动检查、流式下载、校验、安装启动与 IPC 状态广播。
 * 运行在 Electron 主进程；拥有启动延迟定时器、在途网络请求 AbortController 与 IPC 处理器，
 * 应用退出或窗口销毁时由 `dispose()` 统一中止并注销。
 */

import { spawn } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  app,
  dialog,
  ipcMain,
  net,
  shell,
  type BrowserWindow,
  type IpcMainInvokeEvent,
} from 'electron'
import {
  DESKTOP_UPDATES_CHANNELS,
  type DesktopUpdateDownloadProgress,
  type DesktopUpdateInfo,
  type DesktopUpdateState,
  type DesktopUpdateStatus,
} from '../../shared/updates.ts'
import { createElectronNetFetch } from './electron-net-fetch.ts'
import { checkForProjectUpdate, isSupportedUpdateTarget } from './github-updates.ts'
import { downloadProjectUpdate, verifyRegularFileSha256 } from './update-downloader.ts'

const STARTUP_CHECK_DELAY_MS = 4_000

const UPDATE_IPC_CHANNELS = [
  DESKTOP_UPDATES_CHANNELS.read,
  DESKTOP_UPDATES_CHANNELS.check,
  DESKTOP_UPDATES_CHANNELS.download,
  DESKTOP_UPDATES_CHANNELS.cancelDownload,
  DESKTOP_UPDATES_CHANNELS.install,
  DESKTOP_UPDATES_CHANNELS.openExternal,
  DESKTOP_UPDATES_CHANNELS.dismiss,
] as const

/** 安装主进程更新控制器所需的运行时依赖与可注入测试桩。 */
export interface UpdateControllerOptions {
  readonly window: BrowserWindow
  readonly runtimeHome: string
  readonly isVerifyMode: boolean
  readonly isQuitting: () => boolean
  readonly isDocumentEdited: () => boolean
  readonly prepareBeforeInstall?: () => Promise<void>
  readonly recoverAfterInstallFailure?: () => Promise<void>
  readonly requestShutdown: () => Promise<void>
  readonly assertSender: (event: IpcMainInvokeEvent) => void
  readonly isTrustedRendererPage: (url: string) => boolean
  readonly currentVersion?: string
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly startupDelayMs?: number
  readonly checkForUpdate?: typeof checkForProjectUpdate
  readonly downloadUpdate?: typeof downloadProjectUpdate
  readonly openExternal?: (url: string) => Promise<void>
  readonly openPath?: (path: string) => Promise<string>
  readonly spawnInstaller?: (installerPath: string) => Promise<void>
  readonly showMessageBox?: (
    window: BrowserWindow,
    options: Electron.MessageBoxOptions,
  ) => Promise<Electron.MessageBoxReturnValue>
}

/** 主进程更新控制器公开接口。 */
export interface DesktopUpdateController {
  read(): DesktopUpdateState
  check(options?: { readonly silent?: boolean }): Promise<DesktopUpdateState>
  checkFromMenu(): void
  scheduleStartupCheck(): void
  subscribeChecking(listener: (checking: boolean) => void): () => void
  dispose(): void
}

interface InternalUpdateState {
  currentVersion: string
  platform: NodeJS.Platform
  supported: boolean
  status: DesktopUpdateStatus
  available: DesktopUpdateInfo | null
  progress: DesktopUpdateDownloadProgress | null
  downloadedPath: string | null
  downloadedFileName: string | null
  downloadedSha256: string | null
  installerOpened: boolean
  dismissedVersion: string | null
  error: string | null
  checkedAt: number | null
}

interface ControllerRuntime {
  readonly options: UpdateControllerOptions
  readonly state: InternalUpdateState
  readonly arch: string
  readonly checkForUpdate: typeof checkForProjectUpdate
  readonly downloadUpdate: typeof downloadProjectUpdate
  readonly defaultFetch: typeof fetch
  readonly openExternal: (url: string) => Promise<void>
  readonly openPath: (path: string) => Promise<string>
  readonly spawnInstaller: (installerPath: string) => Promise<void>
  readonly showMessageBox: NonNullable<UpdateControllerOptions['showMessageBox']>
  readonly checkingListeners: Set<(checking: boolean) => void>
  disposed: boolean
  startupScheduled: boolean
  startupTimer: NodeJS.Timeout | undefined
  activeCheckController: AbortController | undefined
  activeCheckPromise: Promise<DesktopUpdateState> | undefined
  activeDownloadController: AbortController | undefined
}

function toPublicState(state: InternalUpdateState): DesktopUpdateState {
  return {
    currentVersion: state.currentVersion,
    platform: state.platform,
    supported: state.supported,
    status: state.status,
    available: state.available,
    progress: state.progress,
    downloadedFileName: state.downloadedFileName,
    installerOpened: state.installerOpened,
    dismissedVersion: state.dismissedVersion,
    error: state.error,
    checkedAt: state.checkedAt,
  }
}

async function defaultSpawnInstaller(installerPath: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(installerPath, [], {
      detached: true,
      stdio: 'ignore',
    })
    const onError = (error: Error) => {
      child.off('spawn', onSpawn)
      reject(error)
    }
    const onSpawn = () => {
      child.off('error', onError)
      child.unref()
      resolve()
    }
    child.once('error', onError)
    child.once('spawn', onSpawn)
  })
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) return true
  return error instanceof Error && error.name === 'AbortError'
}

function errorMessageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim() !== '' ? error.message : fallback
}

function focusWindowForUpdate(window: BrowserWindow): void {
  if (window.isDestroyed()) return
  if (window.isMinimized()) window.restore()
  if (!window.isVisible()) window.show()
  window.focus()
}

function isBusyTransferring(status: DesktopUpdateStatus): boolean {
  return status === 'downloading' || status === 'verifying' || status === 'installing'
}

function notifyChecking(runtime: ControllerRuntime): void {
  const checking = runtime.activeCheckController !== undefined
  for (const listener of runtime.checkingListeners) listener(checking)
}

function publishState(runtime: ControllerRuntime): void {
  const { window, isQuitting, isTrustedRendererPage } = runtime.options
  if (
    runtime.disposed ||
    isQuitting() ||
    window.isDestroyed() ||
    window.webContents.isDestroyed() ||
    !isTrustedRendererPage(window.webContents.getURL())
  ) {
    return
  }
  window.webContents.send(DESKTOP_UPDATES_CHANNELS.changed, toPublicState(runtime.state))
}

function applyCheckResult(
  state: InternalUpdateState,
  found: DesktopUpdateInfo | undefined,
  silent: boolean,
): void {
  state.checkedAt = Date.now()
  state.error = null
  if (found === undefined) {
    state.status = 'up-to-date'
    state.available = null
    state.downloadedPath = null
    state.downloadedFileName = null
    state.downloadedSha256 = null
    state.installerOpened = false
    state.progress = null
    return
  }
  const sameVersionReady =
    state.available?.version === found.version &&
    state.downloadedPath !== null &&
    state.status === 'ready'
  if (!sameVersionReady) {
    state.downloadedPath = null
    state.downloadedFileName = null
    state.downloadedSha256 = null
    state.installerOpened = false
    state.progress = null
    state.status = 'available'
  }
  if (!silent || state.available?.version !== found.version) {
    state.dismissedVersion = null
  }
  state.available = found
}

function resolveDefaultFetch(): typeof fetch {
  if (typeof net?.request === 'function') {
    return createElectronNetFetch(requestOptions => net.request(requestOptions))
  }
  if (typeof net?.fetch === 'function') {
    return (input, init) => net.fetch(input as string | Request, init) as Promise<Response>
  }
  return fetch
}

async function runCheckRequest(
  runtime: ControllerRuntime,
  controller: AbortController,
  silent: boolean,
  previousState: { status: DesktopUpdateStatus; error: string | null },
): Promise<DesktopUpdateState> {
  const { state, options } = runtime
  try {
    const found = await runtime.checkForUpdate({
      currentVersion: state.currentVersion,
      platform: state.platform,
      arch: runtime.arch,
      fetchImpl: runtime.defaultFetch,
      signal: controller.signal,
    })
    if (runtime.disposed || options.isQuitting() || controller.signal.aborted) {
      return toPublicState(state)
    }
    applyCheckResult(state, found, silent)
    publishState(runtime)
    return toPublicState(state)
  } catch (error) {
    if (
      runtime.disposed ||
      options.isQuitting() ||
      isAbortError(error, controller.signal) ||
      silent
    ) {
      state.status = previousState.status
      state.error = previousState.error
      return toPublicState(state)
    }
    state.status = 'error'
    state.error = errorMessageOf(error, '暂时无法检查或下载更新，请稍后重试。')
    publishState(runtime)
    throw error
  } finally {
    if (runtime.activeCheckController === controller) {
      runtime.activeCheckController = undefined
      runtime.activeCheckPromise = undefined
      notifyChecking(runtime)
    }
  }
}

async function performCheck(
  runtime: ControllerRuntime,
  silent: boolean,
): Promise<DesktopUpdateState> {
  const { state, options } = runtime
  if (runtime.disposed || options.isQuitting()) return toPublicState(state)
  if (options.isVerifyMode) {
    if (silent) return toPublicState(state)
    throw new Error('验收模式不会连接公开更新服务。')
  }
  if (!state.supported) {
    if (!silent) {
      state.status = 'up-to-date'
      state.checkedAt = Date.now()
      state.error = null
      publishState(runtime)
    }
    return toPublicState(state)
  }
  if (isBusyTransferring(state.status) || state.status === 'ready') return toPublicState(state)
  if (runtime.activeCheckPromise !== undefined) return runtime.activeCheckPromise

  const controller = new AbortController()
  runtime.activeCheckController = controller
  const previousState = { status: state.status, error: state.error }
  if (!silent) {
    state.status = 'checking'
    state.error = null
    publishState(runtime)
  }
  notifyChecking(runtime)
  const run = runCheckRequest(runtime, controller, silent, previousState)
  runtime.activeCheckPromise = run
  return run
}

async function startDownload(runtime: ControllerRuntime): Promise<DesktopUpdateState> {
  const { state, options } = runtime
  if (runtime.disposed || options.isQuitting()) return toPublicState(state)
  if (state.available === null) throw new Error('当前没有可下载的更新版本。')
  if (isBusyTransferring(state.status)) return toPublicState(state)

  const target = state.available
  const controller = new AbortController()
  runtime.activeDownloadController = controller
  state.status = 'downloading'
  state.error = null
  state.installerOpened = false
  state.dismissedVersion = null
  state.progress = { receivedBytes: 0, totalBytes: target.assetSize }
  publishState(runtime)

  try {
    const downloaded = await runtime.downloadUpdate({
      update: target,
      destinationDirectory: join(options.runtimeHome, 'cache', 'updates'),
      fetchImpl: runtime.defaultFetch,
      signal: controller.signal,
      onPhase: phase => {
        if (runtime.disposed || controller.signal.aborted) return
        state.status = phase
        publishState(runtime)
      },
      onProgress: progress => {
        if (runtime.disposed || controller.signal.aborted) return
        state.progress = progress
        publishState(runtime)
      },
    })
    if (runtime.disposed || options.isQuitting() || controller.signal.aborted) {
      return toPublicState(state)
    }
    state.status = 'ready'
    state.downloadedPath = downloaded.filePath
    state.downloadedFileName = downloaded.fileName
    state.downloadedSha256 = downloaded.sha256 ?? null
    state.dismissedVersion = null
    state.progress = { receivedBytes: downloaded.totalBytes, totalBytes: downloaded.totalBytes }
    state.error = null
    publishState(runtime)
    return toPublicState(state)
  } catch (error) {
    if (isAbortError(error, controller.signal)) {
      state.status = state.available === null ? 'idle' : 'available'
      state.progress = null
      state.error = null
      publishState(runtime)
      return toPublicState(state)
    }
    state.status = 'error'
    state.progress = null
    state.error = errorMessageOf(error, '下载更新安装包失败，请稍后重试。')
    publishState(runtime)
    throw error
  } finally {
    if (runtime.activeDownloadController === controller) {
      runtime.activeDownloadController = undefined
    }
  }
}

async function assertDownloadedInstallerExists(runtime: ControllerRuntime): Promise<string> {
  const { state } = runtime
  if (state.status !== 'ready' || state.downloadedPath === null || state.available === null) {
    throw new Error('更新安装包尚未准备就绪。')
  }
  try {
    if (state.downloadedSha256 !== null) {
      await verifyRegularFileSha256(
        state.downloadedPath,
        state.downloadedSha256,
        state.available.assetSize,
      )
    } else {
      const fileInfo = await lstat(state.downloadedPath)
      if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) throw new Error('missing')
    }
    return state.downloadedPath
  } catch {
    state.status = 'available'
    state.downloadedPath = null
    state.downloadedFileName = null
    state.downloadedSha256 = null
    state.installerOpened = false
    state.error = '本地更新安装包校验失败或已失效，请重新下载。'
    publishState(runtime)
    throw new Error(state.error)
  }
}

async function installReadyUpdate(runtime: ControllerRuntime): Promise<DesktopUpdateState> {
  const { state, options } = runtime
  if (runtime.disposed || options.isQuitting()) return toPublicState(state)
  const installerPath = await assertDownloadedInstallerExists(runtime)

  if (state.platform === 'win32') {
    if (options.isDocumentEdited()) {
      throw new Error('存在未保存的文件更改，请先保存后再安装更新。')
    }
    state.status = 'installing'
    state.error = null
    publishState(runtime)
    try {
      // 先释放后台运行核心与 runtime.asar 文件句柄，再拉起 NSIS 安装程序，避免覆盖安装遇文件占用。
      await options.prepareBeforeInstall?.()
      await runtime.spawnInstaller(installerPath)
    } catch (error) {
      await options.recoverAfterInstallFailure?.().catch(() => undefined)
      state.status = 'error'
      state.error = errorMessageOf(error, '无法启动安装程序，请手动运行安装包或改用浏览器下载。')
      publishState(runtime)
      throw new Error(state.error, { cause: error })
    }
    await options.requestShutdown()
    return toPublicState(state)
  }

  state.status = 'installing'
  state.error = null
  publishState(runtime)
  const openError = await runtime.openPath(installerPath)
  if (openError !== '') {
    state.status = 'error'
    state.error = `无法打开安装包：${openError}`
    publishState(runtime)
    throw new Error(state.error)
  }
  state.status = 'ready'
  state.installerOpened = true
  state.error = null
  publishState(runtime)
  return toPublicState(state)
}

function cancelActiveDownload(runtime: ControllerRuntime): DesktopUpdateState {
  const { state } = runtime
  if (runtime.activeDownloadController !== undefined) {
    runtime.activeDownloadController.abort()
  } else if (state.status === 'downloading' || state.status === 'verifying') {
    state.status = state.available === null ? 'idle' : 'available'
    state.progress = null
    state.error = null
    publishState(runtime)
  }
  return toPublicState(state)
}

function registerUpdateIpcHandlers(runtime: ControllerRuntime): void {
  const assertZeroArgRequest = (event: IpcMainInvokeEvent, args: unknown[]): void => {
    runtime.options.assertSender(event)
    if (args.length !== 0) throw new Error('更新请求不能携带多余参数')
  }
  for (const channel of UPDATE_IPC_CHANNELS) ipcMain.removeHandler(channel)

  ipcMain.handle(DESKTOP_UPDATES_CHANNELS.read, (event, ...args: unknown[]) => {
    assertZeroArgRequest(event, args)
    return toPublicState(runtime.state)
  })
  ipcMain.handle(DESKTOP_UPDATES_CHANNELS.check, async (event, ...args: unknown[]) => {
    assertZeroArgRequest(event, args)
    return performCheck(runtime, false)
  })
  ipcMain.handle(DESKTOP_UPDATES_CHANNELS.download, async (event, ...args: unknown[]) => {
    assertZeroArgRequest(event, args)
    return startDownload(runtime)
  })
  ipcMain.handle(DESKTOP_UPDATES_CHANNELS.cancelDownload, (event, ...args: unknown[]) => {
    assertZeroArgRequest(event, args)
    return cancelActiveDownload(runtime)
  })
  ipcMain.handle(DESKTOP_UPDATES_CHANNELS.install, async (event, ...args: unknown[]) => {
    assertZeroArgRequest(event, args)
    return installReadyUpdate(runtime)
  })
  ipcMain.handle(DESKTOP_UPDATES_CHANNELS.openExternal, async (event, ...args: unknown[]) => {
    assertZeroArgRequest(event, args)
    if (runtime.state.available === null) throw new Error('当前没有可下载的更新版本。')
    await runtime.openExternal(runtime.state.available.downloadUrl)
  })
  ipcMain.handle(DESKTOP_UPDATES_CHANNELS.dismiss, (event, ...args: unknown[]) => {
    assertZeroArgRequest(event, args)
    if (runtime.state.available !== null) {
      runtime.state.dismissedVersion = runtime.state.available.version
      publishState(runtime)
    }
    return toPublicState(runtime.state)
  })
}

function triggerMenuCheck(runtime: ControllerRuntime): void {
  const { window, isQuitting } = runtime.options
  if (runtime.disposed || isQuitting() || window.isDestroyed()) return
  if (isBusyTransferring(runtime.state.status) || runtime.state.status === 'ready') {
    if (runtime.state.status === 'ready') runtime.state.dismissedVersion = null
    focusWindowForUpdate(window)
    publishState(runtime)
    return
  }
  void (async () => {
    try {
      const snapshot = await performCheck(runtime, false)
      if (runtime.disposed || isQuitting() || window.isDestroyed()) return
      if (snapshot.available !== null) {
        runtime.state.dismissedVersion = null
        publishState(runtime)
        focusWindowForUpdate(window)
        return
      }
      await runtime.showMessageBox(window, {
        type: 'info',
        title: 'MyDSH 更新',
        message: '已经是最新版本',
        detail: `当前版本为 ${snapshot.currentVersion}。`,
        buttons: ['好'],
      })
    } catch (error) {
      if (runtime.disposed || isQuitting() || window.isDestroyed()) return
      await runtime.showMessageBox(window, {
        type: 'warning',
        title: 'MyDSH 更新',
        message: '暂时无法检查或下载更新',
        detail: errorMessageOf(error, '请稍后重试。'),
        buttons: ['好'],
      })
    }
  })().catch((error: unknown) => {
    console.warn('显示 MyDSH 更新提示失败：', error)
  })
}

function disposeRuntime(runtime: ControllerRuntime): void {
  if (runtime.disposed) return
  runtime.disposed = true
  if (runtime.startupTimer !== undefined) {
    clearTimeout(runtime.startupTimer)
    runtime.startupTimer = undefined
  }
  runtime.activeCheckController?.abort()
  runtime.activeCheckController = undefined
  runtime.activeCheckPromise = undefined
  runtime.activeDownloadController?.abort()
  runtime.activeDownloadController = undefined
  runtime.checkingListeners.clear()
  for (const channel of UPDATE_IPC_CHANNELS) ipcMain.removeHandler(channel)
}

/** 安装并激活应用更新控制器，负责注册受控 IPC 与协调检查、下载和安装生命周期。 */
export function installUpdateController(options: UpdateControllerOptions): DesktopUpdateController {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const startupDelayMs = options.startupDelayMs ?? STARTUP_CHECK_DELAY_MS
  const runtime: ControllerRuntime = {
    options,
    arch,
    checkForUpdate: options.checkForUpdate ?? checkForProjectUpdate,
    downloadUpdate: options.downloadUpdate ?? downloadProjectUpdate,
    defaultFetch: resolveDefaultFetch(),
    openExternal: options.openExternal ?? (url => shell.openExternal(url)),
    openPath: options.openPath ?? (filePath => shell.openPath(filePath)),
    spawnInstaller: options.spawnInstaller ?? defaultSpawnInstaller,
    showMessageBox:
      options.showMessageBox ??
      ((win, messageOptions) => dialog.showMessageBox(win, messageOptions)),
    checkingListeners: new Set(),
    disposed: false,
    startupScheduled: false,
    startupTimer: undefined,
    activeCheckController: undefined,
    activeCheckPromise: undefined,
    activeDownloadController: undefined,
    state: {
      currentVersion: options.currentVersion ?? app.getVersion(),
      platform,
      supported: isSupportedUpdateTarget(platform, arch),
      status: 'idle',
      available: null,
      progress: null,
      downloadedPath: null,
      downloadedFileName: null,
      downloadedSha256: null,
      installerOpened: false,
      dismissedVersion: null,
      error: null,
      checkedAt: null,
    },
  }
  registerUpdateIpcHandlers(runtime)

  return {
    read: () => toPublicState(runtime.state),
    check: checkOptions => performCheck(runtime, checkOptions?.silent === true),
    checkFromMenu: () => triggerMenuCheck(runtime),
    scheduleStartupCheck() {
      if (
        runtime.disposed ||
        options.isVerifyMode ||
        !runtime.state.supported ||
        runtime.startupScheduled ||
        options.isQuitting()
      ) {
        return
      }
      runtime.startupScheduled = true
      runtime.startupTimer = setTimeout(() => {
        runtime.startupTimer = undefined
        if (!runtime.disposed && !options.isQuitting()) void performCheck(runtime, true)
      }, startupDelayMs)
    },
    subscribeChecking(listener) {
      runtime.checkingListeners.add(listener)
      listener(runtime.activeCheckController !== undefined)
      return () => {
        runtime.checkingListeners.delete(listener)
      }
    },
    dispose: () => disposeRuntime(runtime),
  }
}
