/**
 * 内置浏览器原生视图视口同步 Hook：运行在 renderer。
 * 在前台展示期间跟踪容器尺寸、右侧浮岛展开/收起过渡、分隔胶囊悬浮与全局浮层遮挡，
 * 将安全边界经桌面桥同步给主进程 `WebContentsView`；切至后台、出错或卸载时立即隐藏原生视图并断开所有观察器。
 */
import { useLayoutEffect, type RefObject } from 'react'
import type { BrowserRequest, BrowserState } from '../../../../shared/browser.ts'
import type { IslandVisibility } from '../../plugins/registry.ts'
import {
  computeSafeBrowserBounds,
  hasBlockingBrowserOverlay,
  isWorkbenchBlockingBrowser,
} from './browser-layout-bounds.ts'

/** 标签作用域隔离后的内置浏览器请求客户端。 */
export interface TabScopedBrowserClient {
  request(request: BrowserRequest): Promise<BrowserState>
  onChanged(listener: (state: BrowserState) => void): () => void
}

/** `useBrowserViewportSync` 同步配置参数。 */
export interface BrowserViewportSyncOptions {
  readonly viewportRef: RefObject<HTMLDivElement | null>
  readonly client: TabScopedBrowserClient | undefined
  readonly visibility: IslandVisibility
  readonly hasError: boolean
  readonly url: string
}

const TRANSITION_TRACK_DURATION_MS = 500
const BODY_MUTATION_ATTRIBUTES = [
  'class',
  'style',
  'hidden',
  'aria-hidden',
  'open',
  'data-menu-motion',
  'data-workbench-dragging',
  'data-workbench-resizing',
  'data-layout-moving',
  'data-panel-resizing',
  'data-information-collapsed',
  'data-navigation-collapsed',
  'data-panel-capsules-persistent',
]

interface TransitionTracker {
  start(): void
  stop(): void
}

function createTransitionTracker(onTick: () => void): TransitionTracker {
  let frameId = 0
  let trackUntil = 0

  const stop = () => {
    if (frameId !== 0) {
      cancelAnimationFrame(frameId)
      frameId = 0
    }
    trackUntil = 0
  }

  const start = () => {
    // 右侧浮岛展开/收起过渡期逐帧回写原生视图边界，防止 WebContentsView 滞后遮挡正在滑入的侧栏。
    trackUntil = performance.now() + TRANSITION_TRACK_DURATION_MS
    if (frameId !== 0) return
    const step = () => {
      frameId = 0
      onTick()
      if (performance.now() < trackUntil) frameId = requestAnimationFrame(step)
    }
    frameId = requestAnimationFrame(step)
  }

  return { start, stop }
}

function createLayoutScheduler(
  element: HTMLDivElement,
  client: TabScopedBrowserClient,
  isForeground: boolean,
  hasError: boolean,
) {
  let pendingFrame = 0
  let lastSignature = ''

  const schedule = () => {
    if (isWorkbenchBlockingBrowser(element)) {
      cancelAnimationFrame(pendingFrame)
      pendingFrame = 0
      if (lastSignature !== 'hidden') {
        lastSignature = 'hidden'
        void client.request({ action: 'layout', visible: false }).catch(() => {})
      }
      return
    }
    // 高频拖动与材质变更合并到已有动画帧，不反复重置调度。
    if (pendingFrame !== 0) return
    pendingFrame = requestAnimationFrame(() => {
      pendingFrame = 0
      const rect = element.getBoundingClientRect()
      const blocked = isWorkbenchBlockingBrowser(element) || hasBlockingBrowserOverlay(rect)
      const bounds = computeSafeBrowserBounds(rect)
      const visible = isForeground && !blocked && bounds.width > 1 && bounds.height > 1 && !hasError
      const payload: BrowserRequest = { action: 'layout', visible, bounds }
      const signature = JSON.stringify(payload)
      if (signature === lastSignature) return
      lastSignature = signature
      void client.request(payload).catch(() => {})
    })
  }

  const cancel = () => {
    cancelAnimationFrame(pendingFrame)
    pendingFrame = 0
  }

  return { schedule, cancel }
}

