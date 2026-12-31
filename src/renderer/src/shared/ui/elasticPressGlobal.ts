/**
 * 应用级两级按压反馈委托器：在根节点统一监听指针事件，对图标/胶囊控件施加弹性按压，
 * 对常规矩形表单及设置按钮施加轻压着色（`data-press-tint`），并自动避让列表、菜单、玻璃宿主与拖拽区域。
 * 运行在 renderer；持有全局监听、轻压收尾定时器与活跃运动实例池，调用返回的清理函数时全部释放。
 */
import { ElasticPressMotion } from './elasticPressMotion.ts'
import { isPressDisabled, prefersReducedMotion, PressSession } from './elasticPressSession.ts'

/** 全局委托识别出的按压反馈层级。 */
export type GlobalPressKind = 'elastic' | 'tint'

/** 全局委托命中的目标元素与对应反馈层级。 */
export interface GlobalPressMatch {
  readonly target: HTMLElement
  readonly kind: GlobalPressKind
}

const BUTTON_CANDIDATE_SELECTOR = 'button, [role="button"], .ant-btn'

const EXCLUDED_ANCESTOR_SELECTOR = [
  '[data-no-elastic-press]',
  '[data-glass-host]',
  '[data-glass-popup]',
  '[data-glass-field-popup]',
  '.window-controls',
  '.session-tab',
  '.panel-divider',
  '.xterm',
  '.cm-editor',
  '.project-menu',
  '.project-focus-menu',
  '.right-island-overflow-menu',
  '.file-reference-menu',
  '.ant-dropdown-menu',
  '[role="menu"]',
  '[role="listbox"]',
].join(', ')

const EXCLUDED_SELF_SELECTOR = [
  '[role="menuitem"]',
  '[role="menuitemradio"]',
  '[role="menuitemcheckbox"]',
  '[role="option"]',
  '[role="treeitem"]',
  '[role="gridcell"]',
  '[role="separator"]',
  '[role="slider"]',
  '.session-row',
  '.tree-row',
  '.change-row',
  '.git-commit-row',
  '.git-commit-file-row',
  '.project-group-toggle',
  '.scm-resource-toggle',
  '.scm-pane-toggle',
  '.panel-divider__capsule',
  '.panel-resize-corner',
].join(', ')

/** 矩形表单、设置及对话框底栏操作按钮归入轻压着色层，不做弹性缩放变形。 */
const TINT_BUTTON_SELECTOR = [
  '.ant-btn:not(.ant-btn-icon-only):not(.ant-btn-circle):not(.ant-btn-round)',
  '.settings-button',
  '[data-settings-button]',
  '.settings-dialog__actions > button',
  '.project-action-dialog__frame > footer button',
  '.ant-modal-footer button',
  '[role="dialog"] footer button',
].join(', ')

const MAX_DELEGATED_HEIGHT_PX = 160
const TINT_COOLDOWN_MS = 280

/**
 * 识别指针事件目标所属的全局按压反馈层级；显式受管控件、避让区域或禁用控件返回 `null`。
 * @param eventTarget 指针事件命中的原始 DOM 节点。
 */
export function classifyGlobalPressTarget(
  eventTarget: EventTarget | null,
): GlobalPressMatch | null {
  if (!(eventTarget instanceof Element)) return null
  const candidate = eventTarget.closest(BUTTON_CANDIDATE_SELECTOR)
  if (!(candidate instanceof HTMLElement) || !candidate.isConnected) return null
  if (candidate.dataset.elasticManaged === 'true') return null
  if (candidate.closest(EXCLUDED_ANCESTOR_SELECTOR) !== null) return null
  if (candidate.matches(EXCLUDED_SELF_SELECTOR)) return null
  if (isPressDisabled(candidate)) return null
  if (candidate.offsetHeight > MAX_DELEGATED_HEIGHT_PX) return null
  const kind: GlobalPressKind = candidate.matches(TINT_BUTTON_SELECTOR) ? 'tint' : 'elastic'
  return { target: candidate, kind }
}

/**
 * 查找应交由全局弹性按压接管的目标元素，排除轻压着色按钮与各类避让控件。
 * @param eventTarget 指针事件命中的原始 DOM 节点。
 */
export function findGlobalElasticTarget(eventTarget: EventTarget | null): HTMLElement | null {
  const match = classifyGlobalPressTarget(eventTarget)
  return match?.kind === 'elastic' ? match.target : null
}

