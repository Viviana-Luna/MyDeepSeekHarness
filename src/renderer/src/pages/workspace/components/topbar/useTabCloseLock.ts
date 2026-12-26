/**
 * 顶部工作标签连续关闭锁定 Hook：当用户通过指针点击标签关闭按钮时，
 * 在光标仍停留在标签栏期间临时锁定各标签当前宽度、溢出按钮布局及顶栏可见态，
 * 避免剩余标签瞬间拉宽或顶栏突然收起，方便在同一位置连续点击关闭；
 * 一旦光标离开标签栏、窗口失焦/缩放、新增标签、切换分组或标签全部清空，立即解除锁定。
 * 运行在 renderer；仅在锁定态下挂载全局指针边界检测与失焦监听，解锁或卸载时自动清理。
 */
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'

/** 传给 `useSessionTabGlass` 的标签关闭锁定只读视图。 */
export interface TabCloseLockView {
  readonly lockedWidth: number | null
  readonly lockedOverflow: boolean | null
  readonly lockedTabCount: number | null
  readonly onResizeUnlock: () => void
}

/** 顶部标签连续关闭锁定的控制句柄。 */
export interface TabCloseLockController extends TabCloseLockView {
  readonly locked: boolean
  readonly isPointerInside: () => boolean
  readonly lockForClose: (
    strip: HTMLElement | null,
    root: HTMLElement | null,
    currentOverflow: boolean,
  ) => void
  readonly unlock: () => void
  readonly handleFramePointerEnter: () => void
  readonly handleFramePointerLeave: () => void
}

interface LockSnapshot {
  readonly width: number | null
  readonly overflow: boolean
  readonly stripWidth: number
  readonly tabCount: number
}

const POINTER_BOUNDARY_SLACK_PX = 4

function readCurrentTabWidth(strip: HTMLElement | null, root: HTMLElement | null): number | null {
  const fromVar = root ? Number.parseFloat(root.style.getPropertyValue('--session-tab-width')) : NaN
  if (Number.isFinite(fromVar) && fromVar >= 96) return fromVar
  if (root) {
    for (const shell of root.querySelectorAll<HTMLElement>('.session-tab-shell')) {
      const shellWidth = shell.getBoundingClientRect().width
      if (Number.isFinite(shellWidth) && shellWidth >= 96) return shellWidth
    }
  }
  if (strip && strip.clientWidth > 0) {
    const count = Math.max(1, root?.querySelectorAll('.session-tab').length ?? 1)
    const style = getComputedStyle(strip)
    const available =
      strip.clientWidth -
      (Number.parseFloat(style.paddingLeft) || 0) -
      (Number.parseFloat(style.paddingRight) || 0)
    if (available > 0) return Math.max(96, available / count)
  }
  return null
}

function isPointInsideRect(x: number, y: number, rect: DOMRect): boolean {
  return (
    x >= rect.left - POINTER_BOUNDARY_SLACK_PX &&
    x <= rect.right + POINTER_BOUNDARY_SLACK_PX &&
    y >= rect.top - POINTER_BOUNDARY_SLACK_PX &&
    y <= rect.bottom + POINTER_BOUNDARY_SLACK_PX
  )
}

function useLockedWindowGuard(
  active: boolean,
  frameRef: RefObject<HTMLDivElement | null>,
  pointerInsideRef: { current: boolean },
  unlock: () => void,
): void {
  // 仅在锁定态监听窗口失焦、缩放及全局指针越界，兜底 Windows 标题栏区域偶发丢失 pointerleave 的情况。
  useEffect(() => {
    if (!active) return
    const handlePointerMove = (event: PointerEvent): void => {
      const frame = frameRef.current
      if (frame === null) {
        unlock()
        return
      }
      const rect = frame.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      if (!isPointInsideRect(event.clientX, event.clientY, rect)) {
        pointerInsideRef.current = false
        unlock()
      }
    }
    const handleBlurOrResize = (): void => {
      pointerInsideRef.current = false
      unlock()
    }
    window.addEventListener('pointermove', handlePointerMove, { passive: true })
    window.addEventListener('blur', handleBlurOrResize)
    window.addEventListener('resize', handleBlurOrResize)
    return () => {
      window.removeEventListener('pointermove', handlePointerMove)
      window.removeEventListener('blur', handleBlurOrResize)
      window.removeEventListener('resize', handleBlurOrResize)
    }
  }, [active, frameRef, pointerInsideRef, unlock])
}

