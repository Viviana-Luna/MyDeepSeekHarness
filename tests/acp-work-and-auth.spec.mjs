/**
 * `@mydsh/acp` Work 受控目录（`project:work`）与服务端 `-32000 Authentication required` 认证识别测试。
 * 使用系统临时目录中的确定性 Mock stdio ACP 脚本运行，不访问网络且不依赖真实账号。
 */
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AcpStorage } from '../packages/acp/client/lib/profiles.js'
import {
  createAcpTestHarness,
  TEST_ACP_WINDOW_TOKEN as TOKEN,
} from './helpers/acp-client-fixture.mjs'

const tempDirs = []

afterEach(async () => {
  const dirs = tempDirs.splice(0)
  await Promise.all(
    dirs.map(dir => rm(dir, { recursive: true, force: true }).catch(() => undefined)),
  )
})

describe('@mydsh/acp Work 空间与未认证检测', () => {
  it('在 Work 空间（project:work）未登记持久工作区时仍可基于受控 work 目录创建与查询 ACP 会话', async () => {
    const { ctx, service, mockScript, dataDir } = await createAcpTestHarness(tempDirs)
    try {
      const custom = await service.saveProfile(TOKEN, {
        id: null,
        revision: null,
        name: 'Work ACP',
        command: process.execPath,
        args: [mockScript],
        sandbox: false,
        defaultDomains: ['database'],
        disabled: false,
      })
      const created = await service.createSession(
        TOKEN,
        {
          profileId: custom.id,
          projectId: 'project:work',
          workspaceId: null,
          enabledDomains: ['database'],
        },
        new AbortController().signal,
      )
      expect(created.projectId).toBe('project:work')
      expect(created.cwd.endsWith('work')).toBe(true)
      expect(
        created.cwd.startsWith(join(dataDir, '..')) || created.cwd.includes('mydsh-acp-test-'),
      ).toBe(true)

      const abort = new AbortController()
      const turn = (async () => {
        for await (const event of service.events(TOKEN, created.id, abort.signal)) {
          if (
            event.type === 'session' &&
            event.session.title !== '新 ACP 会话' &&
            event.session.status === 'idle'
          ) {
            abort.abort()
          }
        }
      })()
      service.prompt(TOKEN, created.id, '整理今天待办', [])
      await turn
      await service.closeSession(TOKEN, created.id)

      const history = await service.listSessions(
        TOKEN,
        { profileId: custom.id, projectId: 'project:work', workspaceId: null },
        new AbortController().signal,
      )
      expect(history).toHaveLength(1)
      expect(history[0]?.projectId).toBe('project:work')
      expect(history[0]?.title).toBe('整理今天待办')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('外部 ACP 返回 -32000 Authentication required 时如实标记探测不可用并清理陈旧缓存', async () => {
    const { ctx, service, dataDir } = await createAcpTestHarness(tempDirs)
    const unauthFlag = join(dataDir, '..', 'require-auth.flag')
    const authScriptPath = join(dataDir, '..', 'mock-auth-acp.mjs')
    const authScript = `
import { existsSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
const FLAG = ${JSON.stringify(unauthFlag)}
const decoder = new StringDecoder('utf8')
let buffer = ''
function send(frame) { process.stdout.write(JSON.stringify(frame) + '\\n') }
process.stdin.on('data', chunk => {
  buffer += decoder.write(chunk)
  for (let idx = buffer.indexOf('\\n'); idx >= 0; idx = buffer.indexOf('\\n')) {
    const line = buffer.slice(0, idx).trim()
    buffer = buffer.slice(idx + 1)
    if (!line) continue
    const msg = JSON.parse(line)
    if (msg.method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true },
          agentInfo: { name: 'Auth Mock Server', version: '1.0.0' },
          authMethods: [{ id: 'oauth', name: 'OAuth 登录', description: 'Run cli login' }],
        },
      })
    } else if (msg.method === 'session/new') {
      if (existsSync(FLAG)) {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32000, message: 'Authentication required' },
        })
      } else {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: 'ok-1', configOptions: [] },
        })
      }
    } else if (msg.id !== undefined) {
      send({ jsonrpc: '2.0', id: msg.id, result: {} })
    }
  }
})
`
    await writeFile(authScriptPath, authScript, 'utf8')
    try {
      const profile = await service.saveProfile(TOKEN, {
        id: null,
        revision: null,
        name: 'Auth Mock',
        command: process.execPath,
        args: [authScriptPath],
        sandbox: false,
        defaultDomains: [],
        disabled: false,
      })

      // 先完成一次成功探测缓存绿灯，随后切到未认证态，验证 createSession 报错并剔除陈旧绿灯缓存。
      const initialProbe = await service.probeProfile(
        TOKEN,
        profile.id,
        new AbortController().signal,
      )
      expect(initialProbe.available).toBe(true)
      await writeFile(unauthFlag, '1', 'utf8')

      await expect(
        service.createSession(
          TOKEN,
          { profileId: profile.id, projectId: 'ws-1', workspaceId: 'ws-1', enabledDomains: [] },
          new AbortController().signal,
        ),
      ).rejects.toThrow('尚未完成认证')
      const statusAfterFail = await service.status(TOKEN)
      expect(statusAfterFail.probes.some(item => item.profileId === profile.id)).toBe(false)

      // 再次显式探测，应直接返回 available: false 与中文认证指引，而不再亮绿灯。
      const failedProbe = await service.probeProfile(
        TOKEN,
        profile.id,
        new AbortController().signal,
      )
      expect(failedProbe.available).toBe(false)
      expect(failedProbe.error).toContain('OAuth 登录')
      expect(failedProbe.authMethods).toHaveLength(1)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('受管项目更改目录或配置多路径时，历史 ACP 会话可正常列举、打开并自动修复过期 workspaceId，同时阻断跨项目越权恢复', async () => {
    let movedNewDir = ''
    let oldRemovedDir = ''
    let siblingDir = ''
    let otherProjectDir = ''
    const { ctx, service, mockScript, dataDir, projectDir } = await createAcpTestHarness(tempDirs, {
      extraWorkspaces: ({ root }) => {
        movedNewDir = join(root, 'moved-new-repo')
        oldRemovedDir = join(root, 'moved-old-repo')
        siblingDir = join(root, 'multi-sibling')
        otherProjectDir = join(root, 'other-project')
        return [
          { id: 'ws-moved-new', path: movedNewDir, title: '迁址后的新目录' },
          { id: 'ws-multi-b', path: siblingDir, title: '多路径 B' },
          { id: 'ws-other', path: otherProjectDir, title: '无关项目' },
        ]
      },
      managedProjects: ({ projectDir: primaryDir }) => [
        { id: 'managed-moved', paths: [movedNewDir] },
        { id: 'managed-multi', paths: [primaryDir, siblingDir] },
        { id: 'managed-other', paths: [otherProjectDir] },
      ],
    })
    await Promise.all([
      mkdir(movedNewDir, { recursive: true }),
      mkdir(siblingDir, { recursive: true }),
      mkdir(otherProjectDir, { recursive: true }),
    ])

    try {
      const profile = await service.saveProfile(TOKEN, {
        id: null,
        revision: null,
        name: 'Managed Project ACP',
        command: process.execPath,
        args: [mockScript],
        sandbox: false,
        defaultDomains: [],
        disabled: false,
      })
      const storage = new AcpStorage(join(dataDir, 'acp'))
      const movedUpdatedAt = 1_760_000_000_000
      await storage.recordHistory({
        remoteSessionId: 'remote-moved-1',
        profileId: profile.id,
        projectId: 'managed-moved',
        workspaceId: 'ws-moved-deleted',
        cwd: oldRemovedDir,
        title: '目录迁移前的旧 ACP 会话',
        source: 'local',
        updatedAt: movedUpdatedAt,
      })
      await storage.recordHistory({
        remoteSessionId: 'remote-multi-a',
        profileId: profile.id,
        projectId: 'managed-multi',
        workspaceId: 'ws-1',
        cwd: projectDir,
        title: '多路径主目录会话',
        source: 'local',
        updatedAt: 1_760_000_001_000,
      })
      await storage.recordHistory({
        remoteSessionId: 'remote-multi-b',
        profileId: profile.id,
        projectId: 'managed-multi',
        workspaceId: 'ws-multi-b',
        cwd: siblingDir,
        title: '多路径兄弟目录会话',
        source: 'local',
        updatedAt: 1_760_000_002_000,
      })
      await storage.recordHistory({
        remoteSessionId: 'remote-other-1',
        profileId: profile.id,
        projectId: 'managed-other',
        workspaceId: 'ws-other',
        cwd: otherProjectDir,
        title: '其他项目的会话',
        source: 'local',
        updatedAt: 1_760_000_003_000,
      })

      // 1. 项目目录更新后，即使仍携带已被删除的旧 workspaceId，也能列举并归一化到新目录与新 workspaceId。
      const movedList = await service.listSessions(
        TOKEN,
        { profileId: profile.id, projectId: 'managed-moved', workspaceId: 'ws-moved-deleted' },
        new AbortController().signal,
      )
      expect(movedList).toHaveLength(1)
      expect(movedList[0]?.remoteSessionId).toBe('remote-moved-1')
      expect(movedList[0]?.workspaceId).toBe('ws-moved-new')
      expect(movedList[0]?.cwd).toBe(movedNewDir)

      // 2. 使用已删除的旧 workspaceId 恢复旧历史会话时，自动回退到受管项目当前有效工作区并保留原时间戳。
      const reopened = await service.openSession(
        TOKEN,
        {
          profileId: profile.id,
          remoteSessionId: 'remote-moved-1',
          projectId: 'managed-moved',
          workspaceId: 'ws-moved-deleted',
          title: '目录迁移前的旧 ACP 会话',
          enabledDomains: [],
          updatedAt: movedUpdatedAt,
        },
        new AbortController().signal,
      )
      expect(reopened.projectId).toBe('managed-moved')
      expect(reopened.workspaceId).toBe('ws-moved-new')
      expect(reopened.cwd).toBe(movedNewDir)
      expect(reopened.updatedAt).toBe(movedUpdatedAt)
      await service.closeSession(TOKEN, reopened.id)

      // 关闭刷盘后本地历史记录应自动修复为新 workspaceId 与新 cwd。
      const healed = (await storage.loadHistory()).find(
        item => item.remoteSessionId === 'remote-moved-1',
      )
      expect(healed?.workspaceId).toBe('ws-moved-new')
      expect(healed?.cwd).toBe(movedNewDir)

      // 3. 多路径受管项目列举历史应返回全部子路径会话，并保留各自原 workspaceId 与 cwd。
      const multiList = await service.listSessions(
        TOKEN,
        { profileId: profile.id, projectId: 'managed-multi', workspaceId: 'ws-multi-b' },
        new AbortController().signal,
      )
      expect(multiList.map(item => [item.remoteSessionId, item.workspaceId, item.cwd])).toEqual([
        ['remote-multi-b', 'ws-multi-b', siblingDir],
        ['remote-multi-a', 'ws-1', projectDir],
      ])

      // 即使请求头带的是兄弟路径 ws-multi-b，恢复原属于主路径的会话仍优先保持原主路径与 ws-1。
      const openedMultiA = await service.openSession(
        TOKEN,
        {
          profileId: profile.id,
          remoteSessionId: 'remote-multi-a',
          projectId: 'managed-multi',
          workspaceId: 'ws-multi-b',
          title: '多路径主目录会话',
          enabledDomains: [],
        },
        new AbortController().signal,
      )
      expect(openedMultiA.workspaceId).toBe('ws-1')
      expect(openedMultiA.cwd).toBe(projectDir)
      await service.closeSession(TOKEN, openedMultiA.id)

      // 4. 安全边界不变：不能在 managed-moved 下越权恢复 managed-other 的会话，也不能用未登记项目启动会话。
      await expect(
        service.openSession(
          TOKEN,
          {
            profileId: profile.id,
            remoteSessionId: 'remote-other-1',
            projectId: 'managed-moved',
            workspaceId: 'ws-moved-new',
            title: '其他项目的会话',
            enabledDomains: [],
          },
          new AbortController().signal,
        ),
      ).rejects.toThrow('不属于当前项目工作区')

      await expect(
        service.openSession(
          TOKEN,
          {
            profileId: profile.id,
            remoteSessionId: 'remote-moved-1',
            projectId: 'unknown-project',
            workspaceId: 'unknown-ws',
            title: '非法项目请求',
            enabledDomains: [],
          },
          new AbortController().signal,
        ),
      ).rejects.toThrow('请先在左上角选择一个已打开的项目工作区')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('0 路径受管工作区与 Work 严格隔离、支持路径变动热重绑与删除项目联动迁移/清理 ACP 会话', async () => {
    let extraDir = ''
    const liveManagedProjects = [
      { id: 'managed-empty', paths: [] },
      { id: 'managed-delete-me', paths: [] },
    ]
    const { ctx, service, mockScript, dataDir, projectDir } = await createAcpTestHarness(tempDirs, {
      extraWorkspaces: ({ root }) => {
        extraDir = join(root, 'repo-mounted-later')
        liveManagedProjects[1].paths = [extraDir]
        return [{ id: 'ws-extra', path: extraDir, title: '动态挂载仓库' }]
      },
      managedProjects: () => liveManagedProjects,
    })
    await mkdir(extraDir, { recursive: true })
    const storage = new AcpStorage(join(dataDir, 'acp'))
    try {
      const profile = await service.saveProfile(TOKEN, {
        id: null,
        revision: null,
        name: 'ZeroPath Mock',
        command: process.execPath,
        args: [mockScript],
        sandbox: false,
        defaultDomains: [],
        disabled: false,
      })

      // 1. 在 0 路径工作区和 Work 中各创建一个 ACP 会话（底层目录都在 ~/.mydsh/work），两者必须严格隔离。
      const emptySession = await service.createSession(
        TOKEN,
        {
          profileId: profile.id,
          projectId: 'managed-empty',
          workspaceId: null,
          enabledDomains: [],
        },
        new AbortController().signal,
      )
      expect(emptySession.projectId).toBe('managed-empty')
      await storage.recordHistory({
        remoteSessionId: emptySession.remoteSessionId,
        profileId: profile.id,
        projectId: 'managed-empty',
        workspaceId: null,
        cwd: emptySession.cwd,
        title: '空工作区 ACP 会话',
        source: 'local',
        updatedAt: 1_770_000_001_000,
      })
      await storage.recordHistory({
        remoteSessionId: 'remote-work-only',
        profileId: profile.id,
        projectId: 'project:work',
        workspaceId: null,
        cwd: emptySession.cwd,
        title: 'Work 自己的 ACP 会话',
        source: 'local',
        updatedAt: 1_770_000_002_000,
      })
      await storage.recordHistory({
        remoteSessionId: 'remote-del-1',
        profileId: profile.id,
        projectId: 'managed-delete-me',
        workspaceId: 'ws-extra',
        cwd: extraDir,
        title: '待迁入 Work 的 ACP 会话',
        source: 'local',
        updatedAt: 1_770_000_003_000,
      })

      const emptyList = await service.listSessions(
        TOKEN,
        { profileId: profile.id, projectId: 'managed-empty', workspaceId: null },
        new AbortController().signal,
      )
      expect(emptyList.map(item => item.remoteSessionId)).toEqual([emptySession.remoteSessionId])

      const workList = await service.listSessions(
        TOKEN,
        { profileId: profile.id, projectId: 'project:work', workspaceId: null },
        new AbortController().signal,
      )
      expect(workList.map(item => item.remoteSessionId)).toEqual(['remote-work-only'])

      // 2. 给 0 路径工作区动态挂载 [projectDir, extraDir] 后，notifyProjectPathsChanged（支持对象快照与字符串 ID）立即刷新活动会话目标 cwd。
      liveManagedProjects[0].paths = [projectDir, extraDir]
      await service.notifyProjectPathsChanged({
        id: 'managed-empty',
        paths: [projectDir, extraDir],
      })
      const activeAfterMount = (await service.status(TOKEN)).sessions.find(
        item => item.id === emptySession.id,
      )
      expect(activeAfterMount?.cwd).toBe(projectDir)
      expect(activeAfterMount?.workspaceId).toBe('ws-1')
      await service.closeSession(TOKEN, emptySession.id)

      // 3. 删除项目选择 move-to-work 时，该项目的 ACP 历史同步迁入 project:work 并保留 sourceCwd；选择 delete-sessions 时彻底清除。
      await service.handleProjectDeleted('managed-delete-me', 'move-to-work', [extraDir])
      const workListAfterMove = await service.listSessions(
        TOKEN,
        { profileId: profile.id, projectId: 'project:work', workspaceId: null },
        new AbortController().signal,
      )
      expect(workListAfterMove.map(item => item.remoteSessionId)).toEqual([
        'remote-del-1',
        'remote-work-only',
      ])
      const migratedRaw = (await storage.loadHistory()).find(
        item => item.remoteSessionId === 'remote-del-1',
      )
      expect(migratedRaw?.sourceCwd).toBe(extraDir)

      await service.handleProjectDeleted('managed-empty', 'delete-sessions', [projectDir, extraDir])
      const remainingHistory = await storage.loadHistory()
      expect(remainingHistory.some(item => item.projectId === 'managed-empty')).toBe(false)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
