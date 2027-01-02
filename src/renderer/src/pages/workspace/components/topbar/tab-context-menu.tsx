/**
 * 顶栏工作标签右键菜单构造器：统一组装分屏/合并、Session ID 与文件路径复制、
 * 预览文件固定，以及关闭当前/其他/右侧/当前项目全部标签操作。
 * 运行在 renderer；纯函数模块，无状态与副作用。
 */
import {
  ArrowUpRight,
  Columns2,
  Copy,
  ListTree,
  PanelLeft,
  PanelRight,
  Pin,
  X,
  XCircle,
} from 'lucide-react'
import { writeClipboard } from '../../../../features/conversation/clipboard.ts'
import type { AcpLiveSessionMeta } from '../../../../features/acp/acp-session-store.ts'
import type { WorkTab } from '../../../../features/workspace-tabs/WorkspaceTabsProvider.tsx'
import type { ContextMenuEntry } from '../../../../shared/ui/AppContextMenu.tsx'

/** 顶栏工作标签组描述（供批量关闭操作复用）。 */
export interface TopbarContextTabGroup {
  readonly id: string
  readonly tabs: readonly WorkTab[]
}

function resolveTabCopyableId(
  tab: WorkTab,
  acpLiveSessions: readonly AcpLiveSessionMeta[],
): { readonly label: string; readonly value: string } | null {
  if (tab.kind === 'session') {
    return { label: '复制 Session ID', value: tab.id }
  }
  if (tab.kind === 'trajectory') {
    const sessionId = tab.id.startsWith('trajectory:') ? tab.id.slice('trajectory:'.length) : tab.id
    return { label: '复制 Session ID', value: sessionId }
  }
  if (tab.kind === 'acp') {
    const liveId = tab.id.startsWith('acp:') ? tab.id.slice(4) : tab.id
    const matched = acpLiveSessions.find(entry => entry.id === liveId)
    const value =
      matched?.remoteSessionId != null
        ? `acp:${matched.profileId}:${matched.remoteSessionId}`
        : `acp-live:${liveId}`
    return { label: '复制 Session ID', value }
  }
  if (tab.kind === 'file' && tab.description.trim() !== '') {
    return { label: '复制相对路径', value: tab.description }
  }
  return null
}

function buildTabSecondaryItems(options: {
  readonly tab: WorkTab
  readonly acpLiveSessions: readonly AcpLiveSessionMeta[]
  readonly onOpenTrajectory?: ((sessionId: string, projectId: string) => void) | undefined
  readonly onContinueInNewSession?:
    | ((source: {
        readonly refId: string
        readonly kind: 'native' | 'acp'
        readonly title: string
        readonly projectId: string | null
        readonly cwd?: string | null
      }) => void)
    | undefined
}): ContextMenuEntry[] {
  const { tab, acpLiveSessions, onOpenTrajectory, onContinueInNewSession } = options
  const copyInfo = resolveTabCopyableId(tab, acpLiveSessions)
  const hasSecondary = Boolean(copyInfo) || Boolean(tab.preview && tab.pin)
  if (!hasSecondary) return []
  const items: ContextMenuEntry[] = [{ kind: 'separator', id: 'tab-sep-meta' }]
  if (tab.preview && tab.pin) {
    const pinTab = tab.pin
    items.push({
      kind: 'item',
      id: 'tab-pin-file',
      label: '固定标签',
      icon: <Pin size={14} aria-hidden="true" />,
      onSelect: () => pinTab(),
    })
  }
  if (tab.kind === 'session' && onOpenTrajectory !== undefined) {
    items.push({
      kind: 'item',
      id: 'tab-open-trajectory',
      label: '查看轨迹',
      icon: <ListTree size={14} aria-hidden="true" />,
      onSelect: () => onOpenTrajectory(tab.id, tab.projectId),
    })
  }
  if (copyInfo !== null) {
    items.push({
      kind: 'item',
      id: 'tab-copy-id',
      label: copyInfo.label,
      icon: <Copy size={14} aria-hidden="true" />,
      onSelect: async () => {
        await writeClipboard(copyInfo.value)
      },
    })
  }
  if (
    onContinueInNewSession !== undefined &&
    copyInfo !== null &&
    (tab.kind === 'session' || tab.kind === 'acp')
  ) {
    const liveAcp =
      tab.kind === 'acp'
        ? acpLiveSessions.find(
            entry => entry.id === (tab.id.startsWith('acp:') ? tab.id.slice(4) : tab.id),
          )
        : undefined
    items.push({
      kind: 'item',
      id: 'tab-continue-handoff',
      label: '在新会话中继续…',
      icon: <ArrowUpRight size={14} aria-hidden="true" />,
      onSelect: () => {
        onContinueInNewSession({
          refId: copyInfo.value,
          kind: tab.kind === 'acp' ? 'acp' : 'native',
          title: tab.title,
          projectId: tab.projectId === 'unassigned' ? null : tab.projectId,
          cwd: liveAcp?.cwd ?? null,
        })
      },
    })
  }
  return items
}

