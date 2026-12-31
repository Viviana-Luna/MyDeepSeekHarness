/**
 * 顶部工作标签轨道框架组件：承载通栏液态玻璃外框 `.session-tabs-frame`、左右翻页滚轨按钮、
 * 材质滤镜层、退场残影层、分组与分屏单元标签列表以及空白提示文案。
 * 运行在 renderer；纯视图装配组件，不直接持有外部副作用资源。
 */
import { ChevronLeft, ChevronRight } from 'lucide-react'
import type { KeyboardEvent, MouseEvent, RefObject } from 'react'
import type {
  WorkSplitGroup,
  WorkTab,
} from '../../../../features/workspace-tabs/WorkspaceTabsProvider.tsx'
import type { VisualTabUnit } from '../../../../features/workspace-tabs/tab-order.ts'
import type { WorkTabGroup } from '../../../../features/workspace-tabs/work-tab-groups.ts'
import { TopbarTabItem } from './TopbarTabItem.tsx'
import type { useSessionTabGlass } from './useSessionTabGlass.ts'

/** `TopbarTabStrip` 组件参数。 */
export interface TopbarTabStripProps {
  readonly visible: boolean
  readonly tabs: readonly WorkTab[]
  readonly tabUnits: readonly VisualTabUnit[]
  readonly resources: readonly WorkTab[]
  readonly activeGroup: WorkTabGroup | undefined
  readonly splitGroups: readonly WorkSplitGroup[]
  readonly selectedId: string | null
  readonly newSessionProjectId: string | null | undefined
  readonly frameRef: RefObject<HTMLDivElement | null>
  readonly ghostLayerRef: RefObject<HTMLDivElement | null>
  readonly glass: ReturnType<typeof useSessionTabGlass>
  readonly closeLocked: boolean
  readonly onFramePointerEnter: () => void
  readonly onFramePointerLeave: () => void
  readonly onContextMenu: (event: MouseEvent<HTMLDivElement>, tab: WorkTab) => void
  readonly onSplit: (tabId: string, side: 'left' | 'right') => void
  readonly onNavigateKeyDown: (event: KeyboardEvent<HTMLButtonElement>, index: number) => void
  readonly onClose: (tabId: string, fromPointerButton: boolean) => void
}

function resolvePairedTabTitle(
  tabId: string,
  splitGroups: readonly WorkSplitGroup[],
  resources: readonly WorkTab[],
): { readonly isSplitMember: boolean; readonly pairedTabTitle: string | undefined } {
  const pairedGroup = splitGroups.find(group => group.tabs.includes(tabId))
  if (pairedGroup === undefined) {
    return { isSplitMember: false, pairedTabTitle: undefined }
  }
  const partnerId = pairedGroup.tabs.find(id => id !== tabId)
  const partnerTab = resources.find(item => item.id === partnerId)
  return { isSplitMember: true, pairedTabTitle: partnerTab?.title }
}

/** 渲染顶栏内部通栏标签框架、滚动按钮、液态玻璃层与分组标签列表。 */
export function TopbarTabStrip({
  visible,
  tabs,
  tabUnits,
  resources,
  activeGroup,
  splitGroups,
  selectedId,
  newSessionProjectId,
  frameRef,
  ghostLayerRef,
  glass,
  closeLocked,
  onFramePointerEnter,
  onFramePointerLeave,
  onContextMenu,
  onSplit,
  onNavigateKeyDown,
  onClose,
}: TopbarTabStripProps) {
  return (
    <div
      ref={frameRef}
      className="session-tabs-frame"
      aria-hidden={!visible}
      inert={!visible}
      data-overflow={glass.overflow || undefined}
      data-scroll-left={glass.canScrollLeft || undefined}
      data-scroll-right={glass.canScrollRight || undefined}
      data-close-width-locked={closeLocked ? 'true' : undefined}
      onPointerEnter={onFramePointerEnter}
      onPointerLeave={onFramePointerLeave}
    >
      <button
        type="button"
        className="session-tab-scroll session-tab-scroll--left"
        aria-label="向左滚动工作标签"
        title="向左滚动标签（也可使用鼠标滚轮）"
        hidden={!glass.overflow}
        disabled={!glass.canScrollLeft}
        onClick={() => {
          glass.scrollByPage(-1)
        }}
      >
        <ChevronLeft size={16} aria-hidden="true" />
      </button>
      <div
        className="session-tabs"
        role="tablist"
        aria-label="已打开的工作标签"
        ref={glass.stripRef}
      >
        <div
          className="session-tab-glass"
          ref={glass.rootRef}
          data-no-selection={selectedId === null || undefined}
          data-close-width-locked={closeLocked ? 'true' : undefined}
        >
          <div className="session-tab-material" ref={glass.materialRef} aria-hidden="true">
            <div className="session-tab-track" />
          </div>
          <div className="session-tab-content">
            <div className="session-tab-ghost-layer" ref={ghostLayerRef} aria-hidden="true" />
            <div className="session-tab-items" role="presentation">
              {tabUnits.length > 0 && (
                <div
                  className="session-tab-group"
                  role="group"
                  data-tab-group-id={activeGroup?.id ?? 'ssh'}
                  aria-label={activeGroup?.name ?? 'SSH'}
                >
                  {tabUnits.map(unit => (
                    <div
                      className="session-tab-unit"
                      key={unit.id}
                      data-tab-unit={unit.id}
                      data-split-group={
                        unit.paired ? JSON.stringify(unit.tabs.map(tab => tab.id)) : undefined
                      }
                      role={unit.paired ? 'group' : undefined}
                      aria-label={
                        unit.paired
                          ? `分屏组：${unit.tabs.map(tab => tab.title).join(' 与 ')}`
                          : undefined
                      }
                    >
                      {unit.tabs.map(tab => {
                        const splitMeta = resolvePairedTabTitle(tab.id, splitGroups, resources)
                        return (
                          <TopbarTabItem
                            key={tab.id}
                            tab={tab}
                            index={tabs.indexOf(tab)}
                            selected={tab.id === selectedId}
                            hasAnySelection={selectedId !== null}
                            isSplitMember={splitMeta.isSplitMember}
                            pairedTabTitle={splitMeta.pairedTabTitle}
                            onContextMenu={onContextMenu}
                            onSplit={onSplit}
                            onNavigateKeyDown={onNavigateKeyDown}
                            onClose={onClose}
                          />
                        )
                      })}
                    </div>
                  ))}
                </div>
              )}
              {tabs.length === 0 && (
                <span className="session-tabs-empty">
                  {newSessionProjectId === null ? 'MyDSH' : '新会话'}
                </span>
              )}
            </div>
          </div>
          <div className="session-glass-filter" ref={glass.defsRef} aria-hidden="true" />
          <div className="session-tab-lens tab-glass-lens" aria-hidden="true" ref={glass.lensRef} />
        </div>
      </div>
      <button
        type="button"
        className="session-tab-scroll session-tab-scroll--right"
        aria-label="向右滚动工作标签"
        title="向右滚动标签（也可使用鼠标滚轮）"
        hidden={!glass.overflow}
        disabled={!glass.canScrollRight}
        onClick={() => {
          glass.scrollByPage(1)
        }}
      >
        <ChevronRight size={16} aria-hidden="true" />
      </button>
    </div>
  )
}
