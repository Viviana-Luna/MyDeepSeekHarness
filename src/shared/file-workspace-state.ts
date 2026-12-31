/**
 * 项目文件工作区持久化状态共享契约。
 *
 * 在主进程文件状态存储、preload 桥接与 renderer 文件工作区之间共享通道名、配额上限与状态结构。
 * 本模块仅包含静态常量与接口声明，不持有任何文件句柄或内存缓存。
 */

/** 读写按项目隔离的文件工作区状态 IPC 通道表。 */
export const DESKTOP_FILE_WORKSPACE_CHANNELS = Object.freeze({
  read: 'dsh-desktop:file-state:read',
  save: 'dsh-desktop:file-state:save',
})

/** 文件工作区状态持久化时的项目数、标签数、目录展开数、路径长度与滚动偏移量上限。 */
export const DESKTOP_FILE_WORKSPACE_LIMITS = Object.freeze({
  maxProjects: 100,
  maxPinnedFiles: 12,
  maxExpandedDirectories: 100,
  maxRecentFiles: 100,
  maxRelativePathLength: 4_096,
  maxScrollOffset: 10_000_000,
})

/** 单个项目内已保存的固定文件标签、预览标签、焦点定位、目录树展开态与滚动位置。 */
export interface DesktopFileWorkspaceState {
  projectId: string
  pinnedFiles: readonly string[]
  previewFile?: string
  activeFile?: string
  activeLine?: number
  expandedDirectories: readonly string[]
  recentFiles: readonly string[]
  treeScrollLeft: number
  treeScrollTop: number
}
