/**
 * 桌面端真实 Electron 验收基础设施：运行在主进程，提供结构化失败报告构造、
 * 可靠窗口截图、CDP 媒体偏好仿真，以及基于原生输入事件的受信任点击与水平拖拽能力。
 * 仅在需要媒体仿真时按需附着页面 debugger，不持有独立持久化资源（由验收入口统一释放 debugger）。
 */
import type { BrowserWindow, NativeImage, Rectangle } from 'electron'
import type { DesktopCanvasComposition } from '../../shared/window.ts'
import { pollRenderer } from './verification-wait.ts'

/** 桌面真实 Electron 验收的执行阶段标识。 */
export type VerifyStage = 'initializing' | 'startup' | 'host' | 'settings' | 'complete'

/** 桌面端真实 Electron 验收输出的结构化汇总报告。 */
export interface VerifyReport {
  verificationStage: VerifyStage
  hostReady: boolean
  startupScreen?: boolean
  startupCapture?: string
  startupDarkCapture?: string
  appMounted: boolean
  uiActive: boolean
  frame: boolean
  islandCount: number
  canvasCount: number
  pageScrollable: boolean
  shellPinnedToViewport?: boolean
  transparentRoots: boolean
  settingsDialog: boolean
  settingsFocusInside: boolean
  settingsLayerCount: number
  settingsAccent: string
  settingsCanvasOpacity: string
  settingsCanvasAlpha: number
  settingsCanvasImageApplied: boolean
  canvasColorSchemeReady?: boolean
  mediumCanvasReady?: boolean
  topControlsReadable?: boolean
  clearCanvasReady?: boolean
  nativeWindowClipReady?: boolean
  settingsPanelFits: boolean
  settingsPagesReady?: boolean
  islandGapSettingReady?: boolean
  appearanceCapture?: string
  appearanceBackgroundsCapture?: string
  modelsCapture?: string
  modelMenuCapture?: string
  modelMenuReady?: boolean
  pluginsCapture?: string
  automationCapture?: string
  automationSettingsReady?: boolean
  sessionInfoReady?: boolean
  hostSettingsEventsReady?: boolean
  presetsCapture?: string
  frameOpacity: string
  islandsOpaque: boolean
  uiDensityReady?: boolean
  uiBodyFontSize?: string
  uiBodyFontWeight?: string
  uiProjectActionHeight?: number
  uiTabHeight?: number
  uiFontScaleReady?: boolean
  editorAppearanceReady?: boolean
  uiAccentContrastReady?: boolean
  trajectoryFocusReady?: boolean
  titlebarClearanceReady?: boolean
  windowControlsReady?: boolean
  islandTop?: number
  topToolbarReady?: boolean
  toolbarSidebarAligned?: boolean
  panelCapsulesReady?: boolean
  panelCollapseReady?: boolean
  panelResizeReady?: boolean
  panelDragLineReady?: boolean
  projectGroupingReady?: boolean
  sessionActionsReady?: boolean
  sessionActionsCapture?: string
  sessionSearchReady?: boolean
  sessionTabsReady?: boolean
  sessionStreamReady?: boolean
  hostEventStreamReady?: boolean
  sessionCostRemoved?: boolean
  fileReferenceReady?: boolean
  searchCapture?: string
  zoomFactor?: number
  nativeSettingsTrigger: boolean
  nativeSettingsDialog: boolean
  nativeSettingsSidebarRaised: boolean
  nativeSettingsTopmost: boolean
  nativeAppearanceEntry: boolean
  nativeAppearanceEntryPlaced: boolean
  productName?: string
  productVersion?: string
  singleInstanceLock?: boolean
  backgroundVerification?: boolean
  nativeFullscreenChecked?: boolean
  updateMenu?: boolean
  ownership?: 'external' | 'spawned-by-desktop'
  reportedVersion?: string
  settingsRevision?: number
  settingsPersisted?: boolean
  fileTreeReady?: boolean
  deepFileTreeReady?: boolean
  fileViewerReady?: boolean
  fileEditorReady?: boolean
  fileCursorReady?: boolean
  fileUnsavedGuardReady?: boolean
  contentSearchReady?: boolean
  projectTasksOnlyReady?: boolean
  imageViewerReady?: boolean
  syntaxHighlightingReady?: boolean
  quickOpenReady?: boolean
  taskSuggestionsReady?: boolean
  projectTasksReady?: boolean
  composerVisibilityReady?: boolean
  terminalReady?: boolean
  sourceControlReady?: boolean
  sourceControlWriteReady?: boolean
  sourceControlFailureReady?: boolean
  uncommittedChangesReady?: boolean
  contextualRightPanelReady?: boolean
  diffResponsiveReady?: boolean
  pendingInteractionsReady?: boolean
  fileCapture?: string
  diffCapture?: string
  appearanceMenu: boolean
  appearanceAccelerator: string
  capture: string
  darkCapture: string
  darkSettingsReadable: boolean
  largeCapture: string
  largeLayoutStable: boolean
  mediumToolbarStable?: boolean
  narrowCapture: string
  narrowSettingsFits: boolean
  narrowRightPanelHidden?: boolean
  nativeCapture: string
  clearCapture: string
  blank: boolean
  nativeWindow?: {
    platform: NodeJS.Platform
    transparent: boolean
    transparentPixelRatio: number
    canvasComposition?: DesktopCanvasComposition
  }
  error?: string
}