function useTabCloseAutoUnlock(input: {
  readonly visible: boolean
  readonly groupKey: string | null
  readonly tabCount: number
  readonly lockRef: { current: LockSnapshot | null }
  readonly holdChangeRef: { current: ((held: boolean) => void) | undefined }
  readonly unlock: () => void
}): void {
  const { visible, groupKey, tabCount, lockRef, holdChangeRef, unlock } = input
  const prevCountRef = useRef(tabCount)
  const prevGroupRef = useRef(groupKey)

  useEffect(() => {
    const previousCount = prevCountRef.current
    const previousGroup = prevGroupRef.current
    prevCountRef.current = tabCount
    prevGroupRef.current = groupKey
    if (lockRef.current === null) return
    if (!visible || tabCount === 0 || tabCount > previousCount || previousGroup !== groupKey) {
      unlock()
    }
  }, [groupKey, lockRef, tabCount, unlock, visible])

  useEffect(
    () => () => {
      if (lockRef.current === null) return
      lockRef.current = null
      holdChangeRef.current?.(false)
    },
    [holdChangeRef, lockRef],
  )
}

/** 管理顶部工作标签栏在指针连续关闭期间的宽度锁定与顶栏保活生命周期。 */
export function useTabCloseLock(input: {
  readonly frameRef: RefObject<HTMLDivElement | null>
  readonly visible: boolean
  readonly groupKey: string | null
  readonly tabCount: number
  readonly onHoldVisibleChange?: ((held: boolean) => void) | undefined
}): TabCloseLockController {
  const { frameRef, visible, groupKey, tabCount, onHoldVisibleChange } = input
  const [lock, setLock] = useState<LockSnapshot | null>(null)
  const lockRef = useRef<LockSnapshot | null>(null)
  lockRef.current = lock
  const pointerInsideRef = useRef(false)
  const holdChangeRef = useRef(onHoldVisibleChange)
  holdChangeRef.current = onHoldVisibleChange
  const tabCountRef = useRef(tabCount)
  tabCountRef.current = tabCount

  const unlock = useCallback(() => {
    if (lockRef.current === null) return
    lockRef.current = null
    setLock(null)
    holdChangeRef.current?.(false)
  }, [])

  const lockForClose = useCallback(
    (strip: HTMLElement | null, root: HTMLElement | null, currentOverflow: boolean) => {
      pointerInsideRef.current = true
      if (lockRef.current !== null) return
      const width = readCurrentTabWidth(strip, root)
      const next: LockSnapshot = {
        width,
        overflow: currentOverflow,
        stripWidth: strip?.clientWidth ?? 0,
        tabCount: Math.max(1, root?.querySelectorAll('.session-tab').length ?? tabCountRef.current),
      }
      lockRef.current = next
      setLock(next)
      holdChangeRef.current?.(true)
    },
    [],
  )

  const handleFramePointerEnter = useCallback(() => {
    pointerInsideRef.current = true
  }, [])

  const handleFramePointerLeave = useCallback(() => {
    pointerInsideRef.current = false
    unlock()
  }, [unlock])

  const isPointerInside = useCallback(() => pointerInsideRef.current, [])

  const onResizeUnlock = useCallback(() => {
    const current = lockRef.current
    if (current === null) return
    const strip = frameRef.current?.querySelector<HTMLElement>('.session-tabs')
    if (strip && current.stripWidth > 0 && Math.abs(strip.clientWidth - current.stripWidth) <= 1) {
      return
    }
    unlock()
  }, [frameRef, unlock])

  useTabCloseAutoUnlock({ visible, groupKey, tabCount, lockRef, holdChangeRef, unlock })
  useLockedWindowGuard(lock !== null, frameRef, pointerInsideRef, unlock)

  return {
    locked: lock !== null,
    lockedWidth: lock?.width ?? null,
    lockedOverflow: lock?.overflow ?? null,
    lockedTabCount: lock?.tabCount ?? null,
    isPointerInside,
    lockForClose,
    unlock,
    onResizeUnlock,
    handleFramePointerEnter,
    handleFramePointerLeave,
  }
}
