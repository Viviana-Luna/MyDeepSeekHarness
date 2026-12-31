/**
 * renderer 会话与项目领域模型单元测试（运行在 Vitest Node 环境）：
 * 校验会话列表解析排序、标题优先级回退、项目按目录聚合、Durable Workspace 与 Work 空间分流及草稿项目解析。
 */
import { describe, expect, it } from 'vitest'

import {
  WORK_PROJECT_ID,
  deriveProjects,
  deriveWorkspaceProjects,
  deriveWorkspaceSpaces,
  projectIdForCwd,
  resolveDraftProject,
  sessionsForProject,
} from '../src/renderer/src/domain/project.ts'
import {
  parseSessionList,
  sessionTitle,
  type SessionSummary,
} from '../src/renderer/src/domain/session.ts'

function createSummary(sessionId: string, updatedAt: number, cwd?: string): SessionSummary {
  const base: SessionSummary = {
    sessionId,
    updatedAt,
    running: false,
    blank: false,
  }
  return cwd === undefined ? base : { ...base, cwd }
}

describe('Session 领域模型解析与标题推导', () => {
  it('剔除无效记录、归一运行状态字段并按更新时间倒序排列', () => {
    const parsed = parseSessionList({
      items: [
        { sessionId: '较早', updatedAt: 10, status: 'running', blank: false, cwd: '/项目/甲' },
        { sessionId: '', updatedAt: 99 },
        null,
        { sessionId: '最近', updatedAt: 30, running: false, blank: true },
        { sessionId: '时间无效', updatedAt: '未知' },
      ],
    })

    expect(parsed).toEqual({
      items: [
        expect.objectContaining({ sessionId: '最近', updatedAt: 30, blank: true }),
        expect.objectContaining({
          sessionId: '较早',
          updatedAt: 10,
          running: true,
          cwd: '/项目/甲',
        }),
        expect.objectContaining({ sessionId: '时间无效', updatedAt: 0 }),
      ],
    })
    expect(parseSessionList(undefined)).toEqual({ items: [] })
  })

  it('按投影标题、显式标题、名称、空白状态依次推导展示标题', () => {
    const base = createSummary('会话', 1)

    expect(
      sessionTitle({
        ...base,
        projections: { values: { title: '  投影标题  ' } },
        title: '显式标题',
        name: '名称',
      }),
    ).toBe('  投影标题  ')
    expect(sessionTitle({ ...base, title: '显式标题', name: '名称' })).toBe('显式标题')
    expect(sessionTitle({ ...base, name: '名称' })).toBe('名称')
    expect(sessionTitle({ ...base, blank: true })).toBe('新会话')
    expect(sessionTitle(base)).toBe('未命名会话')
  })
})

describe('Project 与 Workspace 空间聚合模型', () => {
  it('按 cwd 聚类目录项目，忽略无目录会话且不生成伪项目', () => {
    const items = [
      createSummary('甲一', 50, '/Users/luna/work/甲'),
      createSummary('甲二', 80, '/Users/luna/work/甲'),
      createSummary('乙一', 70, '/opt/work/乙'),
      createSummary('散落一', 90),
      createSummary('散落二', 40),
    ]

    expect(deriveProjects(items)).toEqual([
      expect.objectContaining({
        id: projectIdForCwd('/Users/luna/work/甲'),
        name: '甲',
        displayPath: '~/work/甲',
        sessionCount: 2,
        lastActivity: 80,
      }),
      expect.objectContaining({
        id: projectIdForCwd('/opt/work/乙'),
        name: '乙',
        displayPath: '/opt/work/乙',
        sessionCount: 1,
        lastActivity: 70,
      }),
    ])
  })

  it('精确过滤项目下属会话，并将 Work 会话与未绑定历史会话分流到各自集合', () => {
    const baseSessions = [
      createSummary('甲', 30, '/work/甲'),
      createSummary('乙', 20, '/work/乙'),
      createSummary('无项目', 10),
    ]
    const legacyProjects = deriveProjects(baseSessions)
    const projectB = legacyProjects.find(entry => entry.id === projectIdForCwd('/work/乙'))

    expect(sessionsForProject(baseSessions, projectB).map(entry => entry.sessionId)).toEqual(['乙'])
    expect(sessionsForProject(baseSessions, undefined)).toEqual([])

    const workDir = '/Users/luna/.mydsh/work'
    const allSessions = [
      ...baseSessions,
      createSummary('散落工作目录', 5, '/work/散落'),
      createSummary('Work任务', 95, workDir),
    ]
    const workspaceList = [
      {
        workspaceId: '工作区-甲',
        path: '/work/甲',
        title: '甲工作区',
        sessionIds: ['乙', '甲'],
        createdAt: '2026-08-29T16:00:00.000Z',
        updatedAt: '2026-08-30T01:00:00.000Z',
      },
    ]

    const durableProjects = deriveWorkspaceProjects(allSessions, workspaceList, [
      {
        id: '受信任-甲',
        name: '甲',
        cwd: '/work/甲',
        displayPath: '/work/甲',
        sessionCount: 2,
        lastActivity: 30,
      },
    ])

    expect(durableProjects.map(entry => entry.id)).toEqual([projectIdForCwd('/work/甲')])
    expect(durableProjects[0]?.projectAccessId).toBe('受信任-甲')
    expect(
      sessionsForProject(allSessions, durableProjects[0]).map(entry => entry.sessionId),
    ).toEqual(['乙', '甲'])

    const spaces = deriveWorkspaceSpaces({
      sessions: allSessions,
      workspaces: workspaceList,
      registeredProjects: [],
      workWorkspacePath: workDir,
    })

    expect(spaces.projects.map(entry => entry.id)).toEqual([projectIdForCwd('/work/甲')])
    expect(spaces.workProject.id).toBe(WORK_PROJECT_ID)
    expect(
      sessionsForProject(allSessions, spaces.workProject).map(entry => entry.sessionId),
    ).toEqual(['Work任务'])
    expect(spaces.orphanSessions.map(entry => entry.sessionId)).toEqual(['无项目', '散落工作目录'])
  })

  it('未绑定 Durable Workspace 的同目录历史会话在 resolveDraftProject 中返回 undefined，仅 legacy 项目按 cwd 兜底', () => {
    const bound = createSummary('已绑定', 100, '/work/甲')
    const sameCwdOrphan = createSummary('未绑定同目录', 200, '/work/甲')
    const legacyOnly = createSummary('旧目录会话', 300, '/work/legacy')

    const spaces = deriveWorkspaceSpaces({
      sessions: [bound, sameCwdOrphan],
      workspaces: [
        {
          workspaceId: 'ws-alpha',
          path: '/work/甲',
          title: '甲工作区',
          sessionIds: ['已绑定'],
          createdAt: '2026-08-29T16:00:00.000Z',
          updatedAt: '2026-08-30T01:00:00.000Z',
        },
      ],
    })

    expect(
      resolveDraftProject({
        projects: spaces.projects,
        workProject: spaces.workProject,
        sessions: [bound, sameCwdOrphan],
        session: sameCwdOrphan,
        newSessionProjectId: null,
        selectedProjectId: spaces.projects[0]?.id ?? null,
      }),
    ).toBeUndefined()

    const legacyProjects = deriveProjects([legacyOnly])
    expect(
      resolveDraftProject({
        projects: legacyProjects,
        sessions: [legacyOnly],
        session: legacyOnly,
        newSessionProjectId: null,
        selectedProjectId: null,
      })?.id,
    ).toBe(projectIdForCwd('/work/legacy'))
  })
})
