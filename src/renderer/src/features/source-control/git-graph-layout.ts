/**
 * Git 提交轨道图几何布局与引用分类算法：运行在 renderer。
 * 将线性提交日志转换为逐行输入/输出轨道、分支色号、合并父边连接键以及分支/标签引用徽章；
 * 本模块为纯计算逻辑，不持有外部资源。
 */
import type { GitCommit } from './source-control-types.ts'

/** 无分支/标签装饰徽章时的提交行高度（像素）。 */
export const GIT_GRAPH_ROW_HEIGHT = 46

/** 包含分支或标签装饰徽章时的提交行高度（像素）。 */
export const GIT_GRAPH_ROW_HEIGHT_WITH_REFS = 64

/** 相邻并行分支轨道的水平间距（像素）。 */
export const GIT_GRAPH_LANE_SPACING = 11

const GIT_GRAPH_LANE_OFFSET = 7
const GIT_GRAPH_TRAILING_PADDING = 5
const GIT_GRAPH_COLOR_COUNT = 5

/** 单条活跃提交轨道的标识、目标祖先哈希及色板索引。 */
export interface GitGraphLane {
  key: string
  commitHash: string
  colorIndex: number
}

/** 单个提交行的轨道连线快照，供 SVG 轨道渲染与展开文件树引导线共用。 */
export interface GitGraphRowLayout {
  commit: GitCommit
  inputLanes: GitGraphLane[]
  outputLanes: GitGraphLane[]
  nodeLane: number
  nodeColorIndex: number
  currentInputLaneKeys: string[]
  parentOutputLaneKeys: string[]
}

/** Git 装饰引用分类：当前检出头、本地分支、远端跟踪分支与标签。 */
export type GitReferenceKind = 'head' | 'local' | 'remote' | 'tag'

/** 归一化后的单个分支或标签展示项。 */
export interface GitReference {
  kind: GitReferenceKind
  label: string
  fullName: string
}

