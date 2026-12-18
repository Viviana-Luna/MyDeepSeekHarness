/**
 * 多路径受管项目注册表单元测试：覆盖旧工作区兼容接管、单项目多路径增改校验、
 * 移除路径防回魂、兄弟路径沙箱解析，以及删除项目时「永久删除会话」与「迁入 Work」两条完整路径。
 */
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ManagedProjectRegistry,
  type ProjectRegistrySessionHeaderView,
  type ProjectRegistryWorkspaceHost,
  type ProjectRegistryWorkspaceView,
} from '../src/runtime/workspace/project-registry.ts'

function createFakeHosts(initialWorkspaces: ProjectRegistryWorkspaceView[] = []) {
  let nextWorkspaceId = 1
  const workspaces = [...initialWorkspaces]
  const archivedSessionIds: string[] = []
  const storedHeaders: ProjectRegistrySessionHeaderView[] = []
  const deletedSessionIds: string[] = []
  const relocated: Array<{ sessionId: string; targetWorkspaceId: string; targetCwd: string }> = []

  const workspaceHost: ProjectRegistryWorkspaceHost = {
    get archivedSessionIds() {
      return archivedSessionIds
    },
    list: () => [...workspaces],
    create: async (path, title) => {
      const canonical = await realpath(path)
      const existing = workspaces.find(item => item.path === canonical)
      if (existing !== undefined) return existing
      const now = new Date().toISOString()
      const created: ProjectRegistryWorkspaceView = {
        id: `ws-${String(nextWorkspaceId++)}`,
        path: canonical,
        title: title ?? canonical,
        sessionIds: [],
        createdAt: now,
        updatedAt: now,
      }
      workspaces.unshift(created)
      return created
    },
    delete: async id => {
      const index = workspaces.findIndex(item => item.id === id)
      if (index < 0) return false
      workspaces.splice(index, 1)
      return true
    },
  }

  return {
    workspaces,
    archivedSessionIds,
    storedHeaders,
    deletedSessionIds,
    relocated,
    workspaceHost,
    sessionHost: {
      listStoredHeaders: vi.fn(async () => [...storedHeaders]),
      deleteSession: vi.fn(async (sessionId: string) => {
        deletedSessionIds.push(sessionId)
        const archiveIndex = archivedSessionIds.indexOf(sessionId)
        if (archiveIndex >= 0) archivedSessionIds.splice(archiveIndex, 1)
      }),
      relocateSessionToWorkspace: vi.fn(
        async (sessionId: string, targetWorkspaceId: string, targetCwd: string) => {
          relocated.push({ sessionId, targetWorkspaceId, targetCwd })
        },
      ),
    },
  }
}

