/**
 * `@mydsh/acp` 后台服务、受控 MCP Bridge 与桥接确认卡综合测试。
 * 使用系统临时目录中的确定性 Mock stdio ACP 脚本运行，不访问网络且不依赖真实账号。
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AcpEnginePool } from '../packages/acp/client/lib/engine-pool.js'
import { buildWinBatchLaunchArgs } from '../packages/acp/client/lib/process-runner.js'
import { AcpStorage, BUILTIN_ANTIGRAVITY_ID } from '../packages/acp/client/lib/profiles.js'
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

describe('@mydsh/acp 后台服务与 MCP 桥接闭环', () => {
  it('校验 windowToken、内置预设保护、常驻连接复用、模型推理强度切换、流式对话与退出清理', async () => {
    const { ctx, service, mockScript, spawnLogFile, disposedAgentIds } =
      await createAcpTestHarness(tempDirs)
    try {
      await expect(service.status('wrong-token')).rejects.toThrow('主进程验证')
      await expect(service.removeProfile(TOKEN, BUILTIN_ANTIGRAVITY_ID, 1)).rejects.toThrow(
        '不可删除',
      )

      const custom = await service.saveProfile(TOKEN, {
        id: null,
        revision: null,
        name: 'Mock ACP',
        command: process.execPath,
        args: [mockScript],
        sandbox: false,
        defaultDomains: ['database'],
        disabled: false,
      })
      const probe = await service.probeProfile(TOKEN, custom.id, new AbortController().signal)
      expect(probe.available).toBe(true)
      expect(probe.agentName).toBe('Mock ACP Server')
      expect(probe.supportsList).toBe(true)
      expect(probe.availableModels?.map(item => item.id)).toEqual(['model-a', 'model-b', 'model-c'])
      expect(probe.availableModels?.[0]?.efforts?.map(item => item.id)).toEqual([
        'low',
        'medium',
        'high',
        'xhigh',
      ])
      expect(probe.availableModels?.[1]?.efforts?.map(item => item.id)).toEqual(['low', 'high'])
      expect(probe.availableModels?.[2]?.efforts).toEqual([])
      expect(probe.availableThoughtLevels?.map(item => item.id)).toEqual([
        'low',
        'medium',
        'high',
        'xhigh',
      ])
      expect(probe.defaultThoughtLevelId).toBe('high')
      expect(probe.availableModes?.map(item => item.id)).toEqual(['default', 'auto', 'plan'])
      expect(probe.availableModels?.[0]?.quota).toEqual({
        remainingPercent: 82,
        resetAt: '2h',
        label: null,
      })

      const statusWithCatalog = await service.status(TOKEN)
      const persistedCatalog = statusWithCatalog.catalogs?.find(
        item => item.profileId === custom.id,
      )
      expect(persistedCatalog?.availableModels.length).toBe(3)
      expect(persistedCatalog?.availableModels[0]?.quota?.remainingPercent).toBe(82)
      expect(persistedCatalog?.availableModels[1]?.efforts?.map(item => item.id)).toEqual([
        'low',
        'high',
      ])
      expect(persistedCatalog?.availableModels[2]?.efforts).toEqual([])
      expect(persistedCatalog?.defaultThoughtLevelId).toBe('high')

      const history = await service.listSessions(
        TOKEN,
        { profileId: custom.id, projectId: 'ws-1', workspaceId: 'ws-1' },
        new AbortController().signal,
      )
      // 不得拉取外部引擎 `session/list` 中由其他客户端在同工作区产生的历史会话。
      expect(history).toEqual([])

      const created = await service.createSession(
        TOKEN,
        {
          profileId: custom.id,
          projectId: 'ws-1',
          workspaceId: 'ws-1',
          enabledDomains: ['database'],
        },
        new AbortController().signal,
      )
      expect(created.status).toBe('idle')
      expect(created.currentModelId).toBe('model-a')
      expect(created.currentThoughtLevelId).toBe('high')

      // 未发送任何用户消息前，不得把“新 ACP 会话”占位条目写入本地历史。
      const historyBeforePrompt = await service.listSessions(
        TOKEN,
        { profileId: custom.id, projectId: 'ws-1', workspaceId: 'ws-1' },
        new AbortController().signal,
      )
      expect(historyBeforePrompt.some(item => item.title === '新 ACP 会话')).toBe(false)

      const updatedThought = await service.setThoughtLevel(TOKEN, created.id, 'xhigh')
      expect(updatedThought.currentThoughtLevelId).toBe('xhigh')

      // 切换至不支持推理强度的模型后应自动清空强度，同时保留目录中各模型的已有档位。
      const fixedModel = await service.setModel(TOKEN, created.id, 'model-c')
      expect(fixedModel.currentModelId).toBe('model-c')
      expect(fixedModel.currentThoughtLevelId).toBeNull()
      expect(fixedModel.availableThoughtLevels).toEqual([])
      expect(fixedModel.availableModels[0]?.efforts?.length).toBe(4)

      const updatedModel = await service.setModel(TOKEN, created.id, 'model-b')
      expect(updatedModel.currentModelId).toBe('model-b')
      expect(updatedModel.availableThoughtLevels?.map(item => item.id)).toEqual(['low', 'high'])
      const lowThought = await service.setThoughtLevel(TOKEN, created.id, 'low')
      expect(lowThought.currentThoughtLevelId).toBe('low')

      const events = []
      const abort = new AbortController()
      let sawAssistantReply = false
      const streamTask = (async () => {
        for await (const event of service.events(TOKEN, created.id, abort.signal)) {
          events.push(event)
          if (event.type === 'permission-added') {
            service.respondPermission(TOKEN, {
              sessionId: created.id,
              requestId: event.permission.requestId,
              optionId: 'allow_once',
            })
          }
          if (
            event.type === 'item-upsert' &&
            event.item.kind === 'assistant' &&
            event.item.text.includes('已完成：allow_once')
          ) {
            sawAssistantReply = true
          }
          if (sawAssistantReply && event.type === 'session' && event.session.status === 'idle') {
            abort.abort()
          }
        }
      })()

      service.prompt(TOKEN, created.id, '请修改 README')
      await streamTask

      expect(events.some(e => e.type === 'item-upsert' && e.item.kind === 'thought')).toBe(true)
      expect(
        events.some(
          e => e.type === 'item-upsert' && e.item.kind === 'tool' && e.item.diffs.length === 1,
        ),
      ).toBe(true)
      const finalSummary = (await service.status(TOKEN)).sessions.find(
        item => item.id === created.id,
      )
      expect(finalSummary?.usage).toEqual({
        contextUsed: 4096,
        contextSize: 32768,
        inputTokens: 1200,
        outputTokens: 300,
        cachedReadTokens: null,
        totalTokens: 1500,
        costAmount: 0.05,
        costCurrency: 'USD',
      })

      await service.closeSession(TOKEN, created.id)
      expect(disposedAgentIds).toContain(`acp-bridge:${created.id}`)
      const statusWithLocalHistory = await service.status(TOKEN)
      expect(statusWithLocalHistory.history?.some(item => item.title === '请修改 README')).toBe(
        true,
      )

      // 探测、新建会话并关闭后列举，应仅返回 MyDSH 自建会话且全程复用同一个常驻子进程。
      const ownedHistory = await service.listSessions(
        TOKEN,
        { profileId: custom.id, projectId: 'ws-1', workspaceId: 'ws-1' },
        new AbortController().signal,
      )
      expect(ownedHistory.map(item => item.remoteSessionId)).toEqual([created.remoteSessionId])
      const spawnedPids = (await readFile(spawnLogFile, 'utf8'))
        .trim()
        .split(/\r?\n/u)
        .filter(Boolean)
      expect(spawnedPids).toHaveLength(1)

      // 删除 MyDSH 自有历史会话后，后续 listSessions 不再返回该会话。
      expect(
        await service.deleteSession(TOKEN, {
          profileId: custom.id,
          sessionId: null,
          remoteSessionId: created.remoteSessionId,
        }),
      ).toBe(true)
      const historyAfterDelete = await service.listSessions(
        TOKEN,
        { profileId: custom.id, projectId: 'ws-1', workspaceId: 'ws-1' },
        new AbortController().signal,
      )
      expect(historyAfterDelete).toEqual([])

      // 停用 ACP 开关时必须立即拒绝后续会话创建并持久反映在 status() 中，重新启用后恢复可用。
      expect((await service.status(TOKEN)).enabled).toBe(true)
      expect(await service.setEnabled(TOKEN, false)).toBe(false)
      expect((await service.status(TOKEN)).enabled).toBe(false)
      await expect(
        service.createSession(
          TOKEN,
          {
            profileId: custom.id,
            projectId: 'ws-1',
            workspaceId: 'ws-1',
            enabledDomains: ['database'],
          },
          new AbortController().signal,
        ),
      ).rejects.toThrow('已停用')
      expect(await service.setEnabled(TOKEN, true)).toBe(true)
      expect((await service.status(TOKEN)).enabled).toBe(true)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('经 MCP Bridge 强制执行域级隔离，并将数据库确认卡转发至 ACP 会话审批', async () => {
    const { ctx, service, mockScript } = await createAcpTestHarness(tempDirs)
    try {
      const custom = await service.saveProfile(TOKEN, {
        id: null,
        revision: null,
        name: 'Mock MCP ACP',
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
          projectId: 'ws-1',
          workspaceId: 'ws-1',
          enabledDomains: ['database'],
        },
        new AbortController().signal,
      )

      let finalText = ''
      const abort = new AbortController()
      const streamTask = (async () => {
        for await (const event of service.events(TOKEN, created.id, abort.signal)) {
          if (event.type === 'interaction-added') {
            expect(event.interaction.questions[0]?.header).toBe('数据库写入确认')
            service.respondInteraction(TOKEN, {
              sessionId: created.id,
              interactionId: event.interaction.interactionId,
              cancelled: false,
              answers: [
                {
                  id: event.interaction.questions[0].id,
                  selected: ['允许本次操作'],
                  customText: null,
                },
              ],
            })
          }
          if (
            event.type === 'item-upsert' &&
            event.item.kind === 'assistant' &&
            !event.item.streaming
          ) {
            finalText = event.item.text
            abort.abort()
          }
        }
      })()

      service.prompt(TOKEN, created.id, 'run-mcp-flow')
      await streamTask

      const replies = JSON.parse(finalText)
      const listNames = replies[1].result.tools.map(t => t.name)
      expect(listNames).toEqual(['database_mutate'])
      expect(replies[2].result.isError).toBe(true)
      expect(replies[2].result.content[0].text).toContain('未开放')
      expect(replies[3].result.isError).toBe(false)
      expect(replies[3].result.content[0].text).toContain('db-approved:允许本次操作')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('启动失败与停用引擎时自动释放桥接 Agent，并支持手改短标识与并发存储串行化', async () => {
    const { ctx, service, mockScript, projectDir, dataDir, configDir, disposedAgentIds } =
      await createAcpTestHarness(tempDirs)
    try {
      const broken = await service.saveProfile(TOKEN, {
        id: null,
        revision: null,
        name: 'Broken ACP',
        command: join(projectDir, 'missing-acp-binary'),
        args: [],
        sandbox: false,
        defaultDomains: ['database'],
        disabled: false,
      })
      const beforeDisposed = disposedAgentIds.length
      await expect(
        service.createSession(
          TOKEN,
          {
            profileId: broken.id,
            projectId: 'ws-1',
            workspaceId: 'ws-1',
            enabledDomains: ['database'],
          },
          new AbortController().signal,
        ),
      ).rejects.toThrow('未找到可执行文件')
      expect(disposedAgentIds.length).toBe(beforeDisposed + 1)
      expect((await service.status(TOKEN)).sessions).toHaveLength(0)

      const valid = await service.saveProfile(TOKEN, {
        id: null,
        revision: null,
        name: 'Toggle ACP',
        command: process.execPath,
        args: [mockScript],
        sandbox: false,
        defaultDomains: ['database'],
        disabled: false,
      })
      const live = await service.createSession(
        TOKEN,
        {
          profileId: valid.id,
          projectId: 'ws-1',
          workspaceId: 'ws-1',
          enabledDomains: ['database'],
        },
        new AbortController().signal,
      )
      await service.saveProfile(TOKEN, {
        id: valid.id,
        revision: valid.revision,
        name: valid.name,
        command: valid.command,
        args: [...valid.args],
        sandbox: false,
        defaultDomains: ['database'],
        disabled: true,
      })
      expect((await service.status(TOKEN)).sessions).toHaveLength(0)
      expect(disposedAgentIds).toContain(`acp-bridge:${live.id}`)

      const acpDir = join(dataDir, 'acp')
      await mkdir(configDir, { recursive: true })
      await writeFile(
        join(configDir, 'acp-profiles.json'),
        JSON.stringify({
          version: 1,
          enabled: true,
          profiles: [
            { id: 'claude-code', name: 'Claude Code', command: process.execPath, args: [] },
            { id: 'claude-code', name: '重复项', command: process.execPath, args: [] },
            { id: '../bad', name: '非法标识', command: process.execPath, args: [] },
          ],
        }),
        'utf8',
      )
      const loadedProfiles = (await service.status(TOKEN)).profiles
      expect(loadedProfiles.filter(item => item.id === 'claude-code')).toHaveLength(1)
      expect(loadedProfiles.some(item => item.id === '../bad')).toBe(false)

      const storage = new AcpStorage(acpDir)
      await Promise.all([
        storage.recordHistory({
          remoteSessionId: 'h-1',
          profileId: 'claude-code',
          projectId: 'ws-1',
          workspaceId: 'ws-1',
          cwd: projectDir,
          title: '会话一',
          source: 'local',
          updatedAt: 100,
        }),
        storage.recordHistory({
          remoteSessionId: 'h-2',
          profileId: 'claude-code',
          projectId: 'ws-1',
          workspaceId: 'ws-1',
          cwd: projectDir,
          title: '会话二',
          source: 'local',
          updatedAt: 200,
        }),
      ])
      await storage.removeHistory('claude-code', 'h-1')
      const remaining = await storage.loadHistory()
      expect(remaining.map(item => item.remoteSessionId)).toEqual(['h-2'])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('Windows 批处理启动参数拦截元字符，且引擎连接池并发取消互不干扰', async () => {
    expect(
      buildWinBatchLaunchArgs('C:\\Program Files\\Tool\\acp.cmd', ['acp', '--port=1']),
    ).toEqual(['/d', '/s', '/c', '""C:\\Program Files\\Tool\\acp.cmd" "acp" "--port=1""'])
    expect(() => buildWinBatchLaunchArgs('C:\\tool.cmd', ['acp&calc'])).toThrow('元字符')
    expect(() => buildWinBatchLaunchArgs('C:\\tool.cmd', ['%TEMP%'])).toThrow('元字符')

    const { ctx, mockScript, projectDir } = await createAcpTestHarness(tempDirs)
    const pool = new AcpEnginePool()
    try {
      const profile = {
        id: 'pool-test',
        revision: 1,
        name: 'Pool Test',
        builtin: null,
        command: process.execPath,
        args: [mockScript],
        sandbox: false,
        defaultDomains: [],
        disabled: false,
      }
      const abortA = new AbortController()
      const abortB = new AbortController()
      const reqA = pool.acquire(profile, projectDir, abortA.signal)
      const reqB = pool.acquire(profile, projectDir, abortB.signal)
      abortA.abort(new Error('调用方 A 取消'))
      await expect(reqA).rejects.toThrow('调用方 A 取消')
      const connB = await reqB
      expect(connB.isAlive()).toBe(true)
    } finally {
      await pool.disposeAll()
      await ctx.fiber.dispose()
    }
  })

  it('会话级 Turbo 自动放行引擎权限并切换宽松模式，关闭后恢复询问，且不绕过 MyDSH 外围高危确认', async () => {
    const { ctx, service, mockScript } = await createAcpTestHarness(tempDirs)
    try {
      const custom = await service.saveProfile(TOKEN, {
        id: null,
        revision: null,
        name: 'Turbo ACP',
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
          projectId: 'ws-1',
          workspaceId: 'ws-1',
          enabledDomains: ['database'],
        },
        new AbortController().signal,
      )
      expect(created.turbo).toBe(false)
      expect(created.currentModeId).toBe('default')

      // 开启 Turbo 后应自动将引擎模式切至最宽松执行模式（auto）并自动答复权限请求，不发 permission-added。
      const turboOn = await service.setTurbo(TOKEN, created.id, true)
      expect(turboOn.turbo).toBe(true)
      expect(turboOn.currentModeId).toBe('auto')

      let sawPermissionCardInTurbo = false
      const abortTurbo = new AbortController()
      const turboTurn = (async () => {
        for await (const event of service.events(TOKEN, created.id, abortTurbo.signal)) {
          if (event.type === 'permission-added') sawPermissionCardInTurbo = true
          if (
            event.type === 'item-upsert' &&
            event.item.kind === 'assistant' &&
            event.item.text.includes('已完成：allow_once')
          ) {
            abortTurbo.abort()
          }
        }
      })()
      service.prompt(TOKEN, created.id, 'turbo 自动执行')
      await turboTurn
      expect(sawPermissionCardInTurbo).toBe(false)

      // 即使处于 Turbo 模式，MyDSH 桥接的数据库写入确认卡仍必须正常弹出等待人工确认。
      let sawDbInteraction = false
      const abortMcp = new AbortController()
      const mcpTurn = (async () => {
        for await (const event of service.events(TOKEN, created.id, abortMcp.signal)) {
          if (event.type === 'interaction-added') {
            sawDbInteraction = true
            service.respondInteraction(TOKEN, {
              sessionId: created.id,
              interactionId: event.interaction.interactionId,
              cancelled: false,
              answers: [
                {
                  id: event.interaction.questions[0].id,
                  selected: ['允许本次操作'],
                  customText: null,
                },
              ],
            })
          }
          if (
            event.type === 'item-upsert' &&
            event.item.kind === 'assistant' &&
            !event.item.streaming &&
            event.item.text.includes('db-approved')
          ) {
            abortMcp.abort()
          }
        }
      })()
      service.prompt(TOKEN, created.id, 'run-mcp-flow')
      await mcpTurn
      expect(sawDbInteraction).toBe(true)

      // 关闭 Turbo 后再次发起需要权限的轮次，应重新弹出审批卡；此时中途开启 Turbo 可立即放行在途审批。
      const turboOff = await service.setTurbo(TOKEN, created.id, false)
      expect(turboOff.turbo).toBe(false)
      let sawManualPermissionAgain = false
      const abortManual = new AbortController()
      const manualTurn = (async () => {
        for await (const event of service.events(TOKEN, created.id, abortManual.signal)) {
          if (event.type === 'permission-added') {
            sawManualPermissionAgain = true
            await service.setTurbo(TOKEN, created.id, true)
          }
          if (
            event.type === 'item-upsert' &&
            event.item.kind === 'assistant' &&
            !event.item.streaming &&
            event.item.text.includes('已完成：allow_once')
          ) {
            abortManual.abort()
          }
        }
      })()
      service.prompt(TOKEN, created.id, '恢复人工审批再开 turbo')
      await manualTurn
      expect(sawManualPermissionAgain).toBe(true)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('支持在 session/prompt 中发送图片块与纯图片消息，并严格校验图片附件边界', async () => {
    const { ctx, service, mockScript } = await createAcpTestHarness(tempDirs)
    const samplePngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
    const sampleImage = {
      name: 'clipboard.png',
      mediaType: 'image/png',
      base64: samplePngBytes.toString('base64'),
      bytes: samplePngBytes.byteLength,
    }
    try {
      const custom = await service.saveProfile(TOKEN, {
        id: null,
        revision: null,
        name: 'Vision ACP',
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
          projectId: 'ws-1',
          workspaceId: 'ws-1',
          enabledDomains: ['database'],
        },
        new AbortController().signal,
      )

      expect(() => service.prompt(TOKEN, created.id, '   ', [])).toThrow('不能同时为空')
      expect(() =>
        service.prompt(TOKEN, created.id, 'bad', [{ ...sampleImage, bytes: 999 }]),
      ).toThrow('字节数无效')

      const collected = []
      const abort = new AbortController()
      const imageOnlyTurn = (async () => {
        for await (const event of service.events(TOKEN, created.id, abort.signal)) {
          collected.push(event)
          if (
            event.type === 'item-upsert' &&
            event.item.kind === 'assistant' &&
            !event.item.streaming
          ) {
            abort.abort()
          }
        }
      })()

      service.prompt(TOKEN, created.id, '', [sampleImage])
      await imageOnlyTurn

      const userEvent = collected.find(
        event => event.type === 'item-upsert' && event.item.kind === 'user',
      )
      expect(userEvent?.item.images).toEqual([sampleImage])
      const replyEvent = collected.find(
        event => event.type === 'item-upsert' && event.item.kind === 'assistant',
      )
      expect(JSON.parse(replyEvent?.item.text ?? '{}')).toEqual({
        text: '',
        imageCount: 1,
        mimes: ['image/png'],
        sizes: [samplePngBytes.byteLength],
      })
      const summaryAfterImage = (await service.status(TOKEN)).sessions.find(
        item => item.id === created.id,
      )
      expect(summaryAfterImage?.title).toBe('图片：clipboard.png')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