interface ViewportPoint {
  readonly x: number
  readonly y: number
}

const DEFAULT_MEDIA_FEATURES: ReadonlyArray<{ readonly name: string; readonly value: string }> = [
  { name: 'prefers-reduced-motion', value: 'no-preference' },
  { name: 'prefers-reduced-transparency', value: 'no-preference' },
  { name: 'prefers-contrast', value: 'no-preference' },
  { name: 'forced-colors', value: 'none' },
]

const OVERLAY_POPUP_SELECTOR = [
  '[data-anchored-menu]',
  '[data-glass-field-popup]',
  '[data-glass-popup]',
  '.settings-dialog',
  '.session-search-dialog',
  '.ant-modal',
  '.ant-select-dropdown',
  '.ant-dropdown',
  '.ant-picker-dropdown',
  '.ant-popover',
].join(', ')

const TRANSITIONING_OVERLAY_SELECTOR = [
  '.ant-modal',
  '.ant-modal-wrap',
  '.ant-modal-mask',
  '[role="dialog"]',
  OVERLAY_POPUP_SELECTOR,
].join(', ')

const MAX_CAPTURE_ATTEMPTS = 6
const CAPTURE_RETRY_DELAY_MS = 150
const DRAG_STEPS = [0.25, 0.5, 0.75, 1] as const

function pause(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, ms)
  })
}

/**
 * 构造验收失败时的默认结构化报告，保留发生阶段、核心就绪状态与可读错误摘要。
 */
export function createFailedVerifyReport(
  verificationStage: VerifyStage,
  error: unknown,
  hostReady: boolean,
): VerifyReport {
  return {
    verificationStage,
    hostReady,
    startupScreen: false,
    startupCapture: '',
    startupDarkCapture: '',
    appMounted: false,
    uiActive: false,
    frame: false,
    islandCount: 0,
    canvasCount: 0,
    pageScrollable: false,
    transparentRoots: false,
    settingsDialog: false,
    settingsFocusInside: false,
    settingsLayerCount: 0,
    settingsAccent: '',
    settingsCanvasOpacity: '',
    settingsCanvasAlpha: 0,
    settingsCanvasImageApplied: false,
    settingsPanelFits: false,
    frameOpacity: '',
    islandsOpaque: false,
    nativeSettingsTrigger: false,
    nativeSettingsDialog: false,
    nativeSettingsSidebarRaised: false,
    nativeSettingsTopmost: false,
    nativeAppearanceEntry: false,
    nativeAppearanceEntryPlaced: false,
    appearanceMenu: false,
    appearanceAccelerator: '',
    capture: '',
    darkCapture: '',
    darkSettingsReadable: false,
    largeCapture: '',
    largeLayoutStable: false,
    mediumToolbarStable: false,
    narrowCapture: '',
    narrowSettingsFits: false,
    nativeCapture: '',
    clearCapture: '',
    blank: true,
    error: error instanceof Error ? error.message : String(error),
  }
}

/**
 * 抓取目标窗口或局部区域的真实渲染画面。
 * 隐藏/离屏窗口刚调整尺寸时 Viz 合成器偶发瞬态 `UnknownVizError`，此处做有界重试。
 * @throws 重试耗尽或遇到其他底层渲染错误时抛出。
 */
