/**
 * 能力状态占位视图：在终端、插件或工作区暂不可用时居中展示图标、标题与补充说明。
 * 运行在 renderer；纯展示组件，不持有副作用或外部资源。
 */
import type { LucideIcon } from 'lucide-react'

const CAPABILITY_ICON_SIZE = 21
const CAPABILITY_ICON_STROKE = 1.7

/** 能力状态占位组件的输入属性。 */
export interface CapabilityStateProps {
  /** 居中展示的 Lucide 图标组件。 */
  readonly icon: LucideIcon
  /** 状态主标题文案。 */
  readonly title: string
  /** 解释当前状态或后续指引的详细文案。 */
  readonly detail: string
}

/** 渲染工作区空态或不可用能力的状态说明区块。 */
export function CapabilityState({ icon: IconComponent, title, detail }: CapabilityStateProps) {
  return (
    <div className="capability-state" role="status">
      <span className="capability-state__icon">
        <IconComponent size={CAPABILITY_ICON_SIZE} strokeWidth={CAPABILITY_ICON_STROKE} />
      </span>
      <strong>{title}</strong>
      <p>{detail}</p>
    </div>
  )
}
