/**
 * 主窗口隔离验收桥接构造器与首屏完成加载处理器。
 * 与 `primary-session-assembler.ts` 配合，将验收套件与窗口生命周期回调解耦为独立模块。
 */

import { app, type BrowserWindow } from 'electron'
import { HOST_CHANNELS } from '../host/host-ipc-controller.ts'
import type { HostStateOrchestrator } from '../host/host-state-orchestrator.ts'
import { focusPrimaryWindow } from '../lifecycle/app-lifecycle.ts'
import type { MydshRuntimeSupervisor } from '../runtime/runtime-supervisor.ts'
import type { DesktopSettingsStore } from '../settings/desktop-settings.ts'
import type { VerifyReport, VerifyStage } from '../verification/desktop-verifier.ts'
import type { HostVerificationBridge } from '../verification/host-verify-context.ts'
import type { VerifyEnvironment } from '../verification/verify-environment.ts'
import type { MainSessionState, assemblePrimarySession } from './primary-session-assembler.ts'

/** 组装隔离验收套件所需的主进程桥接上下文。 */
export function buildVerificationBridge(deps: {
  readonly win: BrowserWindow
  readonly targetUrl: URL
  readonly startupUrl: string
  readonly nativeTransparency: boolean
  readonly verifyEnv: VerifyEnvironment
  readonly supervisor: MydshRuntimeSupervisor
  readonly settingsStore: DesktopSettingsStore
  readonly session: ReturnType<typeof assemblePrimarySession>
  readonly hostOrchestrator: HostStateOrchestrator
  readonly runtimeCall: (endpoint: string, args: Record<string, unknown>) => Promise<unknown>
  readonly state: MainSessionState
  readonly sameRendererPage: (url: string) => boolean
  readonly getStage: () => VerifyStage
  readonly setStage: (stage: VerifyStage) => void
  readonly finishVerify: (report: VerifyReport, code: number) => void
}): HostVerificationBridge {
  const { win, verifyEnv, session, state } = deps
  return {
    win,
    supervisor: deps.supervisor,
    fetch: deps.supervisor.fetch,
    targetUrl: deps.targetUrl,
    settingsStore: deps.settingsStore,
    settingsController: session.workspaceControllers.settingsController,
    windowController: session.workspaceControllers.windowController,
    applicationMenu: session.menu.applicationMenu,
    appearanceMenuItem: session.menu.appearanceMenuItem,
    updateMenuItem: session.menu.updateMenuItem,
    startupDocument: deps.startupUrl,
    nativeTransparency: deps.nativeTransparency,
    verifyBackground: verifyEnv.isVerifyBackground,
    verifyHome: verifyEnv.verifyHome ?? '',
    verifyProject: verifyEnv.verifyProject ?? '',
    hostChannels: HOST_CHANNELS,
    commandRunIdsObserved: session.liveStreams.commandRunIdsObserved,
    commandDoneIdsObserved: session.liveStreams.commandDoneIdsObserved,
    getStage: deps.getStage,
    setStage: deps.setStage,
    isStartupScreenVerified: () => state.startupScreenVerified,
    setStartupScreenVerified: verified => {
      state.startupScreenVerified = verified
    },
    isVerifyReported: () => state.verifyReported,
    getCurrentHost: () => state.currentHost,
    getHostStateRender: deps.hostOrchestrator.getHostStateRender,
    getLiveStreamsController: session.liveStreams.getController,
    getProjects: session.projectController.getProjects,
    getSessionExportController: session.hostIpc.getSessionExportController,
    isSessionStreamFrameObserved: session.liveStreams.isSessionStreamFrameObserved,
    isHostEventStreamFrameObserved: session.liveStreams.isHostEventStreamFrameObserved,
    loadStartup: deps.hostOrchestrator.loadStartup,
    sameRendererPage: deps.sameRendererPage,
    runtimeCall: deps.runtimeCall,
    observeInteractionFrame: session.interactionBroker.observeFrame,
    artifactPath: verifyEnv.artifactPath,
    finishVerify: deps.finishVerify,
  }
}

/** 绑定本地工作台页面加载完成后的窗口按钮隐藏、聚焦、热刷新与自动验收触发器。 */
export function bindDidFinishLoadHandler(options: {
  readonly win: BrowserWindow
  readonly verifyEnv: VerifyEnvironment
  readonly session: ReturnType<typeof assemblePrimarySession>
  readonly state: MainSessionState
  readonly sameRendererPage: (url: string) => boolean
  readonly reveal: () => void
  readonly createBridge: () => HostVerificationBridge
}): void {
  const { win, verifyEnv, session, state, reveal, createBridge } = options
  win.webContents.on('did-finish-load', () => {
    if (!options.sameRendererPage(win.webContents.getURL())) {
      session.menu.appearanceMenuItem.enabled = false
      return
    }
    win.webContents.navigationHistory.clear()
    if (process.platform === 'darwin') {
      // 工作台加载后恢复 macOS 原生红绿灯并校准到顶行胶囊中线，退出全屏后同步复位。
      const syncTrafficLights = () => {
        if (win.isDestroyed()) return
        win.setWindowButtonVisibility(true)
        win.setWindowButtonPosition?.({ x: 18, y: 18 })
      }
      syncTrafficLights()
      if (!state.workspaceOpened) {
        win.on('leave-full-screen', syncTrafficLights)
      }
    }
    const firstWorkspaceOpen = !state.workspaceOpened
    state.workspaceOpened = true
    session.menu.appearanceMenuItem.enabled = true
    reveal()
    if (firstWorkspaceOpen && !verifyEnv.isVerifyBackground) {
      app.focus({ steal: true })
      focusPrimaryWindow(win)
      if (!verifyEnv.isVerifyMode) console.info('MyDSH 桌面工作台已就绪。')
    }
    if (firstWorkspaceOpen) {
      session.navigationGuards.startDevReloadWatcherIfEnabled()
      session.updateController.scheduleStartupCheck()
    }
    if (verifyEnv.isVerifyInteractive) {
      console.log('desktop-shell-interactive-ready')
    } else if (verifyEnv.isVerifyMode) {
      setTimeout(() => {
        if (
          verifyEnv.isVerifyInteractive ||
          state.currentHost === undefined ||
          state.verifyReported
        ) {
          return
        }
        void import('../verification/entry.ts').then(({ runDesktopVerification }) =>
          runDesktopVerification(createBridge()),
        )
      }, 1_500)
    }
  })
}
