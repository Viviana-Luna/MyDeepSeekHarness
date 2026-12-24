/**
 * 文件工作区纯状态迁移辅助函数：运行在 renderer。
 * 负责重命名与移入回收站时的文档表、标签列表、展开目录和导航历史栈的无损更新。
 */
import type { FileWorkspaceTab } from './project-types.ts'
import type { FileDocument } from './workspace-project.ts'

/** 文件导航历史栈条目，记录路径与离开时的行号以便前进/后退精准复位。 */
export interface FileHistoryEntry {
  readonly relativePath: string
  readonly line?: number
}

/** 判断 candidate 是否等于 targetPath 或位于其目录子树内。 */
export function isSameOrDescendantPath(candidate: string, targetPath: string): boolean {
  return candidate === targetPath || candidate.startsWith(`${targetPath}/`)
}

/** 在目录或文件重命名后，将匹配原路径或其子孙路径的相对路径映射到目标前缀。 */
export function remapPathWithPrefix(candidate: string, fromPath: string, toPath: string): string {
  if (candidate === fromPath) return toPath
  if (candidate.startsWith(`${fromPath}/`)) {
    return `${toPath}${candidate.slice(fromPath.length)}`
  }
  return candidate
}

/** 重命名文件或目录后，同步迁移已打开文档字典中的键与 `selectedFile.relativePath`。 */
export function remapDocumentsOnRename(
  documents: Readonly<Record<string, FileDocument>>,
  fromPath: string,
  toPath: string,
): Record<string, FileDocument> {
  const next: Record<string, FileDocument> = {}
  for (const [path, doc] of Object.entries(documents)) {
    const mapped = remapPathWithPrefix(path, fromPath, toPath)
    next[mapped] =
      mapped === path
        ? doc
        : {
            ...doc,
            selectedFile: { ...doc.selectedFile, relativePath: mapped },
          }
  }
  return next
}

/** 删除（移入回收站）文件或目录后，移除目标自身及其子树内所有内存文档。 */
export function removeDocumentsUnderPath(
  documents: Readonly<Record<string, FileDocument>>,
  targetPath: string,
): Record<string, FileDocument> {
  const next: Record<string, FileDocument> = {}
  for (const [path, doc] of Object.entries(documents)) {
    if (!isSameOrDescendantPath(path, targetPath)) {
      next[path] = doc
    }
  }
  return next
}

/** 重命名后同步更新打开标签列表，保持原有顺序与固定状态。 */
export function remapOpenTabsOnRename(
  tabs: readonly FileWorkspaceTab[],
  fromPath: string,
  toPath: string,
): FileWorkspaceTab[] {
  return tabs.map(tab => ({
    ...tab,
    relativePath: remapPathWithPrefix(tab.relativePath, fromPath, toPath),
  }))
}

/** 重命名后同步更新展开目录集合。 */
export function remapExpandedDirectoriesOnRename(
  expanded: ReadonlySet<string>,
  fromPath: string,
  toPath: string,
): Set<string> {
  const next = new Set<string>()
  for (const dir of expanded) {
    next.add(remapPathWithPrefix(dir, fromPath, toPath))
  }
  return next
}

/**
 * 向文件导航历史栈压入新位置：
 * 先将离开前的当前行号回写到当前指针条目，再截断前进分支并压入目标位置。
 */
export function pushFileHistoryEntry(options: {
  readonly history: readonly FileHistoryEntry[]
  readonly index: number
  readonly currentLocation?: FileHistoryEntry | null
  readonly nextEntry: FileHistoryEntry
  readonly maxSize: number
}): { readonly history: FileHistoryEntry[]; readonly index: number } {
  const { history, index, currentLocation, nextEntry, maxSize } = options
  const prefix = history.slice(0, index + 1)
  if (
    currentLocation !== undefined &&
    currentLocation !== null &&
    prefix.length > 0 &&
    prefix.at(-1)?.relativePath === currentLocation.relativePath &&
    currentLocation.line !== undefined
  ) {
    prefix[prefix.length - 1] = {
      relativePath: currentLocation.relativePath,
      line: currentLocation.line,
    }
  }
  const previous = prefix.at(-1)
  if (
    previous !== undefined &&
    previous.relativePath === nextEntry.relativePath &&
    (nextEntry.line === undefined || previous.line === nextEntry.line)
  ) {
    return { history: prefix, index: prefix.length - 1 }
  }
  prefix.push(nextEntry)
  const bounded = prefix.slice(-maxSize)
  return { history: bounded, index: bounded.length - 1 }
}
