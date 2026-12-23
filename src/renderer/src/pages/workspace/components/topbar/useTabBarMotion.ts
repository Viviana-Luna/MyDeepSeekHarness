/**
 * 顶部工作标签增删与重排的轻量动效控制器：在新增、关闭标签及解除连续关闭锁时，
 * 通过合成层 FLIP 驱动保留标签平滑让位，为新标签播放前沿展开、为关闭标签生成非交互退场残影，
 * 并在切换项目分组时播放克制的淡入衔接。
 * 运行在 renderer；持有 WAAPI 动画句柄与临时残影 DOM 节点，在隐藏、切组、减少动态或卸载时统一清理。
 */
import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'

/** 启用顶部标签栏增删与重排过渡所需的容器引用与布局信号。 */
export interface UseTabBarMotionOptions {
  /** 标签栏当前是否可见。 */
  readonly visible: boolean
  /** 当前展示的项目标签组标识；跨组切换时不跨项目 FLIP，改为轻淡切换。 */
  readonly groupKey: string | null
  /** 标签拓扑序列，用于驱动增删与重排的布局快照比对。 */
  readonly tabLayout: string
  /** 是否处于连续关闭宽度锁定状态；解锁时触发剩余标签平滑补位。 */
  readonly closeLocked: boolean
  /** 标签玻璃根容器引用（`.session-tab-glass`）。 */
  readonly rootRef: RefObject<HTMLDivElement | null>
  /** 非交互退场残影挂载容器引用（`.session-tab-ghost-layer`）。 */
  readonly ghostLayerRef: RefObject<HTMLDivElement | null>
}

interface TabUnitSnapshot {
  readonly id: string
  readonly element: HTMLElement
  readonly left: number
  readonly width: number
  readonly title: string
  readonly selected: boolean
  readonly memberIds: readonly string[]
}

interface MotionMemory {
  readonly groupKey: string | null
  readonly units: ReadonlyMap<string, TabUnitSnapshot>
  readonly memberIds: ReadonlySet<string>
}

interface ActiveGhost {
  readonly element: HTMLElement
  readonly animation: Animation
}

const APPLE_SMOOTH_EASE = 'cubic-bezier(0.2, 0.9, 0.2, 1)'
const APPLE_EXIT_EASE = 'cubic-bezier(0.32, 0, 0.67, 0)'
const TAB_GLIDE_MS = 230
const TAB_ENTER_MS = 220
const TAB_EXIT_MS = 170
const GROUP_FADE_MS = 160
const MIN_GLIDE_DELTA_PX = 0.75