function stripReferencePrefix(value: string): string {
  return value
    .replace(/^refs\/heads\//u, '')
    .replace(/^refs\/remotes\//u, '')
    .replace(/^refs\/tags\//u, '')
}

function appendUniqueReference(
  list: GitReference[],
  kind: GitReferenceKind,
  label: string,
  fullName: string,
): void {
  if (label === '') return
  if (list.some(item => item.kind === kind && item.label === label)) return
  list.push({ kind, label, fullName })
}

function parseSingleDecoration(raw: string, output: GitReference[]): void {
  const value = raw.trim()
  if (value === '') return
  if (value === 'HEAD') {
    appendUniqueReference(output, 'head', 'HEAD', value)
    return
  }
  if (value.startsWith('HEAD -> ')) {
    const target = value.slice('HEAD -> '.length)
    appendUniqueReference(output, 'head', 'HEAD', value)
    appendUniqueReference(output, 'local', stripReferencePrefix(target), target)
    return
  }
  if (value.startsWith('tag: ')) {
    const target = value.slice('tag: '.length)
    appendUniqueReference(output, 'tag', stripReferencePrefix(target), target)
    return
  }
  if (value.startsWith('refs/tags/')) {
    appendUniqueReference(output, 'tag', stripReferencePrefix(value), value)
    return
  }
  if (value.startsWith('refs/remotes/')) {
    appendUniqueReference(output, 'remote', stripReferencePrefix(value), value)
    return
  }
  if (value.startsWith('refs/heads/')) {
    appendUniqueReference(output, 'local', stripReferencePrefix(value), value)
    return
  }
  const kind: GitReferenceKind = value.includes('/') ? 'remote' : 'local'
  appendUniqueReference(output, kind, value, value)
}

/** 将 Git 日志中的原始 decoration 字符串数组归类去重为结构化引用列表。 */
export function parseGitReferences(decorations: readonly string[]): GitReference[] {
  const references: GitReference[] = []
  for (const decoration of decorations) {
    parseSingleDecoration(decoration, references)
  }
  return references
}

class LaneTracker {
  private activeLanes: GitGraphLane[] = []
  private nextLaneId = 0
  private colorCursor = -1

  private allocate(commitHash: string, fixedColorIndex?: number): GitGraphLane {
    let colorIndex = fixedColorIndex
    if (colorIndex === undefined) {
      this.colorCursor = (this.colorCursor + 1) % GIT_GRAPH_COLOR_COUNT
      colorIndex = this.colorCursor
    }
    const lane: GitGraphLane = {
      key: `lane-${String(this.nextLaneId)}`,
      commitHash,
      colorIndex,
    }
    this.nextLaneId += 1
    return lane
  }

  step(commit: GitCommit): GitGraphRowLayout {
    const inputLanes = this.activeLanes.map(lane => ({ ...lane }))
    const currentInputLaneKeys = inputLanes
      .filter(lane => lane.commitHash === commit.hash)
      .map(lane => lane.key)
    const matchedIndex = inputLanes.findIndex(lane => lane.commitHash === commit.hash)
    const nodeLane = matchedIndex === -1 ? inputLanes.length : matchedIndex
    const nodeOwnerLane =
      matchedIndex === -1 ? this.allocate(commit.hash) : inputLanes[matchedIndex]!

    const outputLanes: GitGraphLane[] = []
    const parentOutputLaneKeys: string[] = []
    let primaryParentBound = false

    for (const lane of inputLanes) {
      if (lane.commitHash !== commit.hash) {
        outputLanes.push({ ...lane })
        continue
      }
      const primaryParent = commit.parents[0]
      if (!primaryParentBound && primaryParent !== undefined) {
        outputLanes.push({ ...lane, commitHash: primaryParent })
        parentOutputLaneKeys.push(lane.key)
        primaryParentBound = true
      }
    }

    if (!primaryParentBound && commit.parents[0] !== undefined) {
      const primaryLane = this.allocate(commit.parents[0], nodeOwnerLane.colorIndex)
      outputLanes.push(primaryLane)
      parentOutputLaneKeys.push(primaryLane.key)
      primaryParentBound = true
    }

    const secondaryStartIndex = primaryParentBound ? 1 : 0
    for (let index = secondaryStartIndex; index < commit.parents.length; index += 1) {
      const parentHash = commit.parents[index]
      if (parentHash === undefined) continue
      const branchLane = this.allocate(parentHash)
      outputLanes.push(branchLane)
      parentOutputLaneKeys.push(branchLane.key)
    }

    this.activeLanes = outputLanes
    return {
      commit,
      inputLanes,
      outputLanes,
      nodeLane,
      nodeColorIndex: nodeOwnerLane.colorIndex,
      currentInputLaneKeys,
      parentOutputLaneKeys,
    }
  }
}

/** 按时间倒序提交数组构建逐行分支轨道与合并连线布局。 */
export function buildGitGraphRows(commits: readonly GitCommit[]): GitGraphRowLayout[] {
  const tracker = new LaneTracker()
  return commits.map(commit => tracker.step(commit))
}

/** 计算整棵提交图 SVG 轨道列所需的总像素宽度。 */
export function gitGraphWidth(rows: readonly GitGraphRowLayout[]): number {
  let maxLaneCount = 1
  for (const row of rows) {
    maxLaneCount = Math.max(
      maxLaneCount,
      row.inputLanes.length,
      row.outputLanes.length,
      row.nodeLane + 1,
    )
  }
  return GIT_GRAPH_LANE_OFFSET + maxLaneCount * GIT_GRAPH_LANE_SPACING + GIT_GRAPH_TRAILING_PADDING
}

/** 计算指定轨道索引中心线对应的横坐标（像素）。 */
export function gitGraphLaneX(index: number): number {
  return GIT_GRAPH_LANE_OFFSET + index * GIT_GRAPH_LANE_SPACING
}
