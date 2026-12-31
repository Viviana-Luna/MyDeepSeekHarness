/**
 * 前端插件系统的 React 桥接层：运行于 renderer，持有全局共享的 `UiRuntime` 单例、
 * 插槽读取 Hooks、区域级插件错误边界，以及动作/图标/工具结果/通知/浮层渲染宿主。
 * 模态浮层卸载后通过微任务恢复触发焦点；其余插件生命周期由 `UiRuntime` 统一管理。
 */
import type { Plugin as CordisPlugin } from '@deepseek-ai/cordis'
import { Modal } from 'antd'
import {
  Component,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type ErrorInfo,
  type ReactNode,
} from 'react'

import type { ConversationToolItem } from '../../../shared/session-projection.ts'
import { builtinUiPlugins } from './builtin.tsx'
import {
  UiRuntime,
  type ActionSlot,
  type IslandContribution,
  type ModeContribution,
  type OverlayContribution,
  type PluginIcon,
  type SettingsContribution,
  type ToolResultProps,
} from './registry.ts'
import type { SlotEntry } from './slot-core.ts'

/** 全局唯一的前端 Cordis 运行时实例，同时供 `@mydsh/ui` 与插件模块工厂共享。 */
export const uiRuntime = new UiRuntime()

function tryReadBuiltinPlugin(entry: (typeof builtinUiPlugins)[number]): CordisPlugin | undefined {
  try {
    return entry.plugin
  } catch {
    return undefined
  }
}

function mountInitialBuiltinPlugins(): void {
  for (const entry of builtinUiPlugins) {
    if (uiRuntime.has(entry.id)) continue
    const plugin = tryReadBuiltinPlugin(entry)
    if (plugin === undefined) continue
    void uiRuntime.install(entry.id, plugin).catch(error => {
      console.error(`内置界面插件「${entry.id}」加载失败`, error)
    })
  }
}

// 单测从内置插件反向导入本模块时惰性 getter 可能处于 TDZ；若存在未就绪项则顺延至微任务装配。
if (builtinUiPlugins.every(entry => tryReadBuiltinPlugin(entry) !== undefined)) {
  mountInitialBuiltinPlugins()
} else {
  queueMicrotask(mountInitialBuiltinPlugins)
}

/** 向组件树提供 `UiRuntime` 的 React 上下文，默认指向全局 `uiRuntime`。 */
export const UiRuntimeContext = createContext(uiRuntime)

/** 读取当前组件树绑定的 `UiRuntime` 实例。 */
export function useUiRuntime(): UiRuntime {
  return useContext(UiRuntimeContext)
}

/** 按启用开关幂等装卸指定内置界面插件，避免重复挂载或残留模式入口。 */
export async function syncBuiltinUiPlugin(
  runtime: UiRuntime,
  id: string,
  enabled: boolean,
): Promise<void> {
  if (!enabled) {
    await runtime.uninstall(id)
    return
  }
  if (runtime.has(id)) return
  const target = builtinUiPlugins.find(item => item.id === id)
  if (target !== undefined) await runtime.install(target.id, target.plugin)
}

/** 订阅指定插槽并返回按 `order` 升序排列的胜出贡献条目。 */
export function useSlotEntries<T>(name: string): readonly SlotEntry<T>[] {
  const { slots } = useUiRuntime()
  const subscribe = useCallback(
    (listener: () => void) => slots.core.subscribe(name, listener),
    [name, slots],
  )
  const getSnapshot = useCallback(() => slots.core.entries(name), [name, slots])
  useSyncExternalStore(subscribe, getSnapshot)
  return slots.core
    .winners<T>(name)
    .toSorted((left, right) => (left.options.order ?? 0) - (right.options.order ?? 0))
}

const contributionInstanceKeys = new WeakMap<object, number>()
let nextContributionSequence = 0

/**
 * 为插件贡献对象分配进程内稳定的单调 React key。
 * 同标识插件重装时会生成新对象，借此重建错误边界并清空旧局部状态。
 */
export function contributionKey(value: object): number {
  const existing = contributionInstanceKeys.get(value)
  if (existing !== undefined) return existing
  nextContributionSequence += 1
  contributionInstanceKeys.set(value, nextContributionSequence)
  return nextContributionSequence
}

/** 读取当前已装配的全部工作模式贡献（按声明顺序排列）。 */
export function useModes(): readonly ModeContribution[] {
  return useSlotEntries<ModeContribution>('modes').map(entry => entry.component)
}

/** 读取当前已装配的全部浮岛贡献（按声明顺序排列）。 */
export function useIslands(): readonly IslandContribution[] {
  return useSlotEntries<IslandContribution>('islands').map(entry => entry.component)
}

/** 读取当前已装配的全部设置中心分类页贡献（按声明顺序排列）。 */
export function usePluginSettings(): readonly SettingsContribution[] {
  return useSlotEntries<SettingsContribution>('settings').map(entry => entry.component)
}

interface PluginBoundaryProps {
  readonly name: string
  readonly children: ReactNode
  readonly fallback?: ReactNode
}

interface PluginBoundaryState {
  readonly error: string | null
}