export async function captureVerifiedPage(
  win: BrowserWindow,
  bounds?: Rectangle,
): Promise<NativeImage> {
  /* oxlint-disable no-await-in-loop -- 对同一窗口合成帧做有界串行重试。 */
  for (let attempt = 1; attempt <= MAX_CAPTURE_ATTEMPTS; attempt += 1) {
    try {
      return await win.webContents.capturePage(bounds, {
        stayHidden: !win.isVisible(),
        stayAwake: true,
      })
    } catch (error) {
      const isTransientViz = error instanceof Error && error.message === 'UnknownVizError'
      if (!isTransientViz || attempt === MAX_CAPTURE_ATTEMPTS) throw error
      await pause(CAPTURE_RETRY_DELAY_MS)
    }
  }
  /* oxlint-enable no-await-in-loop */
  throw new Error('无法取得真实窗口验收截图')
}

/**
 * 通过 CDP 覆盖窗口的辅助功能与动效媒体查询，避免 CI 宿主机系统设置污染视觉基线。
 * 若 debugger 尚未附着则自动以 1.3 协议附着，由验收顶层 `finally` 负责分离。
 */
export async function emulateVerificationMedia(
  win: BrowserWindow,
  overrides: Array<{ name: string; value: string }> = [],
): Promise<void> {
  if (!win.webContents.debugger.isAttached()) {
    win.webContents.debugger.attach('1.3')
  }
  const merged = new Map<string, string>()
  for (const item of DEFAULT_MEDIA_FEATURES) merged.set(item.name, item.value)
  for (const override of overrides) merged.set(override.name, override.value)
  await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', {
    features: [...merged.entries()].map(([name, value]) => ({ name, value })),
  })
}

function buildDomCandidateSnippets(selector: string): string {
  return `
    const targetSelector = ${JSON.stringify(selector)}
    const leaveMotionRegex = /(?:^|\\s)[^\\s]+-leave(?:-(?:prepare|start|active))?(?:\\s|$)/
    const enterMotionRegex = /(?:^|\\s)ant-[^\\s]+-(?:appear|enter)(?:-(?:prepare|start|active))?(?:\\s|$)/
    const readBox = rect =>
      typeof rect.toJSON === 'function'
        ? rect.toJSON()
        : {
            x: rect.x, y: rect.y, width: rect.width, height: rect.height,
            top: rect.top, right: rect.right, bottom: rect.bottom, left: rect.left,
          }
    const hasLeavingOverlayAncestor = node => {
      for (let cursor = node; cursor instanceof Element; cursor = cursor.parentElement) {
        if (cursor.hasAttribute('inert')) return true
        if (!(cursor instanceof HTMLElement) || !cursor.matches(${JSON.stringify(TRANSITIONING_OVERLAY_SELECTOR)})) {
          continue
        }
        if (typeof cursor.className === 'string' && leaveMotionRegex.test(cursor.className)) return true
        if (cursor.dataset.menuMotion === 'closing') return true
      }
      return false
    }
    const isInteractiveCandidate = node => {
      if (!(node instanceof HTMLElement) || !node.isConnected) return false
      if (!node.checkVisibility() || node.getClientRects().length === 0) return false
      if (hasLeavingOverlayAncestor(node)) return false
      const box = node.getBoundingClientRect()
      return box.width > 0 && box.height > 0
    }
    const pickActiveCandidate = () =>
      [...document.querySelectorAll(targetSelector)].find(isInteractiveCandidate) ?? null
  `
}