describe('ManagedProjectRegistry 多路径项目注册表', () => {
  let rootDir = ''
  let dataDir = ''
  let workDir = ''
  let repoFrontend = ''
  let repoBackend = ''
  let repoOther = ''

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'mydsh-projects-test-'))
    dataDir = join(rootDir, 'data')
    workDir = join(rootDir, 'work')
    repoFrontend = join(rootDir, 'MyHoney-web')
    repoBackend = join(rootDir, 'MyHoney-api')
    repoOther = join(rootDir, 'OtherRepo')
    await Promise.all([
      mkdir(dataDir, { recursive: true }),
      mkdir(workDir, { recursive: true }),
      mkdir(repoFrontend, { recursive: true }),
      mkdir(repoBackend, { recursive: true }),
      mkdir(repoOther, { recursive: true }),
    ])
    workDir = await realpath(workDir)
    repoFrontend = await realpath(repoFrontend)
    repoBackend = await realpath(repoBackend)
    repoOther = await realpath(repoOther)
  })

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true })
  })

  it('自动兼容接管既有非 Work 工作区，并支持单项目配置多路径与兄弟路径沙箱解析', async () => {
    const hosts = createFakeHosts([
      {
        id: 'ws-work',
        path: workDir,
        title: 'Work',
        sessionIds: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'ws-legacy',
        path: repoOther,
        title: 'OtherRepo',
        sessionIds: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ])
    const registry = new ManagedProjectRegistry({
      dataDirectory: dataDir,
      workspaceHost: hosts.workspaceHost,
      sessionHost: hosts.sessionHost,
    })

    const initial = await registry.list(workDir)
    expect(initial.map(item => item.name)).toEqual(['OtherRepo'])

    const created = await registry.create({
      name: 'MyHoney',
      paths: [repoFrontend, repoBackend],
      workDirectory: workDir,
    })
    expect(created.name).toBe('MyHoney')
    expect(created.paths).toEqual([repoFrontend, repoBackend])
    expect(registry.resolveSiblingPaths(repoFrontend)).toEqual([repoBackend])
    expect(registry.resolveSiblingPaths(repoBackend)).toEqual([repoFrontend])
    expect(registry.resolveSiblingPaths(repoOther)).toEqual([])

    // 禁止把已被其他项目占用的路径或 Work 目录加入新项目。
    await expect(
      registry.create({ name: '冲突项目', paths: [repoBackend], workDirectory: workDir }),
    ).rejects.toThrow('MyHoney')
    await expect(
      registry.create({ name: 'Work拷贝', paths: [workDir], workDirectory: workDir }),
    ).rejects.toThrow('Work')
  })

  it('编辑项目移除路径时同步清理底层工作区，再次列表不会回魂旧路径', async () => {
    const hosts = createFakeHosts()
    const registry = new ManagedProjectRegistry({
      dataDirectory: dataDir,
      workspaceHost: hosts.workspaceHost,
      sessionHost: hosts.sessionHost,
    })
    const created = await registry.create({
      name: 'MyHoney',
      paths: [repoFrontend, repoBackend],
      workDirectory: workDir,
    })
    expect(hosts.workspaces.map(item => item.path)).toContain(repoBackend)

    const updated = await registry.update({
      projectId: created.id,
      name: 'MyHoney Core',
      paths: [repoFrontend],
      workDirectory: workDir,
    })
    expect(updated.name).toBe('MyHoney Core')
    expect(updated.paths).toEqual([repoFrontend])
    expect(hosts.workspaces.map(item => item.path)).not.toContain(repoBackend)

    const reloaded = await registry.list(workDir)
    expect(reloaded).toHaveLength(1)
    expect(reloaded[0]?.paths).toEqual([repoFrontend])
  })

  it('删除项目选择「同时删除会话」时一并永久删除所有路径下的活跃与已归档会话', async () => {
    const hosts = createFakeHosts()
    const registry = new ManagedProjectRegistry({
      dataDirectory: dataDir,
      workspaceHost: hosts.workspaceHost,
      sessionHost: hosts.sessionHost,
    })
    const project = await registry.create({
      name: 'MyHoney',
      paths: [repoFrontend, repoBackend],
      workDirectory: workDir,
    })
    hosts.archivedSessionIds.push('sess-archived-backend')
    hosts.storedHeaders.push(
      { id: 'sess-active-web', cwd: repoFrontend },
      { id: 'sess-archived-backend', cwd: repoBackend },
      { id: 'sess-subagent-web', cwd: repoFrontend },
      { id: 'sess-unrelated', cwd: repoOther },
    )

    const result = await registry.delete({
      projectId: project.id,
      sessionAction: 'delete-sessions',
      workDirectory: workDir,
    })
    expect(result.sessionAction).toBe('delete-sessions')
    expect(result.affectedSessionIds.toSorted()).toEqual([
      'sess-active-web',
      'sess-archived-backend',
      'sess-subagent-web',
    ])
    expect(hosts.deletedSessionIds.toSorted()).toEqual([
      'sess-active-web',
      'sess-archived-backend',
      'sess-subagent-web',
    ])
    expect(result.archivedSessionIds).toEqual([])
    expect(await registry.list(workDir)).toEqual([])
  })

  it('删除项目选择「归入 Work」时将全部活跃与已归档会话迁移到 Work 并保留归档标记', async () => {
    const hosts = createFakeHosts()
    const registry = new ManagedProjectRegistry({
      dataDirectory: dataDir,
      workspaceHost: hosts.workspaceHost,
      sessionHost: hosts.sessionHost,
    })
    const project = await registry.create({
      name: 'MyHoney',
      paths: [repoFrontend, repoBackend],
      workDirectory: workDir,
    })
    hosts.archivedSessionIds.push('sess-archived-backend')
    hosts.storedHeaders.push(
      { id: 'sess-active-web', cwd: repoFrontend },
      { id: 'sess-archived-backend', cwd: repoBackend },
    )

    const result = await registry.delete({
      projectId: project.id,
      sessionAction: 'move-to-work',
      workDirectory: workDir,
    })
    expect(result.sessionAction).toBe('move-to-work')
    expect(result.affectedSessionIds.toSorted()).toEqual([
      'sess-active-web',
      'sess-archived-backend',
    ])
    expect(hosts.relocated).toHaveLength(2)
    expect(hosts.relocated.every(item => item.targetCwd === workDir)).toBe(true)
    expect(result.archivedSessionIds).toEqual(['sess-archived-backend'])
    expect(await registry.list(workDir)).toEqual([])
  })
})
