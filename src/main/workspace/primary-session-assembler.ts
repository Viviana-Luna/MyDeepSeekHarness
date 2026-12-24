/**
 * 主窗口桌面控制器总装配与退出清理协调器。
 *
 * 将外观设置、终端、文件树状态、浏览器预览、桌面自动化驱动、主进程 IPC、
 * 实时事件流和退出收尾串联为单一窗口会话对象，保证所有子系统按声明顺序释放。
 */

import { existsSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { app, nativeTheme, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { installApplicationMenu, sendWorkspaceTabAction } from '../app-menu.ts'
import { installAttachmentController } from '../attachments/attachment-controller.ts'
import type { createAutomationSystem } from '../automation/automation-system.ts'
import { createComputerUseDriver } from '../automation/computer-use-driver.ts'
import { createEmbeddedBrowserDriver } from '../automation/embedded-browser-driver.ts'
import { createExternalBrowserDriver } from '../automation/external-browser-driver.ts'
import { scaleImageWithNativeImage } from '../automation/image-scaler.ts'
import { installBrowserController } from '../browser/browser-controller.ts'
import { installFileWorkspaceStateController } from '../files/file-workspace-state-controller.ts'
import {
  HOST_CHANNELS,
  installHostIpcController,
  type HostIpcController,
} from '../host/host-ipc-controller.ts'
import { createInteractionBroker } from '../host/interaction-broker.ts'
import {
  createLiveStreamsCoordinator,
  type LiveStreamsCoordinator,
} from '../host/live-streams-coordinator.ts'
import { focusPrimaryWindow } from '../lifecycle/app-lifecycle.ts'
import { installAppTray, type AppTrayController } from '../lifecycle/app-tray.ts'
import { startWindowsDevDesktopGuard } from '../lifecycle/desktop-session-guard.ts'
import { installMacHoldToQuit, type MacHoldToQuitController } from '../lifecycle/hold-to-quit.ts'
import { installWindowCloseGuard } from '../lifecycle/window-close-guard.ts'
import { shutdownImportController } from '../runtime/import-controller.ts'
import { installPluginController } from '../runtime/plugin-controller.ts'
import { installProjectEventsController } from '../runtime/project-events-controller.ts'
import { installRemoteController } from '../runtime/remote-controller.ts'
import type { createRuntimeStreamCarrier } from '../runtime/runtime-stream.ts'
import type {
  MydshRuntimeSupervisor,
  RuntimeState as DshHostState,
} from '../runtime/runtime-supervisor.ts'
import { installWindowNavigationGuards } from '../security/window-navigation.ts'
import { installDesktopSettingsController } from '../settings/controller.ts'
import type { DesktopSettingsStore } from '../settings/desktop-settings.ts'
import { installProjectTaskController } from '../tasks/project-task-controller.ts'
import { installTerminalController } from '../terminal/terminal-controller.ts'
import { installJobsController } from '../jobs/jobs-controller.ts'
import { installNotificationController } from '../notifications/notification-controller.ts'
import { installSessionHandoffController } from '../sessions/session-handoff-controller.ts'
import {
  installUpdateController,
  type DesktopUpdateController,
} from '../updates/update-controller.ts'
import type { VerifyEnvironment } from '../verification/verify-environment.ts'
import { installWindowController } from '../window-controller.ts'
import { installProjectIpcController, type ProjectIpcController } from './project-ipc-controller.ts'

export {
  bindDidFinishLoadHandler,
  buildVerificationBridge,
} from './primary-session-verification.ts'

/** 主进程单实例窗口运行期共享状态。 */
export interface MainSessionState {
  quitting: boolean
  exitCode: number
  revealed: boolean
  workspaceOpened: boolean
  currentHost: Extract<DshHostState, { kind: 'ready' }> | undefined
  unsubscribeHostState: (() => void) | undefined
  verifyReported: boolean
  startupScreenVerified: boolean
  verifyDeadlineTimer: NodeJS.Timeout | undefined
  shutdownPreparation: Promise<void> | undefined
}

/** 装配主窗口控制器的输入参数。 */
export interface PrimarySessionOptions {
  readonly win: BrowserWindow
  readonly appIcon: Electron.NativeImage
  readonly targetUrl: URL
  readonly startupUrl: string
  readonly rendererPath: string
  readonly verifyEnv: VerifyEnvironment
  readonly runtimeHome: string
  readonly automationSystem: ReturnType<typeof createAutomationSystem>
  readonly supervisor: MydshRuntimeSupervisor
  readonly runtimeStream: ReturnType<typeof createRuntimeStreamCarrier>
  readonly runtimeCall: (endpoint: string, args: Record<string, unknown>) => Promise<unknown>
  readonly settingsStore: DesktopSettingsStore
  readonly verifyBackgroundSource: string | undefined
  readonly state: MainSessionState
  readonly sameRendererPage: (url: string) => boolean
  readonly assertTrustedSender: (event: IpcMainInvokeEvent, win: BrowserWindow) => void
}

function registerAutomationDrivers(options: {
  readonly win: BrowserWindow
  readonly isVerifyMode: boolean
  readonly runtimeHome: string
  readonly automationSystem: ReturnType<typeof createAutomationSystem>
  readonly browserController: ReturnType<typeof installBrowserController>
  readonly assertSender: (event: IpcMainInvokeEvent) => void
}): () => void {
  const { win, isVerifyMode, runtimeHome, automationSystem, browserController, assertSender } =
    options
  const embeddedBrowserDriver = createEmbeddedBrowserDriver(browserController)
  const externalBrowserDriver = createExternalBrowserDriver({
    profileDirectory: join(runtimeHome, 'cache', 'external-browser-profile'),
    headless: isVerifyMode,
    scaler: scaleImageWithNativeImage,
  })
  const computerUseDriver = createComputerUseDriver({ headless: isVerifyMode })
  automationSystem.registerDrivers({
    callEmbeddedBrowser: embeddedBrowserDriver.call,
    stopEmbedded: embeddedBrowserDriver.stop,
    dispose: embeddedBrowserDriver.dispose,
  })
  automationSystem.registerDrivers({
    callExternalBrowser: externalBrowserDriver.call,
    detectExternalBrowsers: externalBrowserDriver.detect,
    testExternalBrowser: externalBrowserDriver.testConnection,
    externalStatus: externalBrowserDriver.status,
    stopExternal: externalBrowserDriver.stop,
    dispose: externalBrowserDriver.dispose,
  })
  automationSystem.registerDrivers({
    callComputerUse: computerUseDriver.call,
    checkPermissions: computerUseDriver.checkPermissions,
    openPermissionSettings: computerUseDriver.openPermissionSettings,
    releaseInputs: computerUseDriver.releaseInputs,
    dispose: computerUseDriver.dispose,
  })
  return automationSystem.attachWindow({ window: win, assertSender })
}

function installProjectDomainControllers(
  options: PrimarySessionOptions,
  resolveProjectDirectory: (id: unknown) => string,
  assertSender: (event: IpcMainInvokeEvent) => void,
) {
  const { win, supervisor } = options
  const userData = app.getPath('userData')
  const attachmentController = installAttachmentController({ window: win, assertSender })
  const projectTaskController = installProjectTaskController({
    window: win,
    storagePath: join(userData, 'project-tasks.json'),
    assertSender,
    resolveProjectDirectory,
    resolveBundleRoot: () => {
      const runtimeDirectory = supervisor.installed?.runtimeDirectory
      if (!runtimeDirectory) return undefined
      return runtimeDirectory.toLowerCase().endsWith('.asar')
        ? dirname(runtimeDirectory)
        : runtimeDirectory
    },
  })
  const terminalController = installTerminalController({
    window: win,
    assertSender,
    runtime: supervisor,
    resolveTaskLaunch: (projectId, taskId) =>
      projectTaskController.resolveLaunch(projectId, taskId),
  })
  const jobsController = installJobsController({
    window: win,
    assertSender,
    runtime: supervisor,
  })
  const notificationController = installNotificationController({
    window: win,
    runtime: supervisor,
    isVerifyMode: options.verifyEnv.isVerifyMode,
    focusWindow: () => {
      focusPrimaryWindow(win)
    },
    assertSender,
  })
  const sessionHandoffController = installSessionHandoffController({
    window: win,
    runtime: supervisor,
    assertSender,
  })
  const projectEventsController = installProjectEventsController({
    window: win,
    runtime: supervisor,
  })
  const fileWorkspaceStateController = installFileWorkspaceStateController({
    storagePath: join(userData, 'file-workspace-state.json'),
    assertSender,
    resolveProjectDirectory,
  })
  return [
    attachmentController,
    terminalController,
    jobsController,
    notificationController,
    sessionHandoffController,
    projectEventsController,
    projectTaskController,
    fileWorkspaceStateController,
  ]
}

function installWorkspaceControllers(options: {
  readonly primary: PrimarySessionOptions
  readonly resolveProjectDirectory: (id: unknown) => string
  readonly assertSender: (event: IpcMainInvokeEvent) => void
  readonly onAltF4: () => void
  readonly onShortcutsChanged: (
    shortcuts: import('../../shared/shortcuts.ts').DesktopShortcutOverrides,
  ) => void
  readonly onShortcutCaptureChanged: (capturing: boolean) => void
  readonly isShortcutCapturing: () => boolean
}) {
  const { primary, resolveProjectDirectory, assertSender, onAltF4 } = options
  const { win, startupUrl, verifyEnv, runtimeHome, automationSystem, supervisor, settingsStore } =
    primary
  const windowController = installWindowController({
    window: win,
    isTrustedPage: url => primary.sameRendererPage(url) || url === startupUrl,
    getShortcuts: () => settingsStore.read().shortcuts,
    isShortcutCapturing: options.isShortcutCapturing,
  })
  const settingsController = installDesktopSettingsController({
    window: win,
    store: settingsStore,
    assertSender,
    isTrustedRendererPage: primary.sameRendererPage,
    onPublished: snapshot => {
      options.onShortcutsChanged(snapshot.shortcuts)
    },
    onShortcutCaptureChanged: options.onShortcutCaptureChanged,
    ...(primary.verifyBackgroundSource === undefined
      ? {}
      : { verificationBackgroundPath: primary.verifyBackgroundSource }),
  })
  const domainControllers = installProjectDomainControllers(
    primary,
    resolveProjectDirectory,
    assertSender,
  )
  const browserController = installBrowserController({
    window: win,
    assertSender,
    resolveProjectDirectory,
    getShortcuts: () => settingsStore.read().shortcuts,
    onAltF4,
    onToggleFullScreen: windowController.toggleFullScreen,
  })
  const detachAutomation = registerAutomationDrivers({
    win,
    isVerifyMode: verifyEnv.isVerifyMode,
    runtimeHome,
    automationSystem,
    browserController,
    assertSender,
  })
  win.once('closed', installPluginController(win, supervisor, primary.assertTrustedSender))
  win.once('closed', installRemoteController(win, supervisor, primary.assertTrustedSender))

  return {
    windowController,
    settingsController,
    dispose(): Promise<void> {
      for (const item of [settingsController, windowController, ...domainControllers]) {
        item.dispose()
      }
      detachAutomation()
      const automationDisposed = automationSystem.dispose()
      browserController.dispose()
      return automationDisposed.catch(() => {})
    },
  }
}

function createShutdownController(options: {
  readonly isVerifyMode: boolean
  readonly state: MainSessionState
  readonly supervisor: MydshRuntimeSupervisor
  readonly menu: ReturnType<typeof installApplicationMenu>
  readonly holdToQuit: MacHoldToQuitController
  readonly updateController: DesktopUpdateController
  readonly navigationGuards: ReturnType<typeof installWindowNavigationGuards>
  readonly devDesktopGuard: ReturnType<typeof startWindowsDevDesktopGuard>
  readonly workspaceControllers: ReturnType<typeof installWorkspaceControllers>
  readonly projectController: ProjectIpcController
  readonly appTray: AppTrayController
  readonly closeGuard: ReturnType<typeof installWindowCloseGuard>
  readonly hostIpc: HostIpcController
  readonly liveStreams: LiveStreamsCoordinator
}): (code: number) => Promise<void> {
  const { isVerifyMode, state } = options
  const prepareShutdown = (): Promise<void> => {
    if (state.shutdownPreparation !== undefined) return state.shutdownPreparation
    state.quitting = true
    options.appTray.dispose()
    options.holdToQuit.dispose()
    options.menu.dispose()
    options.updateController.dispose()
    state.unsubscribeHostState?.()
    state.unsubscribeHostState = undefined
    if (state.verifyDeadlineTimer !== undefined) clearTimeout(state.verifyDeadlineTimer)
    options.navigationGuards.disposeWatcher()
    options.devDesktopGuard.dispose()
    const workspaceDisposed = options.workspaceControllers.dispose()
    options.projectController.dispose()
    options.closeGuard.dispose()
    const hostIpcDisposed = options.hostIpc.dispose()
    const streamStopped = options.liveStreams.stop()
    state.shutdownPreparation = Promise.all([
      hostIpcDisposed,
      workspaceDisposed,
      streamStopped.then(() => {
        if (isVerifyMode) console.log('desktop-shell-verify-cleanup: streams')
      }),
      shutdownImportController(options.supervisor)
        .then(() => options.supervisor.shutdown())
        .catch((error: unknown) => {
          console.warn('停止 MyDSH 运行核心失败，将继续退出：', error)
        })
        .then(() => {
          if (isVerifyMode) console.log('desktop-shell-verify-cleanup: runtime')
        }),
    ]).then(() => undefined)
    return state.shutdownPreparation
  }
  return async (code: number): Promise<void> => {
    state.exitCode = Math.max(state.exitCode, code)
    await prepareShutdown()
    app.exit(state.exitCode)
  }
}

function installNavigationAndDesktopGuards(options: {
  readonly primary: PrimarySessionOptions
  readonly liveStreams: LiveStreamsCoordinator
  readonly isDocumentEdited: () => boolean
  readonly onShutdown: (code: number) => void
}) {
  const { primary, liveStreams, isDocumentEdited, onShutdown } = options
  const devDesktopGuard = startWindowsDevDesktopGuard({
    isPackaged: app.isPackaged,
    isVerifyMode: primary.verifyEnv.isVerifyMode,
    onIsolatedDesktop: () => {
      onShutdown(1)
    },
  })
  const navigationGuards = installWindowNavigationGuards({
    window: primary.win,
    targetUrl: primary.targetUrl,
    rendererPath: primary.rendererPath,
    isVerifyMode: primary.verifyEnv.isVerifyMode,
    isQuitting: () => primary.state.quitting,
    isWorkspaceOpened: () => primary.state.workspaceOpened,
    isDocumentEdited,
    isTrustedRendererPage: primary.sameRendererPage,
    onDidNavigate: () => void liveStreams.stop(),
    onFatalLoadFailure: () => {
      onShutdown(1)
    },
  })
  return { devDesktopGuard, navigationGuards }
}

function installSessionGuardsAndHostIpc(options: {
  readonly primary: PrimarySessionOptions
  readonly assertSender: (event: IpcMainInvokeEvent) => void
  readonly projectController: ProjectIpcController
  readonly settingsController: ReturnType<typeof installWorkspaceControllers>['settingsController']
  readonly interactionBroker: ReturnType<typeof createInteractionBroker>
  readonly liveStreams: LiveStreamsCoordinator
  readonly isShortcutCapturing: () => boolean
  readonly refs: {
    hostIpc?: HostIpcController
    closeGuard?: ReturnType<typeof installWindowCloseGuard>
    shutdown?: (code: number) => Promise<void>
  }
}) {
  const {
    primary,
    assertSender,
    projectController,
    settingsController,
    interactionBroker,
    liveStreams,
    refs,
  } = options
  const { win, targetUrl, verifyEnv, supervisor, runtimeStream, settingsStore, state } = primary
  const appTray = installAppTray({
    icon: primary.appIcon,
    enabled: !verifyEnv.isVerifyMode,
    onShowWindow: () => {
      focusPrimaryWindow(win)
    },
    onNewChat: () => {
      focusPrimaryWindow(win)
      sendWorkspaceTabAction(win, 'new-session')
    },
    onRequestQuit: () => {
      refs.closeGuard?.requestQuit()
    },
  })
  const closeGuard = installWindowCloseGuard({
    window: win,
    assertSender,
    isTrustedRendererPage: primary.sameRendererPage,
    isQuitting: () => state.quitting,
    keepInTray: () => appTray.active && state.workspaceOpened,
    getCloseBehavior: () => settingsStore.read().closeBehavior,
    saveCloseBehavior: behavior => {
      settingsController.publish(settingsStore.update({ closeBehavior: behavior }))
    },
    getShortcuts: () => settingsStore.read().shortcuts,
    isShortcutCapturing: options.isShortcutCapturing,
    onDocumentEditedChanged: () => refs.hostIpc?.syncPluginBusy() ?? Promise.resolve(),
    onConfirmQuit: () => void refs.shutdown?.(state.exitCode),
  })
  const hostIpc = installHostIpcController({
    window: win,
    targetUrl,
    runtimeHome: primary.runtimeHome,
    supervisor,
    runtimeStream,
    liveStreams,
    interactionBroker,
    projectController,
    assertSender,
    isQuitting: () => state.quitting,
    isDocumentEdited: closeGuard.isDocumentEdited,
  })
  refs.hostIpc = hostIpc
  const guards = installNavigationAndDesktopGuards({
    primary,
    liveStreams,
    isDocumentEdited: closeGuard.isDocumentEdited,
    onShutdown: code => void refs.shutdown?.(code),
  })
  return { appTray, closeGuard, hostIpc, ...guards }
}

function resolveIsDarkTheme(colorScheme: 'system' | 'light' | 'dark'): boolean {
  return colorScheme === 'dark' || (colorScheme === 'system' && nativeTheme.shouldUseDarkColors)
}

function installMenuAndUpdates(options: {
  readonly primary: PrimarySessionOptions
  readonly assertSender: (event: IpcMainInvokeEvent) => void
  readonly settingsController: ReturnType<typeof installWorkspaceControllers>['settingsController']
  readonly onToggleFullScreen: () => void
  readonly isShortcutCapturing: () => boolean
  readonly refs: {
    closeGuard?: ReturnType<typeof installWindowCloseGuard>
    liveStreams?: LiveStreamsCoordinator
    shutdown?: (code: number) => Promise<void>
  }
}) {
  const { primary, assertSender, settingsController, onToggleFullScreen, refs } = options
  const updateController = installUpdateController({
    window: primary.win,
    runtimeHome: primary.runtimeHome,
    isVerifyMode: primary.verifyEnv.isVerifyMode,
    isQuitting: () => primary.state.quitting,
    isDocumentEdited: () => refs.closeGuard?.isDocumentEdited() ?? false,
    prepareBeforeInstall: async () => {
      refs.closeGuard?.setBypassTray(true)
      await refs.liveStreams?.stop().catch(() => undefined)
      await shutdownImportController(primary.supervisor).catch(() => undefined)
      await primary.supervisor.stop()
    },
    recoverAfterInstallFailure: async () => {
      refs.closeGuard?.setBypassTray(false)
      if (!primary.state.quitting) void primary.supervisor.ensureReady()
    },
    requestShutdown: () => refs.shutdown?.(0) ?? Promise.resolve(),
    assertSender,
    isTrustedRendererPage: primary.sameRendererPage,
  })
  const holdToQuit = installMacHoldToQuit({
    window: primary.win,
    headless: primary.verifyEnv.isVerifyMode || primary.verifyEnv.isVerifyBackground,
    isQuitting: () => primary.state.quitting,
    isShortcutCapturing: options.isShortcutCapturing,
    isDark: () => resolveIsDarkTheme(primary.settingsStore.read().colorScheme),
    onRequestQuit: () => {
      refs.closeGuard?.requestQuit()
    },
  })
  const menu = installApplicationMenu({
    window: primary.win,
    onCheckForUpdates: updateController.checkFromMenu,
    subscribeUpdateChecking: updateController.subscribeChecking,
    onOpenSettings: settingsController.requestOpen,
    onToggleFullScreen,
    onCloseWindow: () => {
      refs.closeGuard?.promptAltF4Exit()
    },
    onRequestQuit: holdToQuit.handleMenuQuitClick,
    getShortcuts: () => primary.settingsStore.read().shortcuts,
  })
  return { updateController, menu, holdToQuit }
}

function extraWorkRoots(runtimeHome: string): readonly string[] {
  const workDir = join(runtimeHome, 'work')
  if (!existsSync(workDir)) return []
  try {
    return [realpathSync(workDir)]
  } catch {
    return [workDir]
  }
}

function createHostStreams(options: PrimarySessionOptions) {
  const { win, targetUrl, supervisor, runtimeStream, state } = options
  const interactionBroker = createInteractionBroker({
    targetUrl,
    supervisor,
    sendSessionFrame: frame => win.webContents.send(HOST_CHANNELS.sessionFrame, frame),
  })
  const liveStreams = createLiveStreamsCoordinator({
    window: win,
    targetUrl,
    runtimeStream,
    isQuitting: () => state.quitting,
    isTrustedRendererPage: options.sameRendererPage,
    getCurrentHost: () => state.currentHost,
    observeInteractionFrame: interactionBroker.observeFrame,
    clearPendingInteractions: interactionBroker.clear,
  })
  return { interactionBroker, liveStreams }
}

/** 装配主窗口全部 IPC 控制器、事件流协调器与退出释放函数。 */
export function assemblePrimarySession(options: PrimarySessionOptions) {
  const { win, verifyEnv, supervisor, runtimeCall, state } = options
  const assertSender = (event: IpcMainInvokeEvent): void => options.assertTrustedSender(event, win)
  const projectController = installProjectIpcController({
    window: win,
    assertSender,
    runtimeCall,
    extraRoots: () => extraWorkRoots(options.runtimeHome),
  })
  const refs: {
    hostIpc?: HostIpcController
    closeGuard?: ReturnType<typeof installWindowCloseGuard>
    menu?: ReturnType<typeof installApplicationMenu>
    liveStreams?: LiveStreamsCoordinator
    shutdown?: (code: number) => Promise<void>
  } = {}
  let shortcutCapturing = false
  const workspaceControllers = installWorkspaceControllers({
    primary: options,
    resolveProjectDirectory: projectController.resolveProjectDirectory,
    assertSender,
    onAltF4: () => {
      refs.closeGuard?.promptAltF4Exit()
    },
    onShortcutsChanged: shortcuts => {
      refs.menu?.updateShortcuts(shortcuts)
    },
    onShortcutCaptureChanged: capturing => {
      shortcutCapturing = capturing
      refs.menu?.setShortcutCapture(capturing)
    },
    isShortcutCapturing: () => shortcutCapturing,
  })
  const { updateController, menu, holdToQuit } = installMenuAndUpdates({
    primary: options,
    assertSender,
    settingsController: workspaceControllers.settingsController,
    onToggleFullScreen: workspaceControllers.windowController.toggleFullScreen,
    isShortcutCapturing: () => shortcutCapturing,
    refs,
  })
  refs.menu = menu
  const { interactionBroker, liveStreams } = createHostStreams(options)
  refs.liveStreams = liveStreams
  const guards = installSessionGuardsAndHostIpc({
    primary: options,
    assertSender,
    projectController,
    settingsController: workspaceControllers.settingsController,
    interactionBroker,
    liveStreams,
    isShortcutCapturing: () => shortcutCapturing,
    refs,
  })
  refs.closeGuard = guards.closeGuard
  refs.shutdown = createShutdownController({
    isVerifyMode: verifyEnv.isVerifyMode,
    state,
    supervisor,
    menu,
    holdToQuit,
    updateController,
    workspaceControllers,
    projectController,
    ...guards,
    liveStreams,
  })
  return {
    projectController,
    workspaceControllers,
    menu,
    updateController,
    interactionBroker,
    liveStreams,
    closeGuard: guards.closeGuard,
    hostIpc: guards.hostIpc,
    navigationGuards: guards.navigationGuards,
    shutdown: refs.shutdown,
  }
}