function isReducedMotionPreferred(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

function readCurrentTranslateX(element: HTMLElement): number {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return 0
  const transform = window.getComputedStyle(element).transform
  if (!transform || transform === 'none') return 0
  if (typeof DOMMatrixReadOnly === 'function') {
    const matrix = new DOMMatrixReadOnly(transform)
    return Number.isFinite(matrix.m41) ? matrix.m41 : 0
  }
  return 0
}

function readUnitSnapshots(root: HTMLElement): ReadonlyMap<string, TabUnitSnapshot> {
  const result = new Map<string, TabUnitSnapshot>()
  const rootRect = root.getBoundingClientRect()
  const units = root.querySelectorAll<HTMLElement>('[data-tab-unit]')
  for (const element of units) {
    const id = element.dataset.tabUnit
    if (id === undefined || id === '') continue
    const useOffset = element.offsetWidth > 0
    const bounds = useOffset ? null : element.getBoundingClientRect()
    const left = useOffset ? element.offsetLeft : (bounds?.left ?? 0) - rootRect.left
    const width = useOffset ? element.offsetWidth : (bounds?.width ?? 0)
    const tabButton = element.querySelector<HTMLElement>('.session-tab')
    const titleNode = tabButton?.querySelector('span')
    const title = (titleNode?.textContent ?? tabButton?.textContent ?? '').trim()
    const selected = element.querySelector('.session-tab[aria-selected="true"]') !== null
    const memberIds = [...element.querySelectorAll<HTMLElement>('[data-session-tab]')]
      .map(node => node.dataset.sessionTab)
      .filter((value): value is string => value !== undefined && value !== '')
    result.set(id, { id, element, left, width, title, selected, memberIds })
  }
  return result
}

function collectMemberIds(units: ReadonlyMap<string, TabUnitSnapshot>): ReadonlySet<string> {
  const ids = new Set<string>()
  for (const unit of units.values()) {
    for (const memberId of unit.memberIds) ids.add(memberId)
  }
  return ids
}

function createMemory(groupKey: string | null, root: HTMLElement): MotionMemory {
  const units = readUnitSnapshots(root)
  return { groupKey, units, memberIds: collectMemberIds(units) }
}

function trackAnimation(
  running: Map<HTMLElement, Animation>,
  element: HTMLElement,
  animation: Animation,
): void {
  running.set(element, animation)
  void animation.finished
    .catch(() => undefined)
    .finally(() => {
      if (running.get(element) === animation) running.delete(element)
    })
}

function animateSurvivingUnit(
  running: Map<HTMLElement, Animation>,
  previous: TabUnitSnapshot,
  next: TabUnitSnapshot,
): void {
  const liveOffsetX = readCurrentTranslateX(next.element)
  running.get(next.element)?.cancel()
  running.delete(next.element)
  const deltaX = previous.left + previous.width / 2 + liveOffsetX - (next.left + next.width / 2)
  if (Math.abs(deltaX) <= MIN_GLIDE_DELTA_PX || typeof next.element.animate !== 'function') return
  const animation = next.element.animate(
    [
      { transform: `translate3d(${deltaX.toFixed(2)}px, 0, 0)` },
      { transform: 'translate3d(0, 0, 0)' },
    ],
    { duration: TAB_GLIDE_MS, easing: APPLE_SMOOTH_EASE },
  )
  trackAnimation(running, next.element, animation)
}

function animateNewUnit(running: Map<HTMLElement, Animation>, unit: TabUnitSnapshot): void {
  running.get(unit.element)?.cancel()
  running.delete(unit.element)
  if (typeof unit.element.animate !== 'function') return
  // 仅通过合成层裁切与透明度展开新标签，保持真实布局宽度立即可用且不缩放点击热区。
  const animation = unit.element.animate(
    [
      { opacity: 0, clipPath: 'inset(0 100% 0 0 round 13px)' },
      { opacity: 1, clipPath: 'inset(0 0% 0 0 round 13px)' },
    ],
    { duration: TAB_ENTER_MS, easing: APPLE_SMOOTH_EASE },
  )
  trackAnimation(running, unit.element, animation)
}

function spawnExitGhost(
  ghostLayer: HTMLDivElement | null,
  activeGhosts: Set<ActiveGhost>,
  closed: TabUnitSnapshot,
): void {
  if (ghostLayer === null || closed.width <= 0) return
  const ghost = document.createElement('div')
  ghost.className = 'session-tab-exit-ghost'
  ghost.setAttribute('aria-hidden', 'true')
  if (closed.selected) ghost.dataset.wasSelected = 'true'
  ghost.style.left = `${closed.left.toFixed(2)}px`
  ghost.style.width = `${closed.width.toFixed(2)}px`
  if (closed.title !== '') {
    const label = document.createElement('span')
    label.textContent = closed.title
    ghost.append(label)
  }
  if (typeof ghost.animate !== 'function') return
  ghostLayer.append(ghost)
  const animation = ghost.animate(
    [
      { opacity: 0.78, transform: 'scale(1)', clipPath: 'inset(0 0% 0 0% round 13px)' },
      { opacity: 0, transform: 'scale(0.94)', clipPath: 'inset(0 28% 0 28% round 13px)' },
    ],
    { duration: TAB_EXIT_MS, easing: APPLE_EXIT_EASE, fill: 'forwards' },
  )
  const record: ActiveGhost = { element: ghost, animation }
  activeGhosts.add(record)
  void animation.finished
    .catch(() => undefined)
    .finally(() => {
      activeGhosts.delete(record)
      ghost.remove()
    })
}

function animateGroupSwitch(running: Map<HTMLElement, Animation>, root: HTMLElement): void {
  const group = root.querySelector<HTMLElement>('.session-tab-group')
  if (group === null || typeof group.animate !== 'function') return
  running.get(group)?.cancel()
  const animation = group.animate(
    [
      { opacity: 0.76, transform: 'translate3d(0, 2px, 0)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0)' },
    ],
    { duration: GROUP_FADE_MS, easing: APPLE_SMOOTH_EASE },
  )
  trackAnimation(running, group, animation)
}

function clearRunningMotion(running: Map<HTMLElement, Animation>, ghosts: Set<ActiveGhost>): void {
  for (const animation of running.values()) animation.cancel()
  running.clear()
  for (const ghost of ghosts) {
    ghost.animation.cancel()
    ghost.element.remove()
  }
  ghosts.clear()
}

function applySameGroupDiff(options: {
  readonly previous: MotionMemory
  readonly next: MotionMemory
  readonly nextRootWidth: number
  readonly running: Map<HTMLElement, Animation>
  readonly ghosts: Set<ActiveGhost>
  readonly ghostLayer: HTMLDivElement | null
}): void {
  const { previous, next, nextRootWidth, running, ghosts, ghostLayer } = options
  for (const [id, unit] of next.units) {
    const prevUnit = previous.units.get(id)
    if (prevUnit !== undefined) {
      animateSurvivingUnit(running, prevUnit, unit)
      continue
    }
    const isTrulyNew =
      previous.units.size > 0 && unit.memberIds.every(memberId => !previous.memberIds.has(memberId))
    if (isTrulyNew) {
      animateNewUnit(running, unit)
    }
  }
  for (const [id, prevUnit] of previous.units) {
    if (next.units.has(id)) continue
    const isTrulyClosed = prevUnit.memberIds.every(memberId => !next.memberIds.has(memberId))
    // 溢出态关闭最右侧标签时轨道会立刻收缩，跳过完全落在新轨道之外的离屏残影动画。
    const withinTrack = nextRootWidth <= 0 || prevUnit.left < nextRootWidth - 0.5
    if (isTrulyClosed && withinTrack) {
      spawnExitGhost(ghostLayer, ghosts, prevUnit)
    }
  }
}

/**
 * 协调顶部标签栏在新增、关闭、连续关闭解锁及项目切组时的动画。
 * 必须在 `useSessionTabGlass` 更新 `--session-tab-width` 之后调用，以读取最新目标几何。
 */
export function useTabBarMotion(options: UseTabBarMotionOptions): void {
  const { visible, groupKey, tabLayout, closeLocked, rootRef, ghostLayerRef } = options
  const memoryRef = useRef<MotionMemory | null>(null)
  const runningRef = useRef<Map<HTMLElement, Animation>>(new Map())
  const ghostsRef = useRef<Set<ActiveGhost>>(new Set())

  useEffect(() => {
    const running = runningRef.current
    const ghosts = ghostsRef.current
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return () => {
        clearRunningMotion(running, ghosts)
      }
    }
    const media = window.matchMedia('(prefers-reduced-motion: reduce)')
    const onMotionChange = () => {
      if (media.matches) clearRunningMotion(running, ghosts)
    }
    media.addEventListener('change', onMotionChange)
    return () => {
      media.removeEventListener('change', onMotionChange)
      clearRunningMotion(running, ghosts)
    }
  }, [])

  useLayoutEffect(() => {
    const root = rootRef.current
    const running = runningRef.current
    const ghosts = ghostsRef.current
    if (!visible || root === null) {
      clearRunningMotion(running, ghosts)
      memoryRef.current = null
      return
    }
    const next = createMemory(groupKey, root)
    const previous = memoryRef.current
    memoryRef.current = next
    if (previous === null || isReducedMotionPreferred() || root.dataset.reordering === 'true') {
      if (isReducedMotionPreferred()) clearRunningMotion(running, ghosts)
      return
    }
    if (previous.groupKey !== groupKey) {
      clearRunningMotion(running, ghosts)
      animateGroupSwitch(running, root)
      return
    }
    applySameGroupDiff({
      previous,
      next,
      nextRootWidth: root.getBoundingClientRect().width,
      running,
      ghosts,
      ghostLayer: ghostLayerRef.current,
    })
  }, [closeLocked, ghostLayerRef, groupKey, rootRef, tabLayout, visible])
}
