import {
  createTabGlass,
  createTabGlassFilterToggle,
  measureInitialTabGlass,
  resolveTabGlassQuality,
  scaleTabGlass,
} from '../../../../shared/ui/tab-glass.ts'
import { useLayoutEffect, useRef, useState } from 'react'
import {
  computeTabLensPaint,
  computeTabStripScrollState,
  handleTabStripWheel,
  readAncestorTranslateX,
  revealTabInStrip,
  stepTabLensMotion,
  TAB_MAP_RESIZE_DEBOUNCE_MS,
  TAB_MAP_THROTTLE_MS,
} from './tab-glass-physics.ts'
import type { TabCloseLockView } from './useTabCloseLock.ts'

/** 透镜与标签共用一次拖动；松手才提交顺序，点击仍由会话导航处理。 */
export function useSessionTabGlass(
  visible: boolean,
  selectedId: string | null,
  tabLayout: string,
  onMove: (id: string, index: number) => void,
  onDrag?: (
    id: string,
    x: number,
    y: number,
    phase: 'detach' | 'move' | 'drop' | 'cancel',
  ) => boolean,
  closeLock?: TabCloseLockView,
) {
  const stripRef = useRef<HTMLDivElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const materialRef = useRef<HTMLDivElement>(null)
  const defsRef = useRef<HTMLDivElement>(null)
  const lensRef = useRef<HTMLDivElement>(null)
  const [scrollState, setScrollState] = useState({
    overflow: false,
    canScrollLeft: false,
    canScrollRight: false,
  })
  const synchronize = useRef<(() => void) | null>(null)
  const reorder = useRef(onMove)
  reorder.current = onMove
  const dragAction = useRef(onDrag)
  dragAction.current = onDrag
  const closeLockRef = useRef(closeLock)
  closeLockRef.current = closeLock

  useLayoutEffect(() => {
    const strip = stripRef.current,
      root = rootRef.current,
      filtered = materialRef.current
    const defsHost = defsRef.current,
      lens = lensRef.current
    if (
      !visible ||
      strip === null ||
      root === null ||
      filtered === null ||
      defsHost === null ||
      lens === null
    )
      return
    const reduced = matchMedia('(prefers-reduced-motion: reduce)')
    const isReduced = () => reduced.matches
    const tabs = () => [...root.querySelectorAll<HTMLButtonElement>('.session-tab')]
    const syncTabWidthVar = () => {
      const style = getComputedStyle(strip)
      const availableWidth =
        strip.clientWidth -
        Number.parseFloat(style.paddingLeft) -
        Number.parseFloat(style.paddingRight)
      const naturalWidth = Math.max(96, availableWidth / Math.max(1, tabs().length))
      const lockedWidth = closeLockRef.current?.lockedWidth ?? null
      const tabWidth =
        lockedWidth !== null && lockedWidth > 0 ? Math.min(lockedWidth, naturalWidth) : naturalWidth
      root.style.setProperty('--session-tab-width', `${String(tabWidth)}px`)
    }
    syncTabWidthVar()
    const initial = measureInitialTabGlass(root, '.session-tab[aria-selected="true"]', 150, true)
    const engine = createTabGlass(
      { container: root, filtered, defsHost, shadow: lens },
      initial.width,
      26,
      initial.quality,
    )
    const regions = [...defsHost.querySelectorAll<SVGElement>('[data-lens]')]
    const syncMaterialFilter = createTabGlassFilterToggle(filtered, defsHost)
    let x = 0,
      target = 0,
      velocity = 0,
      currentWidth = initial.width,
      targetWidth = initial.width,
      widthVelocity = 0,
      contentWidth = 1
    let pressure = 0,
      pressureTarget = 0,
      bulge = 0,
      frame = 0,
      previous = 0,
      dragFrame = 0
    let lastStrength = -1,
      lastAberration = -1,
      lastSpecular = -1
    let lastMapWidth = initial.hasTarget ? initial.width : 0,
      lastMapQuality = initial.hasTarget ? initial.quality : 0,
      lastMapAt = 0,
      mapTimer: number | null = null
    let lastId: string | null = null,
      lastGroupKey: string | null = null,
      pointer = -1,
      offset = 0,
      moved = 0,
      startPointerX = 0
    let startPointerY = 0,
      lastPointerX = 0,
      lastPointerY = 0
    let dragged: HTMLButtonElement | null = null,
      fromIndex = -1,
      toIndex = -1
    let suppressClick = false,
      skipMotion = false,
      detached = false
    const refreshScrollState = () => {
      const next = computeTabStripScrollState({
        strip,
        tabCount: tabs().length,
        lockedOverflow: closeLockRef.current?.lockedOverflow ?? null,
      })
      setScrollState(current =>
        current.overflow === next.overflow &&
        current.canScrollLeft === next.canScrollLeft &&
        current.canScrollRight === next.canScrollRight
          ? current
          : next,
      )
    }
    const scrollSurface = strip.parentElement ?? strip
    const wheel = (event: WheelEvent) => {
      handleTabStripWheel(strip, event)
    }
    const reveal = (tab: HTMLElement, translateX = 0) => {
      revealTabInStrip(strip, tab, translateX)
    }
    const focus = (event: FocusEvent) => {
      if (event.target instanceof HTMLElement) {
        const tab = event.target.closest<HTMLElement>('.session-tab-shell')
        if (tab !== null) reveal(tab, readAncestorTranslateX(tab, root))
      }
    }
    const units = () => [...root.querySelectorAll<HTMLElement>('[data-tab-unit]')]
    const unitFor = (tab: HTMLElement) => tab.closest<HTMLElement>('[data-tab-unit]')!
    const center = (item: HTMLElement) => {
      const unit = unitFor(item)
      const shell = item.parentElement
      return (
        unit.offsetLeft +
        (item === unit
          ? unit.offsetWidth / 2
          : (shell?.offsetLeft ?? 0) + (shell?.offsetWidth ?? 0) / 2)
      )
    }
    const paint = () => {
      const materialBounds = filtered.getBoundingClientRect()
      const rootBounds = root.getBoundingClientRect()
      contentWidth = Math.max(1, materialBounds.width)
      // 标签中心相对 root，滤镜位置相对扩展后的材质盒；外沿由引擎换算回 root。
      const materialOffset = materialBounds.left - rootBounds.left
      const framePaint = computeTabLensPaint({
        x,
        currentWidth,
        pressure,
        bulge,
        trackWidth: rootBounds.width,
        contentWidth,
        lastMapWidth,
        reducedMotion: isReduced(),
      })
      engine.setPosition((framePaint.paintedX - materialOffset) / contentWidth, 0.5)
      if (
        Math.abs(framePaint.strength - lastStrength) > 1e-4 ||
        Math.abs(framePaint.chromaticAberration - lastAberration) > 1e-4 ||
        Math.abs(framePaint.specular - lastSpecular) > 1e-4
      ) {
        lastStrength = framePaint.strength
        lastAberration = framePaint.chromaticAberration
        lastSpecular = framePaint.specular
        engine.setOptions({
          strength: framePaint.strength,
          chromaticAberration: framePaint.chromaticAberration,
          specular: framePaint.specular,
        })
      }
      scaleTabGlass(lens, regions, framePaint.scaleX, framePaint.scaleY)
    }
    const draw = (time: number) => {
      const dt = previous === 0 ? 1 / 60 : Math.min((time - previous) / 1000, 0.025)
      previous = time
      const stepped = stepTabLensMotion({
        state: { x, velocity, currentWidth, widthVelocity, pressure, bulge },
        targetX: target,
        targetWidth,
        pressureTarget,
        dt,
        pointerActive: pointer >= 0,
        reducedMotion: isReduced(),
      })
      ;({ x, velocity, currentWidth, widthVelocity, pressure, bulge } = stepped.state)
      if (stepped.moving) lens.dataset.moving = 'true'
      else delete lens.dataset.moving
      if (!stepped.settled) frame = requestAnimationFrame(draw)
      else {
        frame = 0
        previous = 0
        // 宽度弹簧落定后再按最终目标宽度重建一次位移图，避开动画期间主线程 PNG 编码掉帧。
        if (Math.abs(targetWidth - lastMapWidth) >= 1) {
          scheduleMapResize(targetWidth, resolveTabGlassQuality(targetWidth), false)
        }
      }
      paint()
    }
    const wake = () => {
      if (isReduced()) {
        cancelAnimationFrame(frame)
        frame = 0
        previous = 0
        x = target
        velocity = 0
        currentWidth = targetWidth
        widthVelocity = 0
        bulge = 0
        pressure = pressureTarget
        delete lens.dataset.moving
        paint()
      } else if (frame === 0) frame = requestAnimationFrame(draw)
    }
    engine.onMap = () => {
      if (!lens.hidden) paint()
    }
    const scheduleMapResize = (nextWidth: number, nextQuality: number, trailingOnly: boolean) => {
      if (
        lastMapWidth !== 0 &&
        Math.abs(nextWidth - lastMapWidth) < 1 &&
        nextQuality === lastMapQuality
      ) {
        return
      }
      const applyMap = () => {
        mapTimer = null
        lastMapAt = performance.now()
        lastMapWidth = targetWidth
        const latestQuality = resolveTabGlassQuality(targetWidth)
        lastMapQuality = latestQuality
        engine.setOptions({ width: targetWidth, quality: latestQuality })
      }
      const now = performance.now()
      // 离散落位按 120ms 前后沿节流；连续改窗或侧栏过渡期间只做尾沿防抖，避免每帧编码 PNG。
      if (!trailingOnly && (lastMapWidth === 0 || now - lastMapAt >= TAB_MAP_THROTTLE_MS)) {
        if (mapTimer !== null) window.clearTimeout(mapTimer)
        applyMap()
        return
      }
      if (mapTimer !== null) window.clearTimeout(mapTimer)
      mapTimer = window.setTimeout(
        () => {
          mapTimer = null
          if (root.dataset.noActiveTab === 'true') return
          applyMap()
          paint()
        },
        trailingOnly ? TAB_MAP_RESIZE_DEBOUNCE_MS : TAB_MAP_THROTTLE_MS,
      )
    }
    const sync = (fromResize = false) => {
      refreshScrollState()
      const active = root.querySelector<HTMLButtonElement>('.session-tab[aria-selected="true"]')
      lens.hidden = active === null
      if (active === null) {
        // DOM 中找不到选中标签时同步关闭材质滤镜与透镜状态，避免轨道残留空白胶囊轮廓。
        root.dataset.noActiveTab = 'true'
        syncMaterialFilter(false)
        if (mapTimer !== null) {
          window.clearTimeout(mapTimer)
          mapTimer = null
        }
        delete lens.dataset.moving
        delete lens.dataset.pressed
        cancelAnimationFrame(frame)
        frame = 0
        previous = 0
        velocity = 0
        widthVelocity = 0
        pressure = 0
        pressureTarget = 0
        bulge = 0
        lastId = null
        return
      }
      delete root.dataset.noActiveTab
      const id = active.dataset.sessionTab ?? null
      const groupNode = root.querySelector<HTMLElement>('.session-tab-group')
      const groupKey =
        groupNode?.dataset.tabGroupId ?? groupNode?.getAttribute('aria-label') ?? null
      const groupChanged = lastGroupKey !== null && groupKey !== null && groupKey !== lastGroupKey
      lastGroupKey = groupKey
      // Windows 分数缩放下 offsetWidth/offsetLeft 会取整；静止几何使用同一套浮点坐标，
      // 同时剥离 useTabBarMotion 在 [data-tab-unit] 上播放的 WAAPI translate3d FLIP 位移，
      // 防止补位动画中途触发 sync / ResizeObserver 时把透镜目标永久锁在半途错位处。
      const activeShell = active.parentElement ?? active
      const activeTranslateX = readAncestorTranslateX(activeShell, root)
      const activeBounds = activeShell.getBoundingClientRect()
      const rootBounds = root.getBoundingClientRect()
      const nextWidth = activeBounds.width
      const nextContentWidth = filtered.getBoundingClientRect().width
      const shapeResized = Math.abs(targetWidth - nextWidth) > 0.05
      const resized = shapeResized || contentWidth !== nextContentWidth
      targetWidth = nextWidth
      contentWidth = Math.max(1, nextContentWidth)
      target = activeBounds.left - activeTranslateX + activeBounds.width / 2 - rootBounds.left
      const singleTab = tabs().length === 1
      const snapped = lastId === null || groupChanged || skipMotion || (shapeResized && singleTab)
      if (snapped) {
        x = target
        velocity = 0
        currentWidth = targetWidth
        widthVelocity = 0
        bulge = 0
        scheduleMapResize(targetWidth, resolveTabGlassQuality(targetWidth), false)
      } else if (fromResize) {
        // 窗口或侧栏伸缩时宽度立即贴合轨道，若透镜未在标签间滑动则同步居中并防抖重建贴图。
        currentWidth = targetWidth
        widthVelocity = 0
        if (frame === 0) {
          x = target
          velocity = 0
        }
        scheduleMapResize(targetWidth, resolveTabGlassQuality(targetWidth), true)
      } else if (isReduced()) {
        currentWidth = targetWidth
        widthVelocity = 0
        scheduleMapResize(targetWidth, resolveTabGlassQuality(targetWidth), false)
      } else if (!shapeResized && lastMapWidth === 0) {
        scheduleMapResize(targetWidth, resolveTabGlassQuality(targetWidth), false)
      }
      skipMotion = false
      if (id !== lastId || resized) {
        reveal(activeShell, activeTranslateX)
      }
      lastId = id
      if ((snapped || (fromResize && frame === 0)) && !isReduced()) {
        cancelAnimationFrame(frame)
        frame = 0
        previous = 0
        delete lens.dataset.moving
        paint()
        if (Math.abs(pressureTarget - pressure) > 0.002) wake()
      } else {
        wake()
      }
      syncMaterialFilter(true)
      refreshScrollState()
    }
    const clearDrag = () => {
      for (const unit of units()) {
        unit.style.transform = ''
        delete unit.dataset.dragging
        delete unit.dataset.detached
      }
      for (const tab of tabs()) {
        const shell = tab.parentElement
        if (shell === null) continue
        shell.style.transform = ''
        delete shell.dataset.dragging
        delete shell.dataset.pressed
        delete shell.dataset.detached
      }
      delete root.dataset.reordering
      root.style.removeProperty('--tab-drop-left')
      root.style.removeProperty('--tab-drop-width')
    }
    const release = (cancelled: boolean) => {
      if (pointer < 0) return
      if (dragFrame !== 0) {
        cancelAnimationFrame(dragFrame)
        dragFrame = 0
        // 松手前补算待执行帧的最终落位，避免同帧内 pointermove + pointerup 丢失目标索引。
        if (!cancelled && !detached && moved > 4) applyDragLayout()
      }
      const captured = pointer
      pointer = -1
      pressureTarget = 0
      velocity = 0
      delete lens.dataset.pressed
      if (strip.hasPointerCapture?.(captured)) strip.releasePointerCapture?.(captured)
      suppressClick = moved > 4
      const id = dragged?.dataset.sessionTab
      const targetIndex = units()[toIndex] === undefined ? -1 : toIndex
      clearDrag()
      dragged = null
      const dropped =
        id !== undefined && detached
          ? dragAction.current?.(id, lastPointerX, lastPointerY, cancelled ? 'cancel' : 'drop')
          : false
      if (!cancelled && !detached && !dropped && moved > 4 && id !== undefined && targetIndex >= 0)
        reorder.current(id, targetIndex)
      sync()
    }
    const down = (event: PointerEvent) => {
      if (event.button !== 0 || !event.isPrimary || !(event.target instanceof Element)) return
      suppressClick = false
      detached = false
      const tab = event.target.closest<HTMLButtonElement>('.session-tab')
      if (tab === null) return
      dragged = tab
      fromIndex = units().indexOf(unitFor(tab))
      toIndex = fromIndex
      pointer = event.pointerId
      offset = event.clientX - root.getBoundingClientRect().left - center(unitFor(tab))
      moved = 0
      startPointerX = lastPointerX = event.clientX
      startPointerY = lastPointerY = event.clientY
      velocity = 0
      pressureTarget = tab.getAttribute('aria-selected') === 'true' ? 1 : 0
      if (pressureTarget) lens.dataset.pressed = 'true'
      if (tab.parentElement !== null) tab.parentElement.dataset.pressed = 'true'
      // 不在 pointerdown 里编程调用 tab.focus()：从输入框切到鼠标点标签会继承 :focus-visible 并画出蓝框；
      // 达到拖动阈值后由 move() 负责捕获指针与拦截默认行为。
      wake()
    }
    const applyDragLayout = () => {
      dragFrame = 0
      if (pointer < 0 || dragged === null || detached) return
      const options = units(),
        first = options[0],
        last = options.at(-1)
      if (first === undefined || last === undefined) return
      const bounds = strip.getBoundingClientRect()
      if (lastPointerX < bounds.left + 32) strip.scrollLeft -= 16
      else if (lastPointerX > bounds.right - 32) strip.scrollLeft += 16
      const movingUnit = unitFor(dragged)
      const halfWidth = movingUnit.offsetWidth / 2
      const dragCenter = Math.max(
        first.offsetLeft + halfWidth,
        Math.min(
          last.offsetLeft + last.offsetWidth - halfWidth,
          lastPointerX - root.getBoundingClientRect().left - offset,
        ),
      )
      toIndex = options.reduce(
        (best, tab, index) =>
          Math.abs(center(tab) - dragCenter) < Math.abs(center(options[best]!) - dragCenter)
            ? index
            : best,
        0,
      )
      root.dataset.reordering = 'true'
      const targetUnit = options[toIndex]!
      const marker =
        fromIndex < toIndex
          ? targetUnit.offsetLeft + targetUnit.offsetWidth - movingUnit.offsetWidth
          : targetUnit.offsetLeft
      root.style.setProperty('--tab-drop-left', `${marker}px`)
      root.style.setProperty('--tab-drop-width', `${movingUnit.offsetWidth}px`)
      options.forEach((unit, index) => {
        const shift =
          unit === movingUnit
            ? dragCenter - center(unit)
            : index > fromIndex && index <= toIndex
              ? -movingUnit.offsetWidth
              : index < fromIndex && index >= toIndex
                ? movingUnit.offsetWidth
                : 0
        unit.style.transform = `translateX(${shift}px)`
        if (unit === movingUnit) unit.dataset.dragging = 'true'
        const selected = unit.querySelector<HTMLElement>('.session-tab[aria-selected="true"]')
        if (selected) x = center(selected) + shift
      })
      paint()
    }
    const move = (event: PointerEvent) => {
      if (event.pointerId !== pointer || dragged === null) return
      lastPointerX = event.clientX
      lastPointerY = event.clientY
      moved = Math.max(
        moved,
        Math.hypot(event.clientX - startPointerX, event.clientY - startPointerY),
      )
      if (moved <= 4) return
      // 达到拖动阈值后才捕获，保留普通点击的原始按钮目标。
      if (!strip.hasPointerCapture(pointer)) strip.setPointerCapture(pointer)
      if (!detached && event.clientY - startPointerY > 10) {
        detached = true
        if (dragFrame !== 0) {
          cancelAnimationFrame(dragFrame)
          dragFrame = 0
        }
        clearDrag()
        unitFor(dragged).dataset.detached = 'true'
        if (dragged.dataset.sessionTab)
          dragAction.current?.(dragged.dataset.sessionTab, event.clientX, event.clientY, 'detach')
      }
      if (detached) {
        if (dragged.dataset.sessionTab)
          dragAction.current?.(dragged.dataset.sessionTab, event.clientX, event.clientY, 'move')
        event.preventDefault()
        return
      }
      // 拖动重排和滤镜重绘合并到下一渲染帧，避免高回报率鼠标在单帧内重复触发布局计算。
      if (dragFrame === 0) dragFrame = requestAnimationFrame(applyDragLayout)
      event.preventDefault()
    }
    const end = (event: PointerEvent) => {
      if (event.pointerId === pointer) release(event.type !== 'pointerup')
    }
    const click = (event: MouseEvent) => {
      if (suppressClick && event.detail > 0) {
        suppressClick = false
        event.preventDefault()
        event.stopPropagation()
      } else {
        suppressClick = false
        skipMotion = event.detail === 0
      }
    }
    const cancel = () => {
      release(true)
    }
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && pointer >= 0) {
        event.preventDefault()
        cancel()
      }
    }
    const resync = (fromResize = false) => {
      if (pointer >= 0) return
      syncTabWidthVar()
      sync(fromResize)
    }
    const handleObservedResize = () => {
      closeLockRef.current?.onResizeUnlock()
      resync(true)
    }
    synchronize.current = () => {
      resync(false)
    }
    resync(false)
    const observer = new ResizeObserver(handleObservedResize)
    observer.observe(filtered)
    observer.observe(strip)
    strip.addEventListener('scroll', refreshScrollState, { passive: true })
    strip.addEventListener('scrollend', refreshScrollState, { passive: true })
    scrollSurface.addEventListener('wheel', wheel, { passive: false })
    strip.addEventListener('focusin', focus)
    reduced.addEventListener('change', wake)
    strip.addEventListener('pointerdown', down)
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', end)
    window.addEventListener('pointercancel', end)
    strip.addEventListener('lostpointercapture', end)
    strip.addEventListener('click', click, true)
    window.addEventListener('blur', cancel)
    window.addEventListener('resize', cancel)
    window.addEventListener('keydown', keydown)
    return () => {
      synchronize.current = null
      observer.disconnect()
      if (mapTimer !== null) {
        window.clearTimeout(mapTimer)
        mapTimer = null
      }
      cancelAnimationFrame(dragFrame)
      reduced.removeEventListener('change', wake)
      strip.removeEventListener('scroll', refreshScrollState)
      strip.removeEventListener('scrollend', refreshScrollState)
      scrollSurface.removeEventListener('wheel', wheel)
      strip.removeEventListener('focusin', focus)
      strip.removeEventListener('pointerdown', down)
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', end)
      window.removeEventListener('pointercancel', end)
      strip.removeEventListener('lostpointercapture', end)
      strip.removeEventListener('click', click, true)
      window.removeEventListener('blur', cancel)
      window.removeEventListener('resize', cancel)
      window.removeEventListener('keydown', keydown)
      if (pointer >= 0 && strip.hasPointerCapture?.(pointer)) strip.releasePointerCapture?.(pointer)
      if (detached && dragged?.dataset.sessionTab)
        dragAction.current?.(dragged.dataset.sessionTab, lastPointerX, lastPointerY, 'cancel')
      cancelAnimationFrame(frame)
      engine.onMap = null
      engine.destroy()
      clearDrag()
      delete root.dataset.noActiveTab
      lens.style.transform = ''
      delete lens.dataset.moving
      delete lens.dataset.pressed
    }
  }, [visible])

  useLayoutEffect(() => {
    synchronize.current?.()
  }, [selectedId, tabLayout, closeLock?.lockedWidth, closeLock?.lockedOverflow])
  const scrollByPage = (direction: -1 | 1) => {
    const strip = stripRef.current
    const instant = matchMedia('(prefers-reduced-motion: reduce)').matches
    strip?.scrollBy({
      left: direction * Math.max(150, strip.clientWidth * 0.75),
      behavior: instant ? 'instant' : 'smooth',
    })
  }
  return { stripRef, rootRef, materialRef, defsRef, lensRef, ...scrollState, scrollByPage }
}
