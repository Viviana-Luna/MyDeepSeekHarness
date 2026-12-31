/**
 * 受管项目注册表回调队列外执行、同步抛错隔离与校验边界回归测试。
 * 独立拆分自 `managed-project-registry.spec.ts` 以保持单测试文件在规范行数上限内。
 */
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseStoredProjectsDocument } from '../src/runtime/workspace/project-registry-helpers.ts'
import {
  ManagedProjectRegistry,
  type ProjectRegistrySessionHeaderView,
  type ProjectRegistrySessionHost,
  type ProjectRegistryWorkspaceHost,
  type ProjectRegistryWorkspaceView,
} from '../src/runtime/workspace/project-registry.ts'

function createFakeHosts() {
  let seq = 0
  const workspaces: ProjectRegistryWorkspaceView[] = []
  const archivedSessionIds: string[] = []
  const storedHeaders: ProjectRegistrySessionHeaderView[] = []
  const deletedSessionIds: string[] = []
  const relocated: { sessionId: string; targetWorkspaceId: string; targetCwd: string }[] = []

  const workspaceHost: ProjectRegistryWorkspaceHost = {
    get archivedSessionIds() {
      return archivedSessionIds
    },
    list: () => workspaces,
    create: async (path, title = path) => {
      const now = new Date().toISOString()
      const created: ProjectRegistryWorkspaceView = {
        id: `ws-${String(++seq)}`,
        path,
        title,
        sessionIds: [],
        createdAt: now,
        updatedAt: now,
      }
      workspaces.push(created)
      return created
    },
    delete: async id => {
      const index = workspaces.findIndex(item => item.id === id)
      if (index < 0) return false
      workspaces.splice(index, 1)
      return true
    },
  }

  const sessionHost: ProjectRegistrySessionHost = {
    listStoredHeaders: async () => storedHeaders,
    deleteSession: async sessionId => {
      deletedSessionIds.push(sessionId)
    },
    relocateSessionToWorkspace: async (sessionId, targetWorkspaceId, targetCwd) => {
      relocated.push({ sessionId, targetWorkspaceId, targetCwd })
    },
  }

  return {
    workspaces,
    storedHeaders,
    deletedSessionIds,
    relocated,
    workspaceHost,
    sessionHost,
  }
}

describe('ManagedProjectRegistry 回调防死锁与边界校验', () => {
  let rootDir = ''
  let dataDir = ''
  let workDir = ''
  let repoA = ''
  let repoB = ''

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'mydsh-registry-lifecycle-'))
    dataDir = join(rootDir, 'data')
    workDir = join(rootDir, 'work')
    repoA = join(rootDir, 'repo-a')
    repoB = join(rootDir, 'repo-b')
    await Promise.all([
      mkdir(dataDir, { recursive: true }),
      mkdir(workDir, { recursive: true }),
      mkdir(repoA, { recursive: true }),
      mkdir(repoB, { recursive: true }),
    ])
    workDir = await realpath(workDir)
    repoA = await realpath(repoA)
    repoB = await realpath(repoB)
  })

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true })
  })

  it('路径变更与删除回调在队列外执行：重入 list() 不死锁，同步抛错不影响已落盘操作', async () => {
    const hosts = createFakeHosts()
    let listFromUpdateCallback = 0
    let listFromDeleteCallback = 0
    const holder: { registry?: ManagedProjectRegistry } = {}
    const registry = new ManagedProjectRegistry({
      dataDirectory: dataDir,
      workspaceHost: hosts.workspaceHost,
      sessionHost: hosts.sessionHost,
      onProjectPathsUpdated: async () => {
        const snapshot = await holder.registry!.list(workDir)
        listFromUpdateCallback = snapshot.length
      },
      onProjectDeleted: () => {
        // 验证同步抛错也会被安全隔离而不让已提交删除报错，且此时队列已释放可重入 list()。
        void holder.registry!.list(workDir).then(items => {
          listFromDeleteCallback = items.length
        })
        throw new Error('模拟联动回调同步异常')
      },
    })
    holder.registry = registry

    const created = await registry.create({
      name: '防死锁项目',
      paths: [],
      workDirectory: workDir,
    })
    const updated = await registry.update({
      projectId: created.id,
      paths: [repoA],
      workDirectory: workDir,
    })
    expect(updated.paths).toEqual([repoA])
    expect(listFromUpdateCallback).toBe(1)

    await expect(
      registry.attachSession({
        projectId: created.id,
        sessionId: '   ',
        workDirectory: workDir,
      }),
    ).rejects.toThrow('会话标识无效')

    const deleted = await registry.delete({
      projectId: created.id,
      sessionAction: 'delete-sessions',
      workDirectory: workDir,
    })
    expect(deleted.projectId).toBe(created.id)
    expect(await registry.list(workDir)).toEqual([])
    expect(listFromDeleteCallback).toBe(0)
  })

  it('旧路径全部被外部删除后新增路径可迁回 Work 中的会话，且损坏存储项会被拒绝', async () => {
    const hosts = createFakeHosts()
    const registry = new ManagedProjectRegistry({
      dataDirectory: dataDir,
      workspaceHost: hosts.workspaceHost,
      sessionHost: hosts.sessionHost,
    })
    const created = await registry.create({
      name: '失联路径恢复',
      paths: [repoA],
      workDirectory: workDir,
    })
    await registry.attachSession({
      projectId: created.id,
      sessionId: 'sess-parked',
      workDirectory: workDir,
    })
    await rm(repoA, { recursive: true, force: true })
    hosts.storedHeaders.push({ id: 'sess-parked', cwd: workDir })

    const updated = await registry.update({
      projectId: created.id,
      paths: [repoA, repoB],
      workDirectory: workDir,
    })
    expect(updated.paths).toEqual([repoA, repoB])
    expect(hosts.relocated).toEqual([
      expect.objectContaining({ sessionId: 'sess-parked', targetCwd: repoB }),
    ])

    // 非空但全部路径非法的损坏条目不得被静默降级为 0 路径项目。
    const parsed = parseStoredProjectsDocument(
      JSON.stringify({
        version: 2,
        projects: [
          { id: 'bad-paths', name: '损坏项', paths: ['relative/path', '/bad\0path'] },
          { id: 'good-empty', name: '合法空工作区', paths: [], sessionIds: [] },
        ],
      }),
    )
    expect(parsed.map(item => item.id)).toEqual(['good-empty'])
  })
})
