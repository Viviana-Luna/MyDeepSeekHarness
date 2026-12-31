/**
 * 项目列表拖拽与键盘（`Alt + 上/下方向键`）手动调序共用 Hook：运行在 renderer。
 * 基于 `useListDragReorder` 适配项目标识数组回调，供顶部项目选择器、输入区工作区胶囊与项目管理列表复用。
 */
import { useListDragReorder, type ListDropPreview } from './useListDragReorder.ts'

/** 列表拖拽放置位置预览状态。 */
export type ProjectDropPreview = ListDropPreview

/** 管理代码项目列表的 HTML5 拖拽排序与 `Alt + 上/下方向键` 键盘调序及焦点保持。 */
export function useProjectDragReorder<TElement extends HTMLElement>(options: {
  readonly active?: boolean | undefined
  readonly orderedIds: readonly string[]
  readonly onDragBegin?: (() => void) | undefined
  readonly onReorder?: ((orderedProjectIds: readonly string[]) => void) | undefined
}) {
  const { active = true, orderedIds, onDragBegin, onReorder } = options
  return useListDragReorder<TElement>({
    active,
    orderedIds,
    onDragBegin,
    onReorder: onReorder
      ? outcome => {
          onReorder(outcome.orderedIds)
        }
      : undefined,
  })
}