/** 构造单枚顶栏工作标签的完整右键菜单项。 */
export function buildTopbarTabContextMenuItems(options: {
  readonly tab: WorkTab
  readonly groupTabs: readonly WorkTab[]
  readonly activeGroup: TopbarContextTabGroup | undefined
  readonly paired: boolean
  readonly canSplitLeft: boolean
  readonly canSplitRight: boolean
  readonly acpLiveSessions: readonly AcpLiveSessionMeta[]
  readonly onOpenTrajectory?: ((sessionId: string, projectId: string) => void) | undefined
  readonly onContinueInNewSession?:
    | ((source: {
        readonly refId: string
        readonly kind: 'native' | 'acp'
        readonly title: string
        readonly projectId: string | null
        readonly cwd?: string | null
      }) => void)
    | undefined
  readonly onSplit: (side: 'left' | 'right') => void
  readonly onMerge: () => void
  readonly onClose: () => void
  readonly onCloseOthers: (targets: readonly WorkTab[]) => void
  readonly onCloseRight: (targets: readonly WorkTab[]) => void
  readonly onCloseGroup: (group: TopbarContextTabGroup) => void
}): readonly ContextMenuEntry[] {
  const {
    tab,
    groupTabs,
    activeGroup,
    paired,
    canSplitLeft,
    canSplitRight,
    acpLiveSessions,
    onOpenTrajectory,
    onContinueInNewSession,
    onSplit,
    onMerge,
    onClose,
    onCloseOthers,
    onCloseRight,
    onCloseGroup,
  } = options
  const items: ContextMenuEntry[] = [
    {
      kind: 'item',
      id: 'tab-split-left',
      label: '向左分屏',
      icon: <PanelLeft size={14} aria-hidden="true" />,
      disabled: !canSplitLeft,
      onSelect: () => onSplit('left'),
    },
    {
      kind: 'item',
      id: 'tab-split-right',
      label: '向右分屏',
      icon: <PanelRight size={14} aria-hidden="true" />,
      disabled: !canSplitRight,
      onSelect: () => onSplit('right'),
    },
    {
      kind: 'item',
      id: 'tab-merge',
      label: '合并分屏',
      icon: <Columns2 size={14} aria-hidden="true" />,
      disabled: !paired,
      onSelect: onMerge,
    },
    ...buildTabSecondaryItems({ tab, acpLiveSessions, onOpenTrajectory, onContinueInNewSession }),
  ]

  items.push({ kind: 'separator', id: 'tab-sep-close' })
  items.push({
    kind: 'item',
    id: 'tab-close',
    label: '关闭标签',
    icon: <X size={14} aria-hidden="true" />,
    disabled: Boolean(tab.closeDisabled),
    onSelect: onClose,
  })

  if (activeGroup !== undefined && activeGroup.tabs.some(item => item.kind !== 'ssh')) {
    const groupNonSsh = groupTabs.filter(item => item.kind !== 'ssh')
    const currentIndex = groupNonSsh.findIndex(item => item.id === tab.id)
    const otherClosable = groupNonSsh.filter(item => item.id !== tab.id && !item.closeDisabled)
    const rightClosable =
      currentIndex >= 0
        ? groupNonSsh.slice(currentIndex + 1).filter(item => !item.closeDisabled)
        : []
    if (otherClosable.length > 0) {
      items.push({
        kind: 'item',
        id: 'tab-close-others',
        label: '关闭其他标签',
        onSelect: () => onCloseOthers(otherClosable),
      })
    }
    if (rightClosable.length > 0) {
      items.push({
        kind: 'item',
        id: 'tab-close-right',
        label: '关闭右侧标签',
        onSelect: () => onCloseRight(rightClosable),
      })
    }
    items.push({
      kind: 'item',
      id: 'tab-close-group',
      label: '关闭当前项目全部标签',
      icon: <XCircle size={14} aria-hidden="true" />,
      danger: true,
      onSelect: () => onCloseGroup(activeGroup),
    })
  }
  return items
}