function buildOverlaySettleSnippet(): string {
  return `
    const settleParentOverlay = async node => {
      const container = node.closest(${JSON.stringify(OVERLAY_POPUP_SELECTOR)})
      if (!(container instanceof HTMLElement)) return isInteractiveCandidate(node)
      await Promise.race([
        new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))),
        new Promise(resolve => setTimeout(resolve, 200)),
      ])
      if (!isInteractiveCandidate(node)) return false
      const deadline = Date.now() + 2500
      while (Date.now() < deadline) {
        if (!isInteractiveCandidate(node)) return false
        const list = typeof container.getAnimations === 'function'
          ? container.getAnimations({ subtree: true })
          : []
        const activeAnims = list.filter(
          anim => anim.playState !== 'finished' && anim.effect?.getComputedTiming().iterations !== Infinity,
        )
        if (activeAnims.length > 0) {
          await Promise.race([
            Promise.all(activeAnims.map(anim => anim.finished.catch(() => {}))),
            new Promise(resolve => setTimeout(resolve, 250)),
          ])
          continue
        }
        const entering = typeof container.className === 'string' && enterMotionRegex.test(container.className)
        const opacity = Number.parseFloat(getComputedStyle(container).opacity)
        // 液态形变弹层的 clip-path 阶段可能晚于透明代理结束，必须等 data-menu-morph 落稳。
        const morphRunning = container.dataset.menuMorph === 'active'
        if (!entering && !morphRunning && (Number.isNaN(opacity) || opacity >= 0.99)) {
          return isInteractiveCandidate(node)
        }
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      return isInteractiveCandidate(node)
    }
  `
}

function buildConsecutiveHitSnippet(): string {
  return `
    const probeConsecutiveHit = async node => {
      let lastObstruction
      let lastPoint
      for (let step = 0; step < 80; step += 1) {
        if (!isInteractiveCandidate(node)) {
          return {
            outcome: 'lost',
            detail: {
              connected: node.isConnected,
              leaving: hasLeavingOverlayAncestor(node),
              bounds: readBox(node.getBoundingClientRect()),
            },
          }
        }
        const box = node.getBoundingClientRect()
        const center = { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) }
        const hitNode = document.elementFromPoint(center.x, center.y)
        // 连续两次采样均命中目标且坐标一致，防止窗口缩放或动画尾帧造成点击偏移。
        if (node.contains(hitNode) && lastPoint?.x === center.x && lastPoint?.y === center.y) {
          return { outcome: 'ready', point: center }
        }
        lastObstruction = { point: center, bounds: readBox(box), hit: hitNode?.outerHTML.slice(0, 240) }
        lastPoint = center
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      return { outcome: 'obstructed', detail: lastObstruction }
    }
  `
}

/**
 * 构造在页面内定位并校验可点击中心点的异步脚本。
 * 会跳过处于退场动画或 `inert` 的旧弹层；若候选节点在等待弹层入场或命中探测期间
 * 断连、隐身、塌缩为 0×0 或转入退场态，则自动重新绑定新挂载的有效目标。
 */
export function buildTrustedClickTargetScript(selector: string): string {
  return `(async () => {
    ${buildDomCandidateSnippets(selector)}
    ${buildOverlaySettleSnippet()}
    ${buildConsecutiveHitSnippet()}
    const totalDeadline = Date.now() + 6500
    let lastLost = null
    for (let round = 0; round < 6 && Date.now() < totalDeadline; round += 1) {
      const searchDeadline = Math.min(totalDeadline, Date.now() + 2000)
      let target = null
      while (Date.now() < searchDeadline) {
        target = pickActiveCandidate()
        if (target !== null) break
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      if (target === null) break
      if (target instanceof HTMLButtonElement && target.disabled) {
        throw new Error('验收目标处于禁用状态：' + targetSelector)
      }
      // 源代码管理分区独立滚动，探测命中前先将目标滚动到可见区域。
      if (target.closest('.scm-pane-content')) {
        target.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
      }
      if (!(await settleParentOverlay(target))) {
        lastLost = {
          stage: 'popup-settle',
          connected: target.isConnected,
          leaving: hasLeavingOverlayAncestor(target),
          bounds: readBox(target.getBoundingClientRect()),
        }
        await new Promise(resolve => setTimeout(resolve, 25))
        continue
      }
      const probe = await probeConsecutiveHit(target)
      if (probe.outcome === 'ready') return probe.point
      if (probe.outcome === 'lost') {
        lastLost = { stage: 'hit-test', ...probe.detail }
        await new Promise(resolve => setTimeout(resolve, 25))
        continue
      }
      throw new Error('验收目标被其他元素遮挡：' + targetSelector + '；' + JSON.stringify(probe.detail))
    }
    const openMenus = [...document.querySelectorAll('[role="menu"]')]
      .filter(node => node.checkVisibility())
      .map(node => node.getAttribute('aria-label'))
    const detailSuffix = lastLost === null ? '' : '；目标失效详情：' + JSON.stringify(lastLost)
    throw new Error('找不到可点击的验收目标：' + targetSelector + '；可见菜单：' + JSON.stringify(openMenus) + detailSuffix)
  })()`
}