/**
 * 区域级插件错误边界：将单个插件组件的渲染异常隔离在其占据的区域内，不影响外壳与其他浮岛。
 */
export class PluginBoundary extends Component<PluginBoundaryProps, PluginBoundaryState> {
  override state: PluginBoundaryState = { error: null }

  static getDerivedStateFromError(error: unknown): PluginBoundaryState {
    return { error: error instanceof Error ? error.message : '插件界面发生异常' }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`界面插件「${this.props.name}」发生错误`, error, info.componentStack)
  }

  override render(): ReactNode {
    if (this.state.error === null) return this.props.children
    if (this.props.fallback !== undefined) return this.props.fallback
    return (
      <section role="alert" className="workspace-empty">
        <strong>{this.props.name}暂时不可用</strong>
        <p>{this.state.error}</p>
      </section>
    )
  }
}

interface PluginIconViewProps {
  readonly icon: PluginIcon
  readonly name: string
  readonly size?: number
  readonly strokeWidth?: number
}

/** 在独立错误边界内渲染插件图标；图标组件抛出异常时静默留空，避免阻断外层导航按钮。 */
export function PluginIconView({ icon: Icon, name, size, strokeWidth }: PluginIconViewProps) {
  const iconProps = {
    'aria-hidden': true,
    ...(size === undefined ? {} : { size }),
    ...(strokeWidth === undefined ? {} : { strokeWidth }),
  } as const
  return (
    <PluginBoundary key={contributionKey(Icon)} name={`${name}图标`} fallback={null}>
      <Icon {...iconProps} />
    </PluginBoundary>
  )
}

interface PluginActionsProps {
  readonly name: ActionSlot
  readonly scopeKey?: string
}

/** 按声明顺序渲染指定动作插槽中的全部贡献组件，并按作用域键隔离边界状态。 */
export function PluginActions({ name, scopeKey = 'application' }: PluginActionsProps) {
  const entries = useSlotEntries<ComponentType>(name)
  return entries.map(entry => {
    const ActionView = entry.component
    return (
      <PluginBoundary key={`${contributionKey(entry)}:${scopeKey}`} name={entry.options.id ?? name}>
        <ActionView />
      </PluginBoundary>
    )
  })
}

/** 判断指定工具名当前是否注册了自定义前端结果视图贡献。 */
export function useHasPluginToolResult(toolName: string | null): boolean {
  const entries = useSlotEntries<ComponentType<ToolResultProps>>('tool.results')
  return toolName !== null && entries.some(entry => entry.options.key === toolName)
}

interface PluginToolResultProps {
  readonly item: ConversationToolItem
  readonly fallback: ReactNode
  readonly scopeKey: string
}

/** 渲染匹配工具名的自定义结果视图；未注册或组件异常时回退到宿主默认输出。 */
export function PluginToolResult({ item, fallback, scopeKey }: PluginToolResultProps) {
  const matched = useSlotEntries<ComponentType<ToolResultProps>>('tool.results').find(
    entry => entry.options.key === item.name,
  )
  if (matched === undefined) return fallback
  const ResultView = matched.component
  return (
    <PluginBoundary
      key={`${contributionKey(matched)}:${scopeKey}`}
      name={item.name ?? '工具结果'}
      fallback={fallback}
    >
      <ResultView item={item} />
    </PluginBoundary>
  )
}

/** 渲染外壳通知插槽区域；无活跃扩展通知时不占布局空间。 */
export function PluginNotifications() {
  const entries = useSlotEntries<ComponentType>('shell.notifications')
  if (entries.length === 0) return null
  return (
    <aside
      className="plugin-notifications"
      aria-label="扩展通知"
      role="status"
      aria-live="polite"
      aria-relevant="additions text"
    >
      <PluginActions name="shell.notifications" />
    </aside>
  )
}

function PluginOverlayHost({ overlay }: { readonly overlay: OverlayContribution }) {
  const [previousFocus] = useState(() =>
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
  )

  useEffect(
    () => () => {
      // 插件卸载会直接移除 Modal 跳过关闭动画；等 portal 清理后仅在焦点回落至 body 时恢复原触发点。
      queueMicrotask(() => {
        if (previousFocus?.isConnected && document.activeElement === document.body) {
          previousFocus.focus({ preventScroll: true })
        }
      })
    },
    [previousFocus],
  )

  const OverlayView = overlay.component
  return (
    <Modal
      title={overlay.label}
      open
      footer={null}
      onCancel={overlay.close}
      centered
      focusable={{ trap: true, focusTriggerAfterClose: true }}
      destroyOnHidden
    >
      <PluginBoundary name={overlay.label}>
        <OverlayView close={overlay.close} />
      </PluginBoundary>
    </Modal>
  )
}

/** 渲染外壳托管的全部插件模态浮层，统一管理焦点陷阱、Escape 关闭与卸载后焦点恢复。 */
export function PluginOverlays() {
  const entries = useSlotEntries<OverlayContribution>('shell.overlays')
  return entries.map(entry => (
    <PluginOverlayHost key={contributionKey(entry)} overlay={entry.component} />
  ))
}
