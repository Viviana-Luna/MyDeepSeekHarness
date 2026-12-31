/**
 * 侧栏项目会话导航测试夹具（供 Vitest jsdom 用例复用）：
 * 提供标准遗留项目、Durable Workspace、Work 空间、原生会话与 ACP 历史/活动会话工厂函数。
 * 纯数据构造模块，不持有全局副作用或外部资源。
 */
import { WORK_PROJECT_ID, type ProjectSummary } from '../src/renderer/src/domain/project.ts'
import type { SessionSummary } from '../src/renderer/src/domain/session.ts'

/** 构造默认双项目与三条会话的遗留工作区夹具。 */
export function createLegacySidebarFixtures(): {
  readonly projects: readonly ProjectSummary[]
  readonly sessions: readonly SessionSummary[]
} {
  const projects: ProjectSummary[] = [
    {
      source: 'legacy',
      id: 'project-a',
      name: '甲项目',
      cwd: '/work/a',
      displayPath: '/work/a',
      sessionCount: 2,
      lastActivity: 300,
    },
    {
      source: 'legacy',
      id: 'project-b',
      name: '乙项目',
      cwd: '/work/b',
      displayPath: '/work/b',
      sessionCount: 1,
      lastActivity: 200,
    },
  ]
  const sessions: SessionSummary[] = [
    {
      sessionId: 'a-1',
      title: '甲项目当前会话',
      cwd: '/work/a',
      updatedAt: 300,
      running: false,
      blank: false,
    },
    {
      sessionId: 'a-2',
      title: '甲项目历史会话',
      cwd: '/work/a',
      updatedAt: 250,
      running: false,
      blank: false,
    },
    {
      sessionId: 'b-1',
      title: '乙项目会话',
      cwd: '/work/b',
      updatedAt: 200,
      running: false,
      blank: false,
    },
  ]
  return { projects, sessions }
}

/** 构造支持会话拖拽排序的 Durable Workspace 项目集合。 */
export function createDurableSidebarProjects(): readonly ProjectSummary[] {
  return [
    {
      source: 'workspace',
      projectAccessId: 'trusted-a',
      workspaceId: 'workspace-a',
      sessionIds: ['a-1', 'a-2'],
      id: 'project-a',
      name: '甲项目',
      cwd: '/work/a',
      displayPath: '/work/a',
      sessionCount: 2,
      lastActivity: 300,
    },
    {
      source: 'workspace',
      projectAccessId: 'trusted-b',
      workspaceId: 'workspace-b',
      sessionIds: ['b-1'],
      id: 'project-b',
      name: '乙项目',
      cwd: '/work/b',
      displayPath: '/work/b',
      sessionCount: 1,
      lastActivity: 200,
    },
  ]
}

/** 构造 Work 空间项目及其专属会话记录。 */
export function createWorkSpaceFixture(): {
  readonly project: ProjectSummary
  readonly session: SessionSummary
} {
  return {
    project: {
      source: 'legacy',
      isWork: true,
      id: WORK_PROJECT_ID,
      name: 'Work',
      cwd: '/Users/luna/.mydsh/work',
      displayPath: '~/.mydsh/work',
      sessionCount: 1,
      lastActivity: 500,
    },
    session: {
      sessionId: 'work-1',
      title: '整理周报',
      cwd: '/Users/luna/.mydsh/work',
      updatedAt: 500,
      running: false,
      blank: false,
    },
  }
}

/** 构造用于多项目原生与 ACP 混合置顶排序测试的会话与 ACP 历史集合。 */
export function createMixedPinFixtures() {
  const sessions: SessionSummary[] = [
    {
      sessionId: 'a-old',
      title: '甲旧置顶',
      cwd: '/work/a',
      updatedAt: 100,
      running: false,
      blank: false,
    },
    {
      sessionId: 'a-new',
      title: '甲新置顶',
      cwd: '/work/a',
      updatedAt: 500,
      running: false,
      blank: false,
    },
    {
      sessionId: 'b-only',
      title: '乙项目会话',
      cwd: '/work/b',
      updatedAt: 900,
      running: false,
      blank: false,
    },
  ]
  const acpHistory = [
    {
      profileId: 'builtin-antigravity',
      remoteSessionId: 'acp-r-mid',
      projectId: 'project-a',
      workspaceId: 'project-a',
      cwd: '/work/a',
      title: '甲 ACP 会话',
      source: 'local' as const,
      updatedAt: 300,
    },
    {
      profileId: 'builtin-antigravity',
      remoteSessionId: 'acp-r-b',
      projectId: 'project-b',
      workspaceId: 'project-b',
      cwd: '/work/b',
      title: '乙 ACP 会话',
      source: 'local' as const,
      updatedAt: 600,
    },
  ]
  return { sessions, acpHistory }
}
