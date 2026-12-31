/**
 * 前端 Cordis 插槽服务与界面运行时：运行于 renderer，声明工作台全部内置插槽、校验并登记
 * 模式/浮岛/设置/动作/工具结果/浮层贡献、托管插件样式节点与启停占用原因。
 * 插件注册的副作用随调用方 Cordis `ctx.effect` 回收；整页退出时由 `UiRuntime.dispose()` 释放。
 */
import { Context, Service, type Fiber, type Plugin } from '@deepseek-ai/cordis'
import type { ComponentType } from 'react'

import type { ConversationToolItem } from '../../../shared/session-projection.ts'
import type { useSettingsCenter } from '../features/settings/useSettingsCenter.ts'
import { SlotCore, type SlotOptions, type SlotSpec } from './slot-core.ts'

/** 插件贡献在工具栏、标签与设置导航中使用的图标组件契约。 */
export type PluginIcon = ComponentType<{
  size?: number
  strokeWidth?: number
  'aria-hidden'?: boolean | 'true' | 'false'
}>

/** 浮岛可呈现的工作区位置。 */
export type IslandPlacement = 'main' | 'right'

/** 浮岛状态与实例重建的作用域粒度。 */
export type IslandScope = 'session' | 'project' | 'window'

/** 浮岛当前是否处于可见前台状态。 */
export type IslandVisibility = 'foreground' | 'hidden'

/** 外壳传递给浮岛组件的呈现状态属性。 */
export interface IslandPresentationProps {
  placement: IslandPlacement
  visibility: IslandVisibility
  /** 仅用户从右侧选择器明确选中该浮岛时递增；布局恢复与协同换位不递增。 */
  selectionRevision?: number
}

/** 业务能力向外壳注册的浮岛声明。 */
export interface IslandContribution {
  id: string
  label: string
  icon: PluginIcon
  order?: number
  component: ComponentType<IslandPresentationProps>
  placements: readonly IslandPlacement[]
  scope: IslandScope
  ariaLabel?: string
  className?: string
  /** 临时文档仅按上下文触发呈现，不进入右侧图标栏，也不作默认浮岛。 */
  contextual?: boolean
  /** 仅确有连续交互现场需求的主区组件声明；插件卸载时仍正常销毁。 */
  preserveWhenHidden?: boolean
}

/** 左侧模式轨向外壳注册的工作模式声明。 */
export interface ModeContribution {
  id: string
  label: string
  icon: PluginIcon
  tooltip?: ComponentType
  order?: number
  mainIslandId: string
  left?: ComponentType
  /** 仅初始化尚未建立右侧选择的会话，不得覆盖用户手动选择。 */
  defaultRightIslandId?: string
  /** 切换会话时默认进入的归属模式；存在多个声明时按顺序取首个。 */
  sessionHome?: boolean
  /** `true` 临时收起两侧，`'right'` 仅临时收起右侧；离开时恢复未被修改的状态。 */
  collapsePanelsOnEnter?: boolean | 'right'
  /** 当前模式是否显示会话输入区与输入高度分隔条。 */
  showComposer?: boolean
}

/** 设置中心向每个设置分类页注入的状态与变更回调集合。 */
export type SettingsPageProps = ReturnType<typeof useSettingsCenter>

/** 向设置中心注册的单个分类页面声明。 */
export interface SettingsContribution {
  id: string
  label: string
  icon: PluginIcon
  order?: number
  component: ComponentType<SettingsPageProps>
}

/** 支持列表式组件贡献的外壳动作插槽名称。 */
export type ActionSlot =
  | 'composer.actions'
  | 'composer.readings'
  | 'workspace.toolbar'
  | 'workspace.alerts'
  | 'session.info'
  | 'shell.notifications'

/** 自定义工具结果视图组件接收的会话工具条目属性。 */
export interface ToolResultProps {
  item: ConversationToolItem
}

/** 交由外壳统一管理焦点陷阱与关闭行为的模态浮层声明。 */
export interface OverlayContribution {
  id: string
  label: string
  order?: number
  component: ComponentType<{ close(): void }>
  close(): void
}

