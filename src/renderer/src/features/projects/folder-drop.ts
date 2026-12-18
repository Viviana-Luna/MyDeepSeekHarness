/**
 * 文件夹拖放识别与区域判定纯辅助模块：运行在 renderer。
 * 区分普通文件/图片拖入（交给输入区附件）与操作系统文件夹拖入（交给项目创建/切换），
 * 并在打开模态弹窗或设置中心时避免全局窗口拖放误抢占。
 */

/** 拖入事件的文件系统条目类型摘要。 */
export interface DroppedEntrySummary {
  readonly hasDirectory: boolean
  readonly hasFile: boolean
  readonly allDirectories: boolean
  readonly entryCount: number
}

/** 判断拖放事件是否携带操作系统文件或文件夹。 */
export function containsDraggedFiles(event: Pick<DragEvent, 'dataTransfer'>): boolean {
  const types = event.dataTransfer?.types
  if (types === undefined) return false
  return Array.from(types).includes('Files')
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

/** 判断一次 `drop` 是否全部由操作系统文件夹组成（输入区不支持附加文件夹，应直接转交项目管理）。 */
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

/** 判断拖放落点是否位于当前可接收文件附件的对话或输入区（排除侧栏、顶栏与右侧辅助岛）。 */
export function isEventOverAttachableComposer(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  if (target.closest('.navigation-island, .window-topbar, .info-island') !== null) return false
  const container = target.closest<HTMLElement>(
    '.composer-card, .acp-pane, .conversation-frame, [data-work-panel]',
  )
  if (container === null) return false
  const composerCard = container.matches('.composer-card')
    ? container
    : container.querySelector<HTMLElement>('.composer-card')
  if (composerCard === null) return false
  if (composerCard.dataset.canAttach === 'false') return false
  const acpComposer = composerCard.dataset.acpComposer
  if (typeof acpComposer === 'string' && acpComposer !== '') return true
  const sessionId = composerCard.dataset.sessionId
  return typeof sessionId === 'string' && sessionId !== ''
}
