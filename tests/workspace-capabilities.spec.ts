/**
 * Workspace 能力契约解析单元测试（运行在 Vitest Node 进程）：
 * 校验归档快照、Workspace 列表、幂等创建、排序与会话创建结果的字段裁剪与边界拒绝规则；
 * 纯数据校验测试，无外部副作用。
 */
import { describe, expect, it } from 'vitest'
import {
  DESKTOP_ARCHIVED_SESSION_ID_MAX_LENGTH,
  DESKTOP_ARCHIVED_SESSION_MAX_ITEMS,
  DESKTOP_WORKSPACE_ID_MAX_LENGTH,
  DESKTOP_WORKSPACE_MAX_ITEMS,
  parseDesktopWorkspaceArchiveSnapshot,
  parseDesktopWorkspaceCreateResult,
  parseDesktopWorkspaceListResult,
  parseDesktopWorkspaceOrderResult,
  parseDesktopWorkspaceSessionCreateResult,
} from '../src/shared/workspace-capabilities.ts'

function createWorkspaceRecord(
  overrides: Partial<{
    workspaceId: string
    path: string
    title: string
    sessionIds: string[]
    createdAt: string
    updatedAt: string
  }> = {},
) {
  return {
    workspaceId: '工作区-1',
    path: '/Users/test-user/项目一',
    title: '项目一',
    sessionIds: ['会话-2', '会话-1'],
    createdAt: '2026-08-29T16:00:00.000Z',
    updatedAt: '2026-08-30T01:00:00.000Z',
    ...overrides,
  }
}

describe('Workspace 归档会话集合解析', () => {
  it('仅提取归档会话 ID 集合并剥离 Workspace 路径等内部字段', () => {
    const parsed = parseDesktopWorkspaceArchiveSnapshot({
      items: [{ workspaceId: '工作区-1', path: '/Users/test-user/不得外发' }],
      archivedSessionIds: ['会话-1', '会话-2'],
      internal: '不外发',
    })

    expect(parsed).toEqual({ archivedSessionIds: ['会话-1', '会话-2'] })
  })

  it('拦截重复 ID、空字符串、超长 ID 与超上限集合', () => {
    const oversizedIds = Array.from(
      { length: DESKTOP_ARCHIVED_SESSION_MAX_ITEMS + 1 },
      (_, index) => `会话-${String(index)}`,
    )
    const invalidSnapshots = [
      { archivedSessionIds: ['会话-1', '会话-1'] },
      { archivedSessionIds: [''] },
      { archivedSessionIds: ['会'.repeat(DESKTOP_ARCHIVED_SESSION_ID_MAX_LENGTH + 1)] },
      { archivedSessionIds: oversizedIds },
    ]

    for (const candidate of invalidSnapshots) {
      expect(() => parseDesktopWorkspaceArchiveSnapshot(candidate)).toThrow('无效的归档会话集合')
    }
  })
})

describe('Durable Workspace 结果契约解析', () => {
  it('保持 Workspace 与 Session 顺序并过滤响应中的未声明字段', () => {
    const first = createWorkspaceRecord()
    const second = createWorkspaceRecord({
      workspaceId: '工作区-2',
      path: '/Users/test-user/项目二',
      title: '项目二',
      sessionIds: ['会话-3'],
    })

    const parsed = parseDesktopWorkspaceListResult({
      items: [{ ...first, internal: '不外发' }, second],
      archivedSessionIds: ['会话-1'],
      internal: '不外发',
    })

    expect(parsed).toEqual({
      items: [first, second],
      archivedSessionIds: ['会话-1'],
    })
  })

  it('解析幂等创建、排序与按 Workspace 创建会话的返回结构并裁剪多余字段', () => {
    const primary = createWorkspaceRecord()

    expect(
      parseDesktopWorkspaceCreateResult({
        workspace: { ...primary, secret: '不外发' },
        created: false,
        internal: true,
      }),
    ).toEqual({ workspace: primary, created: false })

    expect(
      parseDesktopWorkspaceOrderResult({
        workspaceIds: ['工作区-2', '工作区-1'],
        internal: true,
      }),
    ).toEqual({ workspaceIds: ['工作区-2', '工作区-1'] })

    expect(
      parseDesktopWorkspaceSessionCreateResult({
        sessionId: '会话-4',
        agentPreset: 'standard',
        cwd: '/不得外发',
      }),
    ).toEqual({ sessionId: '会话-4', agentPreset: 'standard' })
  })

  it('拦截缺字段、相对路径、非法时间、重复条目、跨区会话冲突与数量上限溢出', () => {
    const primary = createWorkspaceRecord()
    const oversizedWorkspaces = Array.from(
      { length: DESKTOP_WORKSPACE_MAX_ITEMS + 1 },
      (_, index) =>
        createWorkspaceRecord({
          workspaceId: `工作区-${String(index)}`,
          path: `/Users/test-user/项目-${String(index)}`,
          sessionIds: [],
        }),
    )

    const invalidListPayloads = [
      { items: [createWorkspaceRecord({ workspaceId: '' })], archivedSessionIds: [] },
      { items: [createWorkspaceRecord({ path: '相对路径' })], archivedSessionIds: [] },
      { items: [createWorkspaceRecord({ createdAt: '不是时间' })], archivedSessionIds: [] },
      { items: [primary, primary], archivedSessionIds: [] },
      {
        items: [
          primary,
          createWorkspaceRecord({
            workspaceId: '工作区-2',
            path: '/Users/test-user/项目二',
            sessionIds: ['会话-1'],
          }),
        ],
        archivedSessionIds: [],
      },
      { items: oversizedWorkspaces, archivedSessionIds: [] },
    ]

    for (const payload of invalidListPayloads) {
      expect(() => parseDesktopWorkspaceListResult(payload)).toThrow('无效的 Workspace')
    }

    expect(() =>
      parseDesktopWorkspaceCreateResult({
        workspace: primary,
        created: 'true',
      }),
    ).toThrow('无效的 Workspace 创建结果')

    expect(() =>
      parseDesktopWorkspaceOrderResult({
        workspaceIds: ['工作区-1', '工作区-1'],
      }),
    ).toThrow('无效的 Workspace 顺序')

    expect(() =>
      parseDesktopWorkspaceOrderResult({
        workspaceIds: ['工'.repeat(DESKTOP_WORKSPACE_ID_MAX_LENGTH + 1)],
      }),
    ).toThrow('无效的 Workspace ID')

    expect(() =>
      parseDesktopWorkspaceSessionCreateResult({
        sessionId: '',
      }),
    ).toThrow('无效的 Session 创建结果')
  })
})