const MAX_CONTRIBUTION_TEXT_LENGTH = 200
const MAX_BUSY_REASON_LENGTH = 500
const MAX_BUSY_BLOCKERS = 32
const DEFAULT_CONTRIBUTION_ORDER = 100

const ROOT_SLOT_SPEC: Readonly<Record<string, SlotSpec>> = {
  modes: { kind: 'keyed', scope: 'application' },
  islands: { kind: 'keyed', scope: 'application' },
  settings: { kind: 'keyed', scope: 'application' },
  'tool.results': { kind: 'keyed', scope: 'session' },
  'composer.actions': { kind: 'list', scope: 'session' },
  'composer.readings': { kind: 'list', scope: 'session' },
  'workspace.toolbar': { kind: 'list', scope: 'project' },
  'workspace.alerts': { kind: 'list', scope: 'project' },
  'session.info': { kind: 'list', scope: 'project' },
  'shell.overlays': { kind: 'list', scope: 'application' },
  'shell.notifications': { kind: 'list', scope: 'application' },
}

function isContributionId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_CONTRIBUTION_TEXT_LENGTH &&
    value.trim() === value
  )
}

function isContributionLabel(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= MAX_CONTRIBUTION_TEXT_LENGTH
  )
}

function isRenderableComponent(value: unknown): boolean {
  return (
    typeof value === 'function' ||
    (typeof value === 'object' && value !== null && '$$typeof' in value)
  )
}

function isOptionalOrder(value: unknown): boolean {
  return value === undefined || (typeof value === 'number' && Number.isFinite(value))
}

function assertValidMode(mode: ModeContribution): void {
  if (
    !isContributionId(mode.id) ||
    !isContributionLabel(mode.label) ||
    !isRenderableComponent(mode.icon) ||
    !isOptionalOrder(mode.order)
  ) {
    throw new Error('模式贡献的标识、名称、图标或顺序无效')
  }
  if (mode.tooltip !== undefined && !isRenderableComponent(mode.tooltip)) {
    throw new Error(`模式「${mode.id}」的提示组件无效`)
  }
  if (!isContributionId(mode.mainIslandId)) {
    throw new Error(`模式「${mode.id}」使用了旧版界面契约，请改为声明 mainIslandId 并单独注册浮岛`)
  }
  if (mode.defaultRightIslandId !== undefined && !isContributionId(mode.defaultRightIslandId)) {
    throw new Error(`模式「${mode.id}」的默认右侧浮岛标识无效`)
  }
  if (mode.left !== undefined && !isRenderableComponent(mode.left)) {
    throw new Error(`模式「${mode.id}」的左侧视图无效`)
  }
  const hasInvalidCollapse =
    mode.collapsePanelsOnEnter !== undefined &&
    typeof mode.collapsePanelsOnEnter !== 'boolean' &&
    mode.collapsePanelsOnEnter !== 'right'
  if (
    (mode.sessionHome !== undefined && typeof mode.sessionHome !== 'boolean') ||
    hasInvalidCollapse ||
    (mode.showComposer !== undefined && typeof mode.showComposer !== 'boolean')
  ) {
    throw new Error(`模式「${mode.id}」的展示行为声明无效`)
  }
}

function assertValidIsland(island: IslandContribution): void {
  if (
    !isContributionId(island.id) ||
    !isContributionLabel(island.label) ||
    !isRenderableComponent(island.icon) ||
    !isRenderableComponent(island.component) ||
    !isOptionalOrder(island.order)
  ) {
    throw new Error('浮岛贡献的标识、名称、图标、组件或顺序无效')
  }
  const hasInvalidPlacements =
    !Array.isArray(island.placements) ||
    island.placements.length === 0 ||
    new Set(island.placements).size !== island.placements.length ||
    island.placements.some(placement => placement !== 'main' && placement !== 'right')
  if (hasInvalidPlacements) {
    throw new Error(`浮岛「${island.id}」必须声明 main 或 right 位置`)
  }
  if (island.scope !== 'session' && island.scope !== 'project' && island.scope !== 'window') {
    throw new Error(`浮岛「${island.id}」的作用域必须是 session、project 或 window`)
  }
  if (island.preserveWhenHidden !== undefined && typeof island.preserveWhenHidden !== 'boolean') {
    throw new Error(`浮岛「${island.id}」的隐藏保留标记无效`)
  }
  if (island.contextual !== undefined && typeof island.contextual !== 'boolean') {
    throw new Error(`浮岛「${island.id}」的临时文档标记无效`)
  }
}

