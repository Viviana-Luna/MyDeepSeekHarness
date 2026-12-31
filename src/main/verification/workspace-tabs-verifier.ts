/**
 * 主进程工作台多标签与分屏总编排验收器：运行在隔离 Electron 验收窗口中，
 * 依次编排单标签自动收起、拖拽分屏与分屏组原子排序、双窗格草稿与断线恢复、
 * 终端/浏览器/文件多资源标签分屏、项目外附件落盘及已归档会话多选删除验收。
 * 底层页面操作与各阶段断言拆分在同目录的 `workspace-tabs-*` 辅助模块中。
 */
import type { BrowserWindow } from 'electron'
import type { DesktopSessionFrame } from '../../shared/session-live.ts'
import { createWorkspaceTabsDriver } from './workspace-tabs-driver.ts'
import {
  verifyArchivedSessionsBatchDelete,
  verifyDualBrowsersAndDragVisibility,
  verifyDualFileTabsAndGroupCloseGuard,
  verifyExternalAttachmentAndAccessible,
  verifyTerminalSplitAndMixedSwap,
} from './workspace-tabs-resources-verifier.ts'
import {
  verifySessionDragSplitAndGroupReorder,
  verifySingleTabHideAndSeedSessions,
  verifySplitDraftsAndRequestRecovery,
  verifySplitResizeRejectionAndGroupRestore,
} from './workspace-tabs-split-verifier.ts'

/**
 * 在隔离验收核心与项目中顺序运行完整的工作台多标签、分屏、多资源标签及归档管理验收。
 * 参数采用具名元组保留既有 5 参数调用契约，输出 `MYDSH_WORKBENCH_VISUAL_READY` 与完成汇总日志。
 */
export async function verifyWorkspaceTabs(
  ...args: [
    win: BrowserWindow,
    appearance: (scheme: 'light' | 'dark') => void,
    capture: (name: string) => Promise<string>,
    emit: (frame: DesktopSessionFrame) => void,
    running: (sessionId: string, active: boolean) => void,
  ]
): Promise<void> {
  const [win, appearance, capture, emit, running] = args
  const driver = createWorkspaceTabsDriver({ win, appearance, capture, emit, running })
  const images: string[] = []
  const sessions = await verifySingleTabHideAndSeedSessions(driver)
  const group = await verifySessionDragSplitAndGroupReorder(driver, sessions, images)
  await verifySplitDraftsAndRequestRecovery(driver, sessions, images)
  await verifySplitResizeRejectionAndGroupRestore(driver, sessions, group, images)
  const conversationNavigation = await driver.js<string>(
    `document.querySelector('.navigation-island')?.innerHTML ?? ''`,
  )
  await verifyTerminalSplitAndMixedSwap(driver, sessions, conversationNavigation, images)
  await verifyDualBrowsersAndDragVisibility(driver, conversationNavigation, images)
  await verifyExternalAttachmentAndAccessible(driver, sessions[1]!, images)
  await verifyDualFileTabsAndGroupCloseGuard(driver, images)
  await verifyArchivedSessionsBatchDelete(driver, sessions, images)
  console.log(`MYDSH_WORKBENCH_VISUAL_READY ${JSON.stringify(images)}`)
  console.log('mydsh-workbench-verify: complete', {
    autoHideSingleTab: true,
    independentDrafts: true,
    fixedSplitGroup: true,
    atomicGroupReorder: true,
    fullGroupRejected: true,
    paneFocusStable: true,
    swapSplit: true,
    dragPreview: true,
    cancelledDrag: true,
    resizeSplit: true,
    twoPanes: true,
    terminalIdentity: true,
    terminalClosed: true,
    twoBrowsers: true,
    fileDraft: true,
    closeGroupCancelled: true,
    closeGroup: true,
    archivedMultiSelect: true,
    themes: true,
    accessible: true,
  })
}