class PressTintTracker {
  private activeNode: HTMLElement | null = null
  private activePointerId: number | null = null
  private coolingNode: HTMLElement | null = null
  private cooldownTimer: number | null = null

  private readonly onPointerFinish = (event: PointerEvent): void => {
    if (this.activePointerId === null || event.pointerId !== this.activePointerId) return
    this.releaseToIdle()
  }

  private readonly onWindowBlur = (): void => {
    this.releaseToIdle()
  }

  begin(event: PointerEvent, target: HTMLElement): void {
    if (event.defaultPrevented || event.isPrimary === false || event.button !== 0) return
    if (prefersReducedMotion()) return
    this.releaseToIdle()
    this.clearCooling()
    this.activeNode = target
    this.activePointerId = event.pointerId
    target.dataset.pressTint = 'active'
    window.addEventListener('pointerup', this.onPointerFinish, true)
    window.addEventListener('pointercancel', this.onPointerFinish, true)
    window.addEventListener('blur', this.onWindowBlur)
  }

  dispose(): void {
    this.clearCooling()
    if (this.activeNode !== null) {
      delete this.activeNode.dataset.pressTint
    }
    this.detachListeners()
    this.activeNode = null
    this.activePointerId = null
  }

  private detachListeners(): void {
    window.removeEventListener('pointerup', this.onPointerFinish, true)
    window.removeEventListener('pointercancel', this.onPointerFinish, true)
    window.removeEventListener('blur', this.onWindowBlur)
  }

  private clearCooling(): void {
    if (this.cooldownTimer !== null) {
      window.clearTimeout(this.cooldownTimer)
      this.cooldownTimer = null
    }
    if (this.coolingNode !== null) {
      if (this.coolingNode.dataset.pressTint === 'idle') {
        delete this.coolingNode.dataset.pressTint
      }
      this.coolingNode = null
    }
  }

  private releaseToIdle(): void {
    this.detachListeners()
    this.activePointerId = null
    const released = this.activeNode
    this.activeNode = null
    if (released === null || !released.isConnected) return
    this.clearCooling()
    released.dataset.pressTint = 'idle'
    this.coolingNode = released
    this.cooldownTimer = window.setTimeout(() => {
      this.cooldownTimer = null
      this.coolingNode = null
      if (released.dataset.pressTint === 'idle') {
        delete released.dataset.pressTint
      }
    }, TINT_COOLDOWN_MS)
  }
}

class MotionPool {
  private readonly cache = new WeakMap<HTMLElement, ElasticPressMotion>()
  private readonly active = new Set<ElasticPressMotion>()

  acquire(target: HTMLElement): ElasticPressMotion {
    const existing = this.cache.get(target)
    if (existing !== undefined) return existing
    const created = new ElasticPressMotion(target, () => {
      this.active.delete(created)
    })
    this.cache.set(target, created)
    return created
  }

  track(motion: ElasticPressMotion): void {
    if (motion.isActive()) this.active.add(motion)
  }

  disposeAll(): void {
    const snapshot = Array.from(this.active)
    this.active.clear()
    for (const motion of snapshot) {
      motion.dispose()
    }
  }
}

/**
 * 在文档根节点安装全局两级按压委托，为未显式托管的按钮提供弹性按压与轻压着色反馈。
 * @returns 卸载清理函数；调用方必须在根组件卸载时执行，以断开监听并取消全部动画帧。
 */
export function installGlobalElasticPress(): () => void {
  const session = new PressSession()
  const tintTracker = new PressTintTracker()
  const pool = new MotionPool()

  const handlePointerDown = (event: PointerEvent) => {
    const match = classifyGlobalPressTarget(event.target)
    if (match === null) return
    if (match.kind === 'tint') {
      tintTracker.begin(event, match.target)
      return
    }
    const motion = pool.acquire(match.target)
    session.begin(event, match.target, motion)
    pool.track(motion)
  }

  const handleClickCapture = (event: MouseEvent) => {
    session.interceptClick(event)
  }

  document.addEventListener('pointerdown', handlePointerDown)
  window.addEventListener('click', handleClickCapture, true)

  return () => {
    document.removeEventListener('pointerdown', handlePointerDown)
    window.removeEventListener('click', handleClickCapture, true)
    tintTracker.dispose()
    session.dispose(false)
    pool.disposeAll()
  }
}