function assertValidSettings(page: SettingsContribution): void {
  if (
    !isContributionId(page.id) ||
    !isContributionLabel(page.label) ||
    !isRenderableComponent(page.icon) ||
    !isRenderableComponent(page.component) ||
    !isOptionalOrder(page.order)
  ) {
    throw new Error('设置贡献的标识、名称、图标、组件或顺序无效')
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    mydshSlots: MydshSlots
  }
}

/**
 * 面向内置与用户扩展的前端 Cordis 插槽服务。
 * 所有注册方法必须保持为原型方法：Cordis Service 代理会将 `this.ctx` 绑定到调用插件，
 * 从而让 `this.ctx.effect` 自动归属到对应插件的生命周期而非宿主常驻服务。
 */
export class MydshSlots extends Service {
  readonly core = new SlotCore()
  private readonly blockers = new Map<symbol, string>()
  private readonly busyListeners = new Set<() => void>()
  private cachedBusyReasons: readonly string[] = []

  constructor(ctx: Context) {
    super(ctx, 'mydshSlots')
    ctx.effect(() =>
      this.core.register(
        { name: 'root', registrant: 'mydsh.shell', children: ROOT_SLOT_SPEC },
        null,
      ),
    )
  }

  /** 当前阻止插件启停或升级的去重占用原因快照。 */
  get busyReasons(): readonly string[] {
    return this.cachedBusyReasons
  }

  /** 订阅占用原因集合的变化，返回取消订阅函数。 */
  subscribeBusy(listener: () => void): () => void {
    this.busyListeners.add(listener)
    return () => {
      this.busyListeners.delete(listener)
    }
  }

  /**
   * 登记未保存缓冲等阻止插件启停的原因；调用返回函数或卸载调用方插件时自动撤销。
   * @throws 原因空白/超长或活动占用数量超过上限时抛出错误。
   */
  blockSwitch(reason: string): () => void {
    const normalized = reason.trim()
    if (normalized.length === 0 || normalized.length > MAX_BUSY_REASON_LENGTH) {
      throw new Error('插件占用原因必须是 1 到 500 字的说明')
    }
    if (this.blockers.size >= MAX_BUSY_BLOCKERS) {
      throw new Error('插件占用声明超过上限')
    }
    const token = Symbol('plugin-busy-blocker')
    return this.ctx.effect(() => {
      this.blockers.set(token, normalized)
      this.notifyBusyChanged()
      return () => {
        this.blockers.delete(token)
        this.notifyBusyChanged()
      }
    })
  }

  /** 注册左侧工作模式贡献；校验失败时在进入外壳前直接抛出错误。 */
  registerMode(mode: ModeContribution): () => void {
    assertValidMode(mode)
    return this.register(
      { name: 'modes', key: mode.id, order: mode.order ?? DEFAULT_CONTRIBUTION_ORDER },
      mode,
    )
  }

  /** 注册主区或右侧浮岛贡献；校验失败时拒绝进入外壳。 */
  registerIsland(island: IslandContribution): () => void {
    assertValidIsland(island)
    return this.register(
      { name: 'islands', key: island.id, order: island.order ?? DEFAULT_CONTRIBUTION_ORDER },
      island,
    )
  }

  /** 向设置中心注册新的分类页贡献。 */
  registerSettings(page: SettingsContribution): () => void {
    assertValidSettings(page)
    return this.register(
      { name: 'settings', key: page.id, order: page.order ?? DEFAULT_CONTRIBUTION_ORDER },
      page,
    )
  }

  /** 按工具名称注册自定义结果视图；未匹配或视图抛出异常时回退到内置纯文本输出。 */
  registerToolResult(
    toolName: string,
    component: ComponentType<ToolResultProps>,
    priority = 0,
  ): () => void {
    return this.register({ name: 'tool.results', key: toolName, priority }, component)
  }

