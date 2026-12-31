/**
 * 沙箱策略与工作区动态挂载联动测试：
 * 验证 0 路径工作区自动收紧为只读（无本地项目路径写入权限），以及挂载/换绑多路径后
 * 原生会话无需重建即可实时读取工作区最新主路径与附加挂载目录。
 */
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import SandboxPolicyService from '../packages/sandbox/sandbox-policy/lib/index.js'

describe('SandboxPolicyService 工作区动态挂载策略', () => {
  let rootDir = ''
  let workDir = ''
  let repoA = ''
  let repoB = ''

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'mydsh-sandbox-mounts-'))
    workDir = join(rootDir, 'work')
    repoA = join(rootDir, 'repo-a')
    repoB = join(rootDir, 'repo-b')
    await Promise.all([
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

  it('0 路径工作区降级为只读无路径写入权限，挂载或切换路径后立即可写全部挂载目录', () => {
    const ctx = new Context()
    const service = new SandboxPolicyService(ctx, {
      mode: 'workspace-write',
      workspaceRoot: workDir,
    })
    let mountContext = {
      projectName: '动态工作区',
      primaryPath: null,
      mountedPaths: [],
      unmounted: true,
    }
    const unregister = service.registerWorkspaceContextProvider(() => mountContext)
    const session = { id: 'sess-dynamic-1', header: { cwd: workDir } }
    try {
      // 1. 0 路径时自动将 workspace-write 钳制为 read-only，不授予任何本地目录写入权限。
      const clamped = service.resolve({ session, mode: 'workspace-write' })
      expect(clamped.mode).toBe('read-only')
      expect(clamped.additionalWritableRoots).toBeUndefined()

      // 2. 动态挂载 [repoA, repoB] 后，即使 session.header.cwd 仍指向旧停靠目录，也会立即解析到最新挂载列表。
      mountContext = {
        projectName: '动态工作区',
        primaryPath: repoA,
        mountedPaths: [repoA, repoB],
        unmounted: false,
      }
      const mounted = service.resolve({ session, mode: 'workspace-write' })
      expect(mounted.mode).toBe('workspace-write')
      expect(mounted.workspaceRoot).toBe(repoA)
      expect(mounted.additionalWritableRoots).toEqual([repoB])

      // 3. 卸载全部路径回到 0 路径，立即收回本地目录写入权限。
      mountContext = {
        projectName: '动态工作区',
        primaryPath: null,
        mountedPaths: [],
        unmounted: true,
      }
      const revoked = service.resolve({ session, mode: 'workspace-write' })
      expect(revoked.mode).toBe('read-only')
      expect(revoked.additionalWritableRoots).toBeUndefined()

      // 4. 配置的挂载目录全部在磁盘上消失时自动降级为只读，避免原 baseWorkspaceRoot 保留写入权。
      mountContext = {
        projectName: '动态工作区',
        primaryPath: join(rootDir, 'missing-dir'),
        mountedPaths: [join(rootDir, 'missing-dir')],
        unmounted: false,
      }
      const allMissing = service.resolve({ session, mode: 'workspace-write' })
      expect(allMissing.mode).toBe('read-only')
      expect(allMissing.additionalWritableRoots).toBeUndefined()
    } finally {
      unregister()
    }
  })

  it('子代理沿 parentSession 溯源顶层会话归属，遵守 0 路径降级且不越权访问共享目录另一项目', () => {
    const ctx = new Context()
    const parentZero = { id: 'sess-zero-parent', header: { cwd: workDir } }
    const childZero = {
      id: 'sess-zero-child',
      header: { cwd: workDir, origin: 'subagent', parentSession: 'sess-zero-parent' },
    }
    const parentProjectA = { id: 'sess-a-parent', header: { cwd: repoA } }
    const childProjectA = {
      id: 'sess-a-child',
      header: { cwd: repoA, origin: 'subagent', parentSession: 'sess-a-parent' },
    }
    const sessionMap = new Map([
      [parentZero.id, parentZero],
      [childZero.id, childZero],
      [parentProjectA.id, parentProjectA],
      [childProjectA.id, childProjectA],
    ])
    ctx.provide('sessions', { get: id => sessionMap.get(id) })

    const service = new SandboxPolicyService(ctx, {
      mode: 'workspace-write',
      workspaceRoot: workDir,
    })
    const unregister = service.registerWorkspaceContextProvider((_cwd, sessionId) => {
      if (sessionId === parentZero.id) {
        return {
          projectName: '零路径空间',
          primaryPath: null,
          mountedPaths: [],
          unmounted: true,
        }
      }
      if (sessionId === parentProjectA.id) {
        return {
          projectName: '项目甲',
          primaryPath: repoA,
          mountedPaths: [repoA, repoB],
          unmounted: false,
        }
      }
      return null
    })
    try {
      const zeroChildPolicy = service.resolve({ session: childZero, mode: 'workspace-write' })
      expect(zeroChildPolicy.mode).toBe('read-only')

      const projectAChildPolicy = service.resolve({
        session: childProjectA,
        mode: 'workspace-write',
      })
      expect(projectAChildPolicy.mode).toBe('workspace-write')
      expect(projectAChildPolicy.workspaceRoot).toBe(repoA)
      expect(projectAChildPolicy.additionalWritableRoots).toEqual([repoB])
    } finally {
      unregister()
    }
  })
})