function hasCollapseAttributeMutation(records: readonly MutationRecord[]): boolean {
  return records.some(
    record =>
      record.type === 'attributes' &&
      (record.attributeName === 'data-information-collapsed' ||
        record.attributeName === 'data-navigation-collapsed'),
  )
}

function attachViewportObservers(
  element: HTMLDivElement,
  schedule: () => void,
  tracker: TransitionTracker,
): () => void {
  const onDividerActivity = (event: Event) => {
    if (
      event.target instanceof Element &&
      event.target.closest('.panel-divider, .workbench-divider') !== null
    ) {
      schedule()
    }
  }
  const shell = element.closest<HTMLElement>('.app-shell')
  const onShellTransitionRun = (event: TransitionEvent) => {
    const isInfoIsland =
      event.target instanceof HTMLElement && event.target.classList.contains('info-island')
    if (event.target === shell || isInfoIsland) tracker.start()
  }
  const onShellTransitionFinish = (event: TransitionEvent) => {
    if (event.target !== shell) return
    tracker.stop()
    schedule()
  }

  const resizeObserver = new ResizeObserver(schedule)
  resizeObserver.observe(element)
  const mutationObserver = new MutationObserver(records => {
    if (hasCollapseAttributeMutation(records)) tracker.start()
    else schedule()
  })
  mutationObserver.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: BODY_MUTATION_ATTRIBUTES,
  })

  document.addEventListener('pointerenter', onDividerActivity, true)
  document.addEventListener('pointerleave', onDividerActivity, true)
  document.addEventListener('focusin', onDividerActivity, true)
  document.addEventListener('focusout', onDividerActivity, true)
  shell?.addEventListener('transitionrun', onShellTransitionRun)
  shell?.addEventListener('transitionend', onShellTransitionFinish)
  shell?.addEventListener('transitioncancel', onShellTransitionFinish)
  window.addEventListener('resize', schedule)
  document.addEventListener('visibilitychange', schedule)

  return () => {
    resizeObserver.disconnect()
    mutationObserver.disconnect()
    document.removeEventListener('pointerenter', onDividerActivity, true)
    document.removeEventListener('pointerleave', onDividerActivity, true)
    document.removeEventListener('focusin', onDividerActivity, true)
    document.removeEventListener('focusout', onDividerActivity, true)
    shell?.removeEventListener('transitionrun', onShellTransitionRun)
    shell?.removeEventListener('transitionend', onShellTransitionFinish)
    shell?.removeEventListener('transitioncancel', onShellTransitionFinish)
    window.removeEventListener('resize', schedule)
    document.removeEventListener('visibilitychange', schedule)
  }
}

/** 保持原生 `WebContentsView` 与前端 `.browser-viewport` 几何及可见性同步。 */
export function useBrowserViewportSync({
  viewportRef,
  client,
  visibility,
  hasError,
  url,
}: BrowserViewportSyncOptions): void {
  useLayoutEffect(() => {
    const element = viewportRef.current
    if (element === null || client === undefined) return undefined
    // 非前台或错误态立即隐藏原生视图并卸载观察器，避免后台标签被流式对话重排反复唤醒。
    if (visibility !== 'foreground' || hasError) {
      void client.request({ action: 'layout', visible: false }).catch(() => {})
      return undefined
    }
    const scheduler = createLayoutScheduler(element, client, true, hasError)
    const tracker = createTransitionTracker(scheduler.schedule)
    const detachObservers = attachViewportObservers(element, scheduler.schedule, tracker)
    scheduler.schedule()
    return () => {
      scheduler.cancel()
      tracker.stop()
      detachObservers()
      void client.request({ action: 'layout', visible: false }).catch(() => {})
    }
  }, [client, hasError, url, viewportRef, visibility])
}
