/**
 * Git 提交图车道布局与引用标签解析单元测试（运行在 Vitest Node 进程）：
 * 验证合并提交双父车道分配、分支节点列号、汇聚输入边与 HEAD/本地/远程/标签引用分类。
 * 本测试文件仅调用纯计算函数，不持有外部资源。
 */
import { describe, expect, it } from 'vitest'
import {
  buildGitGraphRows,
  parseGitReferences,
} from '../src/renderer/src/features/source-control/git-graph-layout.ts'
import type { GitCommit } from '../src/renderer/src/features/source-control/source-control-types.ts'

function createCommit(hash: string, parents: string[], decorations: string[] = []): GitCommit {
  return {
    hash,
    shortHash: hash.slice(0, 7),
    parents,
    decorations,
    author: '测试用户',
    time: 1,
    subject: hash,
  }
}

describe('Git 提交图轨道与引用分类', () => {
  it('正确计算合并提交与分支轨道并分类解析全部引用修饰符', () => {
    const graphRows = buildGitGraphRows([
      createCommit(
        'merge',
        ['main-2', 'topic-2'],
        ['HEAD -> refs/heads/main', 'refs/remotes/origin/main', 'tag: refs/tags/v1.0.0'],
      ),
      createCommit('main-2', ['base']),
      createCommit('topic-2', ['topic-1'], ['refs/heads/topic']),
      createCommit('topic-1', ['base']),
      createCommit('base', []),
    ])

    expect(graphRows[0]?.parentOutputLaneKeys).toHaveLength(2)
    expect(graphRows[0]?.outputLanes.map(lane => lane.commitHash)).toEqual(['main-2', 'topic-2'])
    expect(graphRows[2]?.nodeLane).toBe(1)
    expect(graphRows[4]?.currentInputLaneKeys).toHaveLength(2)

    expect(parseGitReferences(graphRows[0]?.commit.decorations ?? [])).toEqual([
      { kind: 'head', label: 'HEAD', fullName: 'HEAD -> refs/heads/main' },
      { kind: 'local', label: 'main', fullName: 'refs/heads/main' },
      { kind: 'remote', label: 'origin/main', fullName: 'refs/remotes/origin/main' },
      { kind: 'tag', label: 'v1.0.0', fullName: 'refs/tags/v1.0.0' },
    ])
  })
})