function dispatchPointerClick(win: BrowserWindow, point: ViewportPoint): void {
  win.webContents.sendInputEvent({ type: 'mouseMove', x: point.x, y: point.y })
  win.webContents.sendInputEvent({
    type: 'mouseDown',
    x: point.x,
    y: point.y,
    button: 'left',
    clickCount: 1,
  })
  win.webContents.sendInputEvent({
    type: 'mouseUp',
    x: point.x,
    y: point.y,
    button: 'left',
    clickCount: 1,
  })
}

async function verifySettingsNavSelection(win: BrowserWindow, selector: string): Promise<void> {
  const result = await pollRenderer<{
    ready: boolean
    requested?: string | null
    selected?: string | null
  }>(win, {
    probe: `(() => {
      const target = document.querySelector(${JSON.stringify(selector)})
      return {
        ready: target?.classList.contains('ant-menu-item-selected') === true,
        requested: target?.textContent ?? null,
        selected: document.querySelector('.settings-nav__items .ant-menu-item-selected')?.textContent ?? null,
      }
    })()`,
    condition: 'state.ready === true',
    timeoutMs: 1_500,
    intervalMs: 25,
  })
  if (!result.ok) {
    throw new Error(`设置菜单原生点击未选中目标：${JSON.stringify(result)}`)
  }
}

/**
 * 向目标元素发送真实 Chromium 悬停与左键点击输入事件。
 * 会等待弹层入场完成且命中坐标连续稳定；点击设置侧栏项时额外验证菜单选中态已生效。
 * @throws 目标缺失、禁用、被遮挡或设置菜单未切换选中态时抛出。
 */
export async function clickTrustedElement(win: BrowserWindow, selector: string): Promise<void> {
  // 分隔胶囊等悬停显露控件需先移入指针，才能在后续命中检测中接住真实点击。
  const hoverTarget = (await win.webContents.executeJavaScript(`(() => {
    ${buildDomCandidateSnippets(selector)}
    const node = pickActiveCandidate()
    if (!node) return null
    const box = node.getBoundingClientRect()
    return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) }
  })()`)) as ViewportPoint | null
  if (hoverTarget !== null) {
    win.webContents.sendInputEvent({ type: 'mouseMove', x: hoverTarget.x, y: hoverTarget.y })
  }
  const clickPoint = (await win.webContents.executeJavaScript(
    buildTrustedClickTargetScript(selector),
  )) as ViewportPoint
  dispatchPointerClick(win, clickPoint)
  await pause(80)
  if (selector.startsWith('.settings-nav__items')) {
    await verifySettingsNavSelection(win, selector)
  }
}

/**
 * 向目标元素发送原生左键按下、分步水平移动与释放事件，用于分隔线调整或标签拖拽验收。
 * @throws 目标节点不存在或无有效布局矩形时抛出。
 */
export async function dragTrustedElementHorizontally(
  win: BrowserWindow,
  selector: string,
  deltaX: number,
): Promise<void> {
  const origin = (await win.webContents.executeJavaScript(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!(node instanceof HTMLElement) || node.getClientRects().length === 0) {
      throw new Error('找不到可拖动的验收目标：' + ${JSON.stringify(selector)})
    }
    const box = node.getBoundingClientRect()
    return {
      x: Math.round(box.left + box.width / 2),
      y: Math.round(box.top + Math.min(34, box.height * 0.16)),
    }
  })()`)) as ViewportPoint
  win.webContents.sendInputEvent({ type: 'mouseMove', x: origin.x, y: origin.y })
  win.webContents.sendInputEvent({
    type: 'mouseDown',
    x: origin.x,
    y: origin.y,
    button: 'left',
    clickCount: 1,
  })
  const stepDelta = Math.round(deltaX / DRAG_STEPS.length)
  for (const ratio of DRAG_STEPS) {
    win.webContents.sendInputEvent({
      type: 'mouseMove',
      x: Math.round(origin.x + deltaX * ratio),
      y: origin.y,
      movementX: stepDelta,
      movementY: 0,
    })
  }
  win.webContents.sendInputEvent({
    type: 'mouseUp',
    x: origin.x + deltaX,
    y: origin.y,
    button: 'left',
    clickCount: 1,
  })
  await pause(100)
}
