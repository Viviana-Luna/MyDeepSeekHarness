/**
 * 多路径受管项目注册表单元测试：覆盖旧工作区兼容接管、单项目多路径增改校验、
 * 移除路径防回魂、兄弟路径沙箱解析，以及删除项目时「永久删除会话」与「迁入 Work」两条完整路径。
 */
import { mkdtemp, mkdir, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  shell: { showItemInFolder: vi.fn() },
}))

import { resolveDroppedDirectoriesRequest } from '../src/main/workspace/project-ipc-controller.ts'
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

  it('删除项目选择「同时删除会话」时仅删除项目名下全部会话与子代理，不误删同目录无关会话', async () => {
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
    await registry.attachSessionForWorkspacePath({
      workspacePath: repoFrontend,
      sessionId: 'sess-active-web',
      workDirectory: workDir,
    })
    await registry.attachSessionForWorkspacePath({
      workspacePath: repoBackend,
      sessionId: 'sess-archived-backend',
      workDirectory: workDir,
    })
    hosts.archivedSessionIds.push('sess-archived-backend')
    hosts.storedHeaders.push(
      { id: 'sess-active-web', cwd: repoFrontend },
      { id: 'sess-archived-backend', cwd: repoBackend },
      {
        id: 'sess-subagent-web',
        cwd: repoFrontend,
        origin: 'subagent',
        parentSession: 'sess-active-web',
      },
      { id: 'sess-foreign-same-dir', cwd: repoFrontend },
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
    expect(hosts.deletedSessionIds).not.toContain('sess-foreign-same-dir')
    expect(result.archivedSessionIds).toEqual([])
    expect(await registry.list(workDir)).toEqual([])
  })

  it('删除项目选择「归入 Work」时将项目名下全部活跃与已归档会话迁移到 Work 并保留归档标记', async () => {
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
    await registry.attachSessionForWorkspacePath({
      workspacePath: repoFrontend,
      sessionId: 'sess-active-web',
      workDirectory: workDir,
    })
    await registry.attachSessionForWorkspacePath({
      workspacePath: repoBackend,
      sessionId: 'sess-archived-backend',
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

  it('会话严格跟随项目：新增路径不吸收目录旧会话，移除路径保留会话并迁回主路径，且支持跨路径重排', async () => {
    const hosts = createFakeHosts()
    const registry = new ManagedProjectRegistry({
      dataDirectory: dataDir,
      workspaceHost: hosts.workspaceHost,
      sessionHost: hosts.sessionHost,
    })
    const project = await registry.create({
      name: 'MyHoney',
      paths: [repoFrontend],
      workDirectory: workDir,
    })
    expect(project.sessionIds).toEqual([])

    // 给项目新增第二个路径，即便该目录下存在历史旧会话也不得被自动吸入。
    hosts.storedHeaders.push({ id: 'sess-old-backend', cwd: repoBackend })
    const expanded = await registry.update({
      projectId: project.id,
      paths: [repoFrontend, repoBackend],
      workDirectory: workDir,
    })
    expect(expanded.sessionIds).toEqual([])

    // 在两个路径下新建会话均归属到该项目名下，并支持跨路径自由调整顺序。
    await registry.attachSessionForWorkspacePath({
      workspacePath: repoFrontend,
      sessionId: 'sess-web-1',
      workDirectory: workDir,
    })
    await registry.attachSessionForWorkspacePath({
      workspacePath: repoBackend,
      sessionId: 'sess-api-1',
      workDirectory: workDir,
    })
    hosts.storedHeaders.push(
      { id: 'sess-web-1', cwd: repoFrontend },
      { id: 'sess-api-1', cwd: repoBackend },
    )
    const reordered = await registry.reorderSession({
      projectId: project.id,
      sessionId: 'sess-web-1',
      beforeSessionId: 'sess-api-1',
      workDirectory: workDir,
    })
    expect(reordered.sessionIds).toEqual(['sess-web-1', 'sess-api-1'])

    // 移除次级路径后，项目会话不脱管不丢失，且原本落在次级路径的会话自动迁回主路径。
    const shrunk = await registry.update({
      projectId: project.id,
      paths: [repoFrontend],
      workDirectory: workDir,
    })
    expect(shrunk.sessionIds).toEqual(['sess-web-1', 'sess-api-1'])
    expect(hosts.relocated).toEqual([
      expect.objectContaining({ sessionId: 'sess-api-1', targetCwd: repoFrontend }),
    ])
  })

  it('冷启动预热前 resolveSiblingPaths 同步读取落盘配置，部分路径建库失败时自动回滚已建工作区', async () => {
    const hosts = createFakeHosts()
    const writer = new ManagedProjectRegistry({
      dataDirectory: dataDir,
      workspaceHost: hosts.workspaceHost,
      sessionHost: hosts.sessionHost,
    })
    await writer.create({
      name: 'MyHoney',
      paths: [repoFrontend, repoBackend],
      workDirectory: workDir,
    })

    // 全新实例未调用 list() 预热前即可同步返回兄弟目录供沙箱放行。
    const coldReader = new ManagedProjectRegistry({
      dataDirectory: dataDir,
      workspaceHost: hosts.workspaceHost,
      sessionHost: hosts.sessionHost,
    })
    expect(coldReader.resolveSiblingPaths(repoFrontend)).toEqual([repoBackend])

    // 第二个路径创建工作区失败时，必须回滚第一个路径刚创建的工作区。
    const failingHosts = createFakeHosts()
    let calls = 0
    const origCreate = failingHosts.workspaceHost.create
    failingHosts.workspaceHost.create = async (path, title) => {
      calls += 1
      if (calls === 2) throw new Error('模拟第二个工作区注册失败')
      return origCreate(path, title)
    }
    const failingRegistry = new ManagedProjectRegistry({
      dataDirectory: join(rootDir, 'data-rollback'),
      workspaceHost: failingHosts.workspaceHost,
      sessionHost: failingHosts.sessionHost,
    })
    await expect(
      failingRegistry.create({
        name: 'RollbackCase',
        paths: [repoFrontend, repoBackend],
        workDirectory: workDir,
      }),
    ).rejects.toThrow('模拟第二个工作区注册失败')
    expect(failingHosts.workspaces).toHaveLength(0)
  })

  it('损坏的 projects.json 自动备份留档、符号链接路径正常匹配兄弟目录且删除先停主会话后停子代理', async () => {
    const corruptDataDir = join(rootDir, 'data-corrupt')
    await mkdir(corruptDataDir, { recursive: true })
    await writeFile(join(corruptDataDir, 'projects.json'), '{not-valid-json', 'utf8')

    const hosts = createFakeHosts()
    const registry = new ManagedProjectRegistry({
      dataDirectory: corruptDataDir,
      workspaceHost: hosts.workspaceHost,
      sessionHost: hosts.sessionHost,
    })
    expect(await registry.list(workDir)).toEqual([])
    const entries = await readdir(corruptDataDir)
    expect(entries.some(name => name.startsWith('projects.json.corrupt.'))).toBe(true)

    const project = await registry.create({
      name: 'MyHoney',
      paths: [repoFrontend, repoBackend],
      workDirectory: workDir,
    })
    const symlinkPath = join(rootDir, 'frontend-link')
    await symlink(repoFrontend, symlinkPath, process.platform === 'win32' ? 'junction' : 'dir')
    expect(registry.resolveSiblingPaths(symlinkPath)).toEqual([repoBackend])

    await registry.attachSessionForWorkspacePath({
      workspacePath: repoFrontend,
      sessionId: 'sess-primary-1',
      workDirectory: workDir,
    })
    hosts.storedHeaders.push(
      {
        id: 'sess-subagent-1',
        cwd: repoFrontend,
        origin: 'subagent',
        parentSession: 'sess-primary-1',
      },
      { id: 'sess-primary-1', cwd: repoFrontend, origin: 'user' },
    )
    const deleted = await registry.delete({
      projectId: project.id,
      sessionAction: 'delete-sessions',
      workDirectory: workDir,
    })
    expect(deleted.affectedSessionIds).toEqual(['sess-primary-1', 'sess-subagent-1'])
    expect(hosts.deletedSessionIds).toEqual(['sess-primary-1', 'sess-subagent-1'])
  })

  it('resolveDroppedDirectoriesRequest 仅保留真实存在的规范目录，过滤普通文件、相对路径与重复符号链接', async () => {
    const plainFile = join(rootDir, 'readme.txt')
    await writeFile(plainFile, 'hello', 'utf8')
    const linkDir = join(rootDir, 'web-link')
    await symlink(repoFrontend, linkDir, process.platform === 'win32' ? 'junction' : 'dir')

    const result = await resolveDroppedDirectoriesRequest({
      absolutePaths: [
        repoFrontend,
        linkDir,
        plainFile,
        'relative/path',
        join(rootDir, 'not-exists'),
        repoBackend,
      ],
    })
    expect(result.directories).toEqual([repoFrontend, repoBackend])
    expect(result.skippedCount).toBe(3)
    await expect(resolveDroppedDirectoriesRequest({ invalid: true })).rejects.toThrow(
      '拖入目录解析请求无效',
    )
  })
})
