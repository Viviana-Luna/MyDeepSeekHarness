/**
 * 多路径沙箱与会话原子迁移底层单元测试：
 * 覆盖 writableRoots / Seatbelt / bwrap / Landlock 的 additionalWritableRoots 传播、
 * SandboxPolicy 多根目录提供方注册与缺失目录容错，以及 JsonlSessionPersistence.relocateCwd 的原子迁移与错误路径。
 */
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ApiSessionAgentController } from '../packages/api/session-controller/lib/agent.js'
import { SandboxInvalidRootError, writableRoots } from '../packages/sandbox/sandbox/lib/roots.js'
import { bwrapProfileArgs } from '../packages/util/bwrap/lib/index.js'
import {
  landlockProfileArgs,
  seatbeltProfileArgs,
} from '../packages/sandbox/sandbox-local/lib/profiles.js'
import { SandboxPolicyService } from '../packages/sandbox/sandbox-policy/lib/index.js'
import { SESSION_FORMAT_VERSION, SessionId } from '../packages/core/session/lib/index.js'
import { SessionPersistenceNotFoundError } from '../packages/session/session-persistence/lib/index.js'
import {
  generationLogFilename,
  sessionDir,
} from '../packages/session/session-persistence-jsonl/lib/format.js'
import * as JsonlSessionPersistence from '../packages/session/session-persistence-jsonl/lib/index.js'
import PersistedSessionDataService from '../packages/session/session-data-persisted/lib/index.js'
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
      additionalWritableRoots: [repoB, repoA],
    }
    const roots = writableRoots(writePolicy)
    expect(roots).toContain(repoA)
    expect(roots).toContain(repoB)
    expect(roots.filter(item => item === repoA)).toHaveLength(1)

    const seatbelt = seatbeltProfileArgs(writePolicy).join(' ')
    expect(seatbelt).toContain(`(subpath ${JSON.stringify(repoA)})`)
    expect(seatbelt).toContain(`(subpath ${JSON.stringify(repoB)})`)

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
        additionalWritableRoots: [repoB],
      }),
    ).toEqual([])

    // 上游显式 additionalWritableRoots 对不存在路径保持 fail-closed 校验；缺失的多路径兄弟目录由 SandboxPolicy 提供方在解析阶段过滤。
    const missingExtra = join(root, 'missing-secondary')
    const mixedPolicy = {
      mode: 'workspace-write',
      workspaceRoot: repoA,
      additionalWritableRoots: [repoB, missingExtra],
    }
    expect(() => bwrapProfileArgs(mixedPolicy)).toThrow(SandboxInvalidRootError)
    expect(() => landlockProfileArgs(mixedPolicy)).toThrow(SandboxInvalidRootError)
  })

  it('ApiSessionAgentController.withReleasedSession 透传操作返回值，避免 relocateSession 收到 undefined', async () => {
    const fakeCtx = {
      on: () => () => undefined,
      typert: {
        lookups: { configure: () => undefined },
        contexts: { configureHost: () => undefined },
      },
      agents: { get: () => undefined },
      sessions: { get: () => undefined },
      workspaceRegistry: { archivedSessionIds: [] },
    }
    const controller = new ApiSessionAgentController(fakeCtx)
    const expected = { id: SessionId('sess-return-check'), cwd: workDir }
    const actual = await controller.withReleasedSession(
      SessionId('sess-return-check'),
      async () => expected,
    )
    expect(actual).toBe(expected)
  })

  it('SandboxPolicy 通过 workspaceRootsProvider 合并同项目兄弟目录，自动过滤缺失路径，注销后恢复单路径', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(PersistedSessionDataService).await()
      await ctx.plugin(SessionProjectionRegistry).await()
      await ctx
        .plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: repoA })
        .await()

      expect(ctx.sandboxPolicy.resolve().additionalWritableRoots).toBeUndefined()

      const missingExtra = join(root, 'missing-secondary')
      const unregister = ctx.sandboxPolicy.registerWorkspaceRootsProvider(workspaceRoot =>
        workspaceRoot === repoA ? [repoB, repoA, missingExtra] : [],
      )
      const resolved = ctx.sandboxPolicy.resolve()
      expect(resolved.workspaceRoot).toBe(repoA)
      expect(resolved.additionalWritableRoots).toEqual([repoB])

      unregister()
      expect(ctx.sandboxPolicy.resolve().additionalWritableRoots).toBeUndefined()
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

      // 不存在的会话应明确抛出 SessionPersistenceNotFoundError，相对路径应直接拒绝。
      await expect(
        ctx.sessionPersistence.relocateCwd(SessionId('sess-missing'), workDir),
      ).rejects.toThrow(SessionPersistenceNotFoundError)
      await expect(ctx.sessionPersistence.relocateCwd(id, 'relative/work')).rejects.toThrow(
        '绝对路径',
      )

      // 模拟崩溃残留：源目录同时存在旧日志与 .relocating 标记且新目录已发布时，发现逻辑以无标记的新目录为准不报双副本错。
      const crashedId = SessionId('sess-relocate-crash')
      const h2 = await ctx.sessionPersistence.create({
        id: crashedId,
        version: SESSION_FORMAT_VERSION,
        createdAt: createdAt + 10,
        isSeeded: false,
        delegationDepth: 0,
        cwd: repoA,
        agentPreset: 'standard',
      })
      await h2.flush()
      await h2.close()
      const oldDir = sessionDir(sessionStoreDir, repoA, crashedId)
      await ctx.sessionPersistence.relocateCwd(crashedId, workDir)
      await mkdir(oldDir, { recursive: true })
      await writeFile(join(oldDir, '.relocating'), JSON.stringify({ targetCwd: workDir }) + '\n')
      await writeFile(
        join(oldDir, generationLogFilename(SESSION_FORMAT_VERSION, 'none')),
        JSON.stringify({
          type: 'session',
          version: SESSION_FORMAT_VERSION,
          id: crashedId,
          createdAt: createdAt + 10,
          isSeeded: false,
          delegationDepth: 0,
          cwd: repoA,
          agentPreset: 'standard',
        }) + '\n',
      )
      const afterCrashList = await ctx.sessionPersistence.list()
      const recoveredEntries = afterCrashList.filter(item => item.header.id === crashedId)
      expect(recoveredEntries).toHaveLength(1)
      expect(recoveredEntries[0]?.header.cwd).toBe(workDir)
      const recoveredHandle = await ctx.sessionPersistence.open(crashedId)
      try {
        expect(recoveredHandle.header.cwd).toBe(workDir)
      } finally {
        await recoveredHandle.close()
      }
      // 永久删除曾发生迁移中断的会话时，必须一并清掉源目录遗留的 .relocating 副本，防止旧副本复活。
      await ctx.sessionPersistence.delete(crashedId)
      expect((await ctx.sessionPersistence.list()).some(item => item.header.id === crashedId)).toBe(
        false,
      )
      await expect(ctx.sessionPersistence.open(crashedId)).rejects.toThrow(
        SessionPersistenceNotFoundError,
      )
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