  /** 注册受外壳 Modal 托管的模态浮层；关闭与插件卸载都会幂等回收该条目。 */
  registerOverlay(overlay: Omit<OverlayContribution, 'close'>, onClose?: () => void): () => void {
    let closed = false
    const close = () => {
      if (closed) return
      closed = true
      release()
      onClose?.()
    }
    const release = this.register(
      {
        name: 'shell.overlays',
        id: overlay.id,
        order: overlay.order ?? DEFAULT_CONTRIBUTION_ORDER,
      },
      { ...overlay, close },
    )
    return release
  }

  /** 注入归属于调用插件的 `<style>` 标签，插件停用或更新时自动从文档移除。 */
  addStyle(css: string): () => void {
    return this.ctx.effect(() => {
      const styleElement = document.createElement('style')
      styleElement.dataset.mydshPlugin = this.ctx.fiber.name
      styleElement.textContent = css
      document.head.append(styleElement)
      return () => {
        styleElement.remove()
      }
    })
  }

  /** 向指定外壳列表插槽注册动作组件。 */
  registerAction(
    slot: ActionSlot,
    id: string,
    component: ComponentType,
    order = DEFAULT_CONTRIBUTION_ORDER,
  ): () => void {
    return this.register({ name: slot, id, order }, component)
  }

  /** 向底层 `SlotCore` 注册贡献并绑定到调用插件的 `ctx.effect` 生命周期。 */
  register<T>(options: SlotOptions, component: T): () => void {
    return this.ctx.effect(() =>
      this.core.register({ ...options, registrant: this.ctx.fiber.name }, component),
    )
  }

  /** 监听动态父插槽的声明与重建；每次代次切换都会先清理上一代回调再重新执行。 */
  inject(name: string, callback: () => () => void): () => void {
    return this.ctx.effect(() => {
      let releaseChild: (() => void) | undefined
      let observedEpoch = -1
      const syncDeclaration = () => {
        const currentEpoch = this.core.declarationEpoch(name)
        if (currentEpoch === observedEpoch) return
        observedEpoch = currentEpoch
        releaseChild?.()
        releaseChild = undefined
        if (this.core.spec(name) !== undefined) releaseChild = callback()
      }
      const unsubscribe = this.core.subscribeDeclaration(name, syncDeclaration)
      syncDeclaration()
      return () => {
        unsubscribe()
        releaseChild?.()
      }
    })
  }

  private notifyBusyChanged(): void {
    this.cachedBusyReasons = [...new Set(this.blockers.values())]
    const listeners = [...this.busyListeners]
    for (const listener of listeners) listener()
  }
}

/** 单页唯一的前端 Cordis 运行时，托管全部内置与扩展界面插件的异步装卸生命周期。 */
export class UiRuntime {
  readonly context = new Context()
  readonly slots: MydshSlots
  private readonly installedFibers = new Map<string, Fiber>()

  constructor() {
    this.slots = new MydshSlots(this.context)
  }

  /** 检查指定标识的界面插件当前是否已安装。 */
  has(id: string): boolean {
    return this.installedFibers.has(id)
  }

  /**
   * 装配指定标识的界面插件；若同标识已存在则先完整卸载旧实例。
   * 安装失败时自动回滚对应 Fiber 并重新抛出错误。
   */
  async install(id: string, plugin: Plugin): Promise<void> {
    if (this.installedFibers.has(id)) await this.uninstall(id)
    const fiber = this.context.plugin(plugin)
    this.installedFibers.set(id, fiber)
    try {
      await fiber
    } catch (error) {
      await fiber.dispose()
      this.installedFibers.delete(id)
      throw error
    }
  }

  /** 卸载指定标识的界面插件并等待其异步清理完成。 */
  async uninstall(id: string): Promise<void> {
    const fiber = this.installedFibers.get(id)
    if (fiber === undefined) return
    await fiber.dispose()
    this.installedFibers.delete(id)
  }

  /** 释放根 Cordis 上下文及其下全部已装配界面插件。 */
  async dispose(): Promise<void> {
    await this.context.fiber.dispose()
    this.installedFibers.clear()
  }
}
