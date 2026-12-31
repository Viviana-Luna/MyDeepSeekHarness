/**
 * 弹性按压的 React Hook 绑定层：将 `PressSession` 与 `ElasticPressMotion` 接入组件生命周期，
 * 并在节点挂载期间写入 `data-elastic-managed="true"` 防止与全局按压委托重复施力。
 * 运行在 renderer；卸载、替换节点或禁用时自动释放事件监听与动画帧。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type Ref,
  type RefCallback,
  type RefObject,
} from 'react'

import { ElasticPressMotion } from './elasticPressMotion.ts'
import { isPressDisabled, prefersReducedMotion, PressSession } from './elasticPressSession.ts'

/** 绑定到目标交互节点上的指针与捕获点击处理器。 */
export interface ElasticPressHandlers<T extends HTMLElement = HTMLElement> {
  readonly onPointerDown: (event: ReactPointerEvent<T>) => void
  readonly onPointerEnter: (event: ReactPointerEvent<T>) => void
  readonly onPointerLeave: (event: ReactPointerEvent<T>) => void
  readonly onClickCapture: (event: ReactMouseEvent<T>) => void
}

/** `useElasticPress` 的配置项，所有字段均可选。 */
export interface UseElasticPressOptions<T extends HTMLElement = HTMLElement> {
  /** 需要合并的外部 ref（支持 RefObject 与回调 ref）。 */
  readonly ref?: Ref<T> | undefined
  /** 按压或悬停期间同步施加形变的镜像元素引用。 */
  readonly mirrorRef?: RefObject<HTMLElement | null> | undefined
  /** 是否禁用弹性反馈；交互中途切换为禁用时立即收回动画。 */
  readonly disabled?: boolean | undefined
  /** 是否在非触控指针悬停时启用 0.4 预抬升，默认关闭。 */
  readonly hoverSwell?: boolean | undefined
  /** 调用方透传的指针按下回调。 */
  readonly onPointerDown?: ((event: ReactPointerEvent<T>) => void) | undefined
  /** 调用方透传的指针进入回调。 */
  readonly onPointerEnter?: ((event: ReactPointerEvent<T>) => void) | undefined
  /** 调用方透传的指针离开回调。 */
  readonly onPointerLeave?: ((event: ReactPointerEvent<T>) => void) | undefined
  /** 调用方透传的捕获阶段点击回调；若点击被会话拦截则不会触发。 */
  readonly onClickCapture?: ((event: ReactMouseEvent<T>) => void) | undefined
}

/** `useElasticPress` 返回的合并 ref 回调与事件处理器集合。 */
export interface ElasticPressBinding<T extends HTMLElement = HTMLElement> {
  readonly ref: RefCallback<T>
  readonly handlers: ElasticPressHandlers<T>
}

interface PressController<T extends HTMLElement> {
  readonly session: PressSession
  node: T | null
  motion: ElasticPressMotion | null
}

function writeSingleRef<T>(target: Ref<T> | undefined, value: T | null): void | (() => void) {
  if (typeof target === 'function') return target(value)
  if (target !== undefined && target !== null) target.current = value
  return undefined
}

/**
 * 将多个 React ref（RefObject 或回调 ref）合并为单一稳定回调，并透传 React 19 清理函数。
 * @param refs 需要同步接收节点引用的 ref 列表。
 */
export function mergeRefs<T>(...refs: readonly (Ref<T> | undefined)[]): RefCallback<T> {
  return value => {
    const cleanups: Array<() => void> = []
    for (const candidate of refs) {
      const cleanup = writeSingleRef(candidate, value)
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    }
    if (cleanups.length === 0) return undefined
    return () => {
      for (const cleanup of cleanups) cleanup()
    }
  }
}

function teardownControllerNode<T extends HTMLElement>(
  controller: PressController<T>,
  target: T | null,
): void {
  controller.session.dispose(true)
  controller.motion = null
  if (target !== null) {
    delete target.dataset.elasticManaged
  }
}

function ensureMotionInstance<T extends HTMLElement>(
  controller: PressController<T>,
  node: T,
): ElasticPressMotion {
  controller.motion ??= new ElasticPressMotion(node)
  return controller.motion
}

function usePressLifecycleSync<T extends HTMLElement>(
  controller: PressController<T>,
  options: Pick<UseElasticPressOptions<T>, 'disabled' | 'hoverSwell' | 'mirrorRef'>,
): RefCallback<T> {
  const { disabled, hoverSwell, mirrorRef } = options

  useEffect(() => {
    controller.session.setDisabled(disabled ?? false)
    if (disabled || !hoverSwell) {
      controller.motion?.setHovered(false)
    }
  }, [controller, disabled, hoverSwell])

  useLayoutEffect(() => {
    controller.motion?.setMirror(mirrorRef?.current ?? null)
    return () => {
      controller.motion?.setMirror(null)
    }
  }, [controller, mirrorRef])

  useEffect(
    () => () => {
      teardownControllerNode(controller, controller.node)
      controller.node = null
    },
    [controller],
  )

  return useCallback<RefCallback<T>>(
    nextNode => {
      const previous = controller.node
      if (nextNode !== null && previous !== null && previous !== nextNode) {
        teardownControllerNode(controller, previous)
      }
      if (nextNode !== null) {
        nextNode.dataset.elasticManaged = 'true'
        controller.node = nextNode
        return
      }
      if (previous !== null && !previous.isConnected) {
        teardownControllerNode(controller, previous)
        controller.node = null
      }
    },
    [controller],
  )
}

/**
 * 为单个受控交互元素接入弹性按压、跟手拖动形变与弹簧回弹生命周期。
 * @param options 外部 ref、镜像节点、禁用态、悬停预抬升及透传事件回调。
 */
export function useElasticPress<T extends HTMLElement = HTMLElement>(
  options: UseElasticPressOptions<T> = {},
): ElasticPressBinding<T> {
  const controllerRef = useRef<PressController<T> | null>(null)
  controllerRef.current ??= {
    session: new PressSession(),
    node: null,
    motion: null,
  }
  const controller = controllerRef.current
  const attachNode = usePressLifecycleSync(controller, options)

  const externalRef = options.ref
  const ref = useMemo(
    () => (externalRef === undefined ? attachNode : mergeRefs(attachNode, externalRef)),
    [attachNode, externalRef],
  )

  const onPointerDown = (event: ReactPointerEvent<T>) => {
    options.onPointerDown?.(event)
    const node = controller.node
    if (node === null) return
    const motion = ensureMotionInstance(controller, node)
    controller.session.begin(event, node, motion, {
      disabled: options.disabled,
      mirror: options.mirrorRef?.current ?? null,
    })
  }

  const onPointerEnter = (event: ReactPointerEvent<T>) => {
    options.onPointerEnter?.(event)
    if (!options.hoverSwell || event.pointerType === 'touch' || prefersReducedMotion()) return
    const node = controller.node
    if (node === null || !node.isConnected || isPressDisabled(node, options.disabled)) return
    const motion = ensureMotionInstance(controller, node)
    motion.setHovered(true, options.mirrorRef?.current ?? null)
  }

  const onPointerLeave = (event: ReactPointerEvent<T>) => {
    options.onPointerLeave?.(event)
    controller.motion?.setHovered(false)
  }

  const onClickCapture = (event: ReactMouseEvent<T>) => {
    if (controller.session.interceptClick(event)) return
    options.onClickCapture?.(event)
  }

  return {
    ref,
    handlers: { onPointerDown, onPointerEnter, onPointerLeave, onClickCapture },
  }
}
