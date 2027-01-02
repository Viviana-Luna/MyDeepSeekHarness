/**
 * 工作区标签分组与顶栏显隐规则单元测试：
 * 校验无标签、单标签跨模式（聊天 / ACP / 文件 / Git 差异 / 终端 / 浏览器 / SSH）与多标签时的显隐契约。
 */
import { describe, expect, it, vi } from 'vitest'
import type { WorkTab } from '../src/renderer/src/features/workspace-tabs/WorkspaceTabsProvider.tsx'
import {
  resolveWorkTabGroups,
  shouldShowSessionTabs,
} from '../src/renderer/src/features/workspace-tabs/work-tab-groups.ts'

function makeWorkTab(
  patch: Partial<WorkTab> & Pick<WorkTab, 'id' | 'kind' | 'projectId'>,
): WorkTab {
  return {
    title: patch.id,
    description: patch.id,
    active: false,
    select: vi.fn(),
    close: vi.fn(),
    ...patch,
  }
}

describe('work-tab-groups 顶栏显隐规则', () => {
  const projects = [
    { id: 'p1', name: '项目甲' },
    { id: 'p2', name: '项目乙' },
  ]

  it('无标签收起顶栏，多标签及终端/浏览器/SSH 单标签始终展开', () => {
    const empty = resolveWorkTabGroups([], projects, 'p1')
    expect(empty.activeGroup?.id).toBe('p1')
    expect(empty.groupTabs).toHaveLength(0)
    expect(shouldShowSessionTabs(false, empty.groupTabs.length)).toBe(false)
    expect(shouldShowSessionTabs(true, empty.groupTabs.length)).toBe(false)

    const defaultSingleCases: readonly [WorkTab['kind'], string, boolean][] = [
      ['session', 'c1', false],
      ['file', 'file:p1:README.md', false],
      ['diff', 'diff:p1:working:README.md', false],
      ['acp', 'acp:1', false],
      ['trajectory', 'trajectory:c1', true],
      ['terminal', 'terminal:a:1', true],
      ['browser', 'browser:b1', true],
    ]
    for (const [kind, id, expectedVisible] of defaultSingleCases) {
      const grouped = resolveWorkTabGroups(
        [makeWorkTab({ id, kind, projectId: 'p1', active: true })],
        projects,
        'p1',
      )
      expect(grouped.groupTabs).toHaveLength(1)
      expect(shouldShowSessionTabs(false, grouped.groupTabs)).toBe(expectedVisible)
      expect(shouldShowSessionTabs(true, grouped.groupTabs)).toBe(expectedVisible)
    }

    const withSsh = resolveWorkTabGroups(
      [
        makeWorkTab({ id: 'c1', kind: 'session', projectId: 'p1', active: true }),
        makeWorkTab({ id: 'ssh:prod', kind: 'ssh', projectId: 'unassigned' }),
      ],
      projects,
      'p1',
    )
    expect(withSsh.groupTabs).toHaveLength(2)
    expect(shouldShowSessionTabs(false, withSsh.groupTabs.length)).toBe(true)
    expect(shouldShowSessionTabs(true, withSsh.groupTabs.length)).toBe(true)
  })

  it('单个聊天或 ACP 标签仅在聊天模式本身隐藏，在其他模式下保持展示以便一键跳回聊天', () => {
    for (const chatKind of ['session', 'acp'] as const) {
      const chatGroup = resolveWorkTabGroups(
        [makeWorkTab({ id: `${chatKind}-1`, kind: chatKind, projectId: 'p1' })],
        projects,
        'p1',
      )
      for (const chatView of ['conversation', 'acp']) {
        expect(shouldShowSessionTabs(false, chatGroup.groupTabs, chatView)).toBe(false)
        expect(shouldShowSessionTabs(true, chatGroup.groupTabs, chatView)).toBe(false)
      }
      for (const otherView of [
        'trajectory',
        'changes',
        'files',
        'github',
        'connections',
        'database',
        'plugins',
      ]) {
        expect(shouldShowSessionTabs(false, chatGroup.groupTabs, otherView)).toBe(true)
        expect(shouldShowSessionTabs(true, chatGroup.groupTabs, otherView)).toBe(true)
      }
    }
  })

  it('单个文件或 Git 差异标签仅在各自所属模式隐藏，切到其他模式时显示', () => {
    const singleFile = resolveWorkTabGroups(
      [makeWorkTab({ id: 'file:p1:a.ts', kind: 'file', projectId: 'p1' })],
      projects,
      'p1',
    )
    expect(shouldShowSessionTabs(false, singleFile.groupTabs, 'files')).toBe(false)
    expect(shouldShowSessionTabs(false, singleFile.groupTabs, 'changes')).toBe(true)
    expect(shouldShowSessionTabs(false, singleFile.groupTabs, 'conversation')).toBe(true)

    const singleDiff = resolveWorkTabGroups(
      [makeWorkTab({ id: 'diff:p1:working:a.ts', kind: 'diff', projectId: 'p1' })],
      projects,
      'p1',
    )
    expect(shouldShowSessionTabs(false, singleDiff.groupTabs, 'changes')).toBe(false)
    expect(shouldShowSessionTabs(false, singleDiff.groupTabs, 'files')).toBe(true)
    expect(shouldShowSessionTabs(false, singleDiff.groupTabs, 'conversation')).toBe(true)
  })
})
