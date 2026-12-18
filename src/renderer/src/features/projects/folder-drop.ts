/**
 * 文件夹拖放识别与区域判定纯辅助模块：运行在 renderer。
 * 区分普通文件/图片拖入（交给对话输入区附件）与操作系统文件夹拖入（仅在左侧项目栏、无项目空工作区、
 * 侧栏收起时的顶栏等项目区域触发），并在打开模态弹窗或设置中心时避免全局窗口拖放误抢占。
 */

/** 拖入事件的文件系统条目类型摘要。 */
export interface DroppedEntrySummary {
  readonly hasDirectory: boolean
  readonly hasFile: boolean
  readonly allDirectories: boolean
  readonly entryCount: number
}

/** 当前悬停命中的项目拖放区域及其精确 DOM 容器。 */
export interface ProjectDropZoneTarget {
  readonly kind: 'sidebar' | 'empty-workspace' | 'topbar'
  readonly element: HTMLElement
}

/** 判断项目拖放区域所需的最小工作台状态切片。 */
export interface ProjectDropWorkspaceContext {
  readonly hasOpenProjectOrSession: boolean
  readonly navigationCollapsed: boolean
}

const CONVERSATION_SCOPE_SELECTOR =
  '.composer-card, .composer-dock, [data-conversation-frame="true"], .conversation-frame, .acp-pane, [data-work-panel]'

/** 判断拖放事件是否携带操作系统文件或文件夹。 */
export function containsDraggedFiles(event: Pick<DragEvent, 'dataTransfer'>): boolean {
  const types = event.dataTransfer?.types
  if (types === undefined) return false
  return Array.from(types).includes('Files')
}

/**
 * 判断拖放载荷中是否已能确认包含普通文件（操作系统文件夹在 Chromium/Electron 中始终无 MIME type）。
 * 只要存在 `type` 非空的条目（如 `application/pdf`、`image/png`、`text/plain`），即可在悬停阶段直接排除。
 */
export function hasKnownNonDirectoryFile(dataTransfer: DataTransfer | null | undefined): boolean {
  if (dataTransfer === null || dataTransfer === undefined) return false
  const items = dataTransfer.items
  if (items !== undefined && items !== null && items.length > 0) {
    for (const item of Array.from(items)) {
      if (item.kind === 'file' && typeof item.type === 'string' && item.type.trim() !== '') {
        return true
      }
    }
  }
  const files = dataTransfer.files
  if (files !== undefined && files !== null && files.length > 0) {
    for (const file of Array.from(files)) {
      if (typeof file.type === 'string' && file.type.trim() !== '') {
        return true
      }
    }
  }
  return false
}

/**
 * 读取拖放事件的条目类型（仅在 `drop` 阶段 Chromium 会返回完整 `FileSystemEntry`）。
 * 在测试环境或未提供 `webkitGetAsEntry` 时返回 `entryCount: 0`，交由主进程权威校验。
 */
export function inspectDroppedEntries(
  dataTransfer: DataTransfer | null | undefined,
): DroppedEntrySummary {
  const items = dataTransfer?.items
  if (items === undefined || items === null || items.length === 0) {
    return { hasDirectory: false, hasFile: false, allDirectories: false, entryCount: 0 }
  }
  let hasDirectory = false
  let hasFile = false
  let entryCount = 0
  for (const rawItem of Array.from(items)) {
    if (rawItem.kind !== 'file') continue
    const entry = typeof rawItem.webkitGetAsEntry === 'function' ? rawItem.webkitGetAsEntry() : null
    if (entry === null || entry === undefined) continue
    entryCount += 1
    if (entry.isDirectory === true) hasDirectory = true
    else if (entry.isFile === true) hasFile = true
  }
  return {
    hasDirectory,
    hasFile,
    allDirectories: entryCount > 0 && hasDirectory && !hasFile,
    entryCount,
  }
}

/** 判断一次 `drop` 是否全部由操作系统文件夹组成（输入区不支持附加文件夹）。 */
export function isPureDirectoryDrop(dataTransfer: DataTransfer | null | undefined): boolean {
  return inspectDroppedEntries(dataTransfer).allDirectories
}

/** 判断当前页面是否正打开模态弹窗或设置中心，避免全局窗口拖放越过弹窗触发项目切换。 */
export function hasBlockingModalOpen(): boolean {
  if (typeof document === 'undefined') return false
  if (document.querySelector('.settings-dialog[role="dialog"]') !== null) return true
  if (document.querySelector('dialog[open]') !== null) return true
  return [...document.querySelectorAll<HTMLElement>('.ant-modal-wrap')].some(
    node => node.style.display !== 'none' && node.getClientRects().length > 0,
  )
}

function hasReadyComposerInside(container: HTMLElement): boolean {
  const card = container.matches('.composer-card')
    ? container
    : container.querySelector<HTMLElement>('.composer-card')
  if (card === null) return false
  if (card.dataset.composerReady === 'true') return true
  if (card.dataset.canAttach === 'true') return true
  if (card.dataset.canAttach === 'false') return false
  const sessionId = card.dataset.sessionId
  if (typeof sessionId === 'string' && sessionId !== '') return true
  const acpComposer = card.dataset.acpComposer
  return typeof acpComposer === 'string' && acpComposer !== ''
}

/** 判断落点是否位于对话/输入区（含常规对话框、ACP 面板与多标签对话面板），用于保护文件附件拖放。 */
export function isInsideConversationArea(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  if (target.closest('.navigation-island, .window-topbar, .info-island') !== null) return false
  const scope = target.closest<HTMLElement>(CONVERSATION_SCOPE_SELECTOR)
  if (scope !== null) return hasReadyComposerInside(scope)
  const mainIsland = target.closest<HTMLElement>('#session-workspace, .main-island')
  return mainIsland !== null && hasReadyComposerInside(mainIsland)
}

/**
 * 解析当前拖放落点对应的项目拖放目标区域；返回 `null` 表示该区域不承接“拖入文件夹建项目”。
 * 左侧项目栏始终承接；侧栏收起时由顶栏兜底；主区仅在未打开任何项目与会话的空欢迎态承接。
 */
export function resolveProjectDropZone(
  target: EventTarget | null,
  context: ProjectDropWorkspaceContext,
): ProjectDropZoneTarget | null {
  if (!(target instanceof Element)) return null
  const sidebar = target.closest<HTMLElement>('.navigation-island')
  if (sidebar !== null) return { kind: 'sidebar', element: sidebar }
  if (target.closest('.info-island') !== null) return null
  if (isInsideConversationArea(target)) return null
  if (context.navigationCollapsed) {
    const topbar = target.closest<HTMLElement>('.window-topbar')
    if (topbar !== null) return { kind: 'topbar', element: topbar }
  }
  if (context.hasOpenProjectOrSession) return null
  const mainWorkspace = target.closest<HTMLElement>('#session-workspace, .main-island')
  if (mainWorkspace === null) return null
  return { kind: 'empty-workspace', element: mainWorkspace }
}
