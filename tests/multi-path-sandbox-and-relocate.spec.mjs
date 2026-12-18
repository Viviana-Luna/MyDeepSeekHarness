/**
 * 多路径沙箱与会话原子迁移底层单元测试：
 * 覆盖 writableRoots / Seatbelt / bwrap / Landlock 的 additionalWorkspaceRoots 传播、
 * SandboxPolicy 多根目录提供方注注册与上下文渲染，以及 JsonlSessionPersistence.relocateCwd 的原子迁移与错误路径。
 */
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { writableRoots } from '../packages/sandbox/sandbox/lib/roots.js'
import {
  bwrapProfileArgs,
  landlockProfileArgs,
  seatbeltProfileArgs,
} from '../packages/sandbox/sandbox-local/lib/profiles.js'
import { SandboxPolicyService } from '../packages/sandbox/sandbox-policy/lib/index.js'
import { SESSION_FORMAT_VERSION, SessionId } from '../packages/core/session/lib/index.js'
import { SessionPersistenceNotFoundError } from '../packages/session/session-persistence/lib/index.js'
import JsonlSessionPersistence from '../packages/session/session-persistence-jsonl/lib/index.js'
import { SessionProjectionRegistry } from '../packages/session/session-projection/lib/index.js'

describe('多路径项目沙箱与会话原子迁移', () => {
  let root = ''
  let repoA = ''
  let repoB = ''
  let workDir = ''
  let sessionStoreDir = ''

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'mydsh-multipath-core-')))
    repoA = join(root, 'repo-a')
    repoB = join(root, 'repo-b')
    workDir = join(root, 'work')
    sessionStoreDir = join(root, 'sessions')
    await Promise.all([
      mkdir(repoA, { recursive: true }),
      mkdir(repoB, { recursive: true }),
      mkdir(workDir, { recursive: true }),
      mkdir(sessionStoreDir, { recursive: true }),
    ])
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('writableRoots 与各平台沙箱配置在 workspace-write 下放行全部项目路径，read-only 保持封闭', () => {
    const writePolicy = {
      mode: 'workspace-write',
      workspaceRoot: repoA,
      additionalWorkspaceRoots: [repoB, repoA],
    }
    const roots = writableRoots(writePolicy)
    expect(roots).toContain(repoA)
    expect(roots).toContain(repoB)
    expect(roots.filter(item => item === repoA)).toHaveLength(1)

    const seatbelt = seatbeltProfileArgs(writePolicy).join(' ')
    expect(seatbelt).toContain(repoA)
    expect(seatbelt).toContain(repoB)

    const bwrap = bwrapProfileArgs(writePolicy)
    expect(bwrap).toContain(repoA)
    expect(bwrap).toContain(repoB)

    const landlock = landlockProfileArgs(writePolicy).join(' ')
    expect(landlock).toContain(repoA)
    expect(landlock).toContain(repoB)

    expect(
      writableRoots({
        mode: 'read-only',
        workspaceRoot: repoA,
        additionalWorkspaceRoots: [repoB],
      }),
    ).toEqual([])
  })

  it('SandboxPolicy 通过 workspaceRootsProvider 合并同项目兄弟目录，注销后恢复单路径', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(SessionProjectionRegistry).await()
      await ctx
        .plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: repoA })
        .await()

      expect(ctx.sandboxPolicy.resolve().additionalWorkspaceRoots).toBeUndefined()

      const unregister = ctx.sandboxPolicy.registerWorkspaceRootsProvider(workspaceRoot =>
        workspaceRoot === repoA ? [repoB, repoA] : [],
      )
      const resolved = ctx.sandboxPolicy.resolve()
      expect(resolved.workspaceRoot).toBe(repoA)
      expect(resolved.additionalWorkspaceRoots).toEqual([repoB])

      unregister()
      expect(ctx.sandboxPolicy.resolve().additionalWorkspaceRoots).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('JsonlSessionPersistence.relocateCwd 原子重写头目录、保留事件历史并处理幂等与缺失错误', async () => {
    const ctx = new Context()
    try {
      await ctx
        .plugin(JsonlSessionPersistence, { root: sessionStoreDir, compression: 'none' })
        .await()
      const id = SessionId('sess-relocate-test')
      const createdAt = Date.now()
      const handle = await ctx.sessionPersistence.create({
        id,
        version: SESSION_FORMAT_VERSION,
        createdAt,
        isSeeded: false,
        delegationDepth: 0,
        cwd: repoA,
        agentPreset: 'standard',
      })
      await handle.append([
        {
          type: 'user/message',
          seq: 0,
          time: createdAt + 1,
          surfaceOp: 'append',
          data: {
            id: 'msg-1',
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: '把这段会话安全迁移到 Work' }],
          },
        },
      ])
      await handle.flush()
      await handle.close()

      const relocatedHeader = await ctx.sessionPersistence.relocateCwd(id, workDir)
      expect(relocatedHeader.id).toBe(id)
      expect(relocatedHeader.cwd).toBe(workDir)
      expect(relocatedHeader.agentPreset).toBe('standard')

      // 再次迁移到同一目录时幂等返回，不抛错。
      const idempotentHeader = await ctx.sessionPersistence.relocateCwd(id, workDir)
      expect(idempotentHeader.cwd).toBe(workDir)

      // 重新打开后能通过头身份校验，且原有消息事件完整保留。
      const reopened = await ctx.sessionPersistence.open(id)
      try {
        expect(reopened.header.cwd).toBe(workDir)
        const read = await reopened.read()
        expect(read.events).toHaveLength(1)
        expect(read.events[0]?.type).toBe('user/message')
      } finally {
        await reopened.close()
      }

      const listed = await ctx.sessionPersistence.list()
      const entries = listed.filter(item => item.header.id === id)
      expect(entries).toHaveLength(1)
      expect(entries[0]?.header.cwd).toBe(workDir)

      // 不存在的会话应明确抛出 SessionPersistenceNotFoundError。
      await expect(
        ctx.sessionPersistence.relocateCwd(SessionId('sess-missing'), workDir),
      ).rejects.toThrow(SessionPersistenceNotFoundError)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
