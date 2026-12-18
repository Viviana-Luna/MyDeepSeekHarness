/**
 * ACP 斜杠命令协议归一化、目录缓存、参数白名单与内置 Antigravity CLI 自动安装器单元测试：
 * 覆盖 `available_commands_update` 解析、目录持久化合并、`installBuiltinCli` 白名单校验、
 * 官方脚本下载/执行/幂等跳过/HTTPS 降级拦截/取消清理与单飞去重。
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ANTIGRAVITY_POSIX_INSTALL_URL,
  ANTIGRAVITY_WINDOWS_INSTALL_URL,
  AcpBuiltinInstallCoordinator,
  canAutoInstallBuiltinProfile,
  installAntigravityCli,
  runBuiltinProfileInstall,
} from '../packages/acp/client/src/installer.ts'
import {
  AcpStorage,
  BUILTIN_ANTIGRAVITY_ID,
  createBuiltinAntigravityProfile,
} from '../packages/acp/client/src/profiles.ts'
import {
  normalizeSessionUpdate,
  parseAvailableCommands,
} from '../packages/acp/client/src/update-normalizer.ts'
import { checkAcpArguments } from '../src/main/runtime/acp-arguments.ts'

const tempDirs: string[] = []
const resolveNoExecutable = async (): Promise<string | null> => null

afterEach(async () => {
  const dirs = tempDirs.splice(0)
  await Promise.all(
    dirs.map(dir => rm(dir, { recursive: true, force: true }).catch(() => undefined)),
  )
})

describe('ACP 斜杠命令协议解析与目录持久化', () => {
  it('解析 available_commands_update（兼容 camelCase 与 snake_case），过滤非法名并支持空列表清空', () => {
    const parsed = normalizeSessionUpdate({
      sessionId: 'remote-1',
      update: {
        sessionUpdate: 'available_commands_update',
        availableCommands: [
          { name: '/plan', description: '制定计划', input: { hint: '任务说明' } },
          { name: 'PLAN', description: '重复大小写忽略' },
          { name: 'bad name', description: '含空白应过滤' },
          { name: 'compact', description: '压缩上下文' },
        ],
      },
    })
    expect(parsed).toEqual({
      kind: 'commands-updated',
      commands: [
        { name: 'plan', description: '制定计划', inputHint: '任务说明' },
        { name: 'compact', description: '压缩上下文' },
      ],
    })

    const cleared = normalizeSessionUpdate({
      session_update: 'available_commands_update',
      available_commands: [],
    })
    expect(cleared).toEqual({ kind: 'commands-updated', commands: [] })
    expect(parseAvailableCommands(null)).toEqual([])
  })

  it('AcpStorage 持久化并合并 availableCommands：缺省时保留旧缓存，下发新列表时立即替换', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mydsh-acp-cmd-cat-'))
    tempDirs.push(root)
    const storage = new AcpStorage(root)

    await storage.saveCatalog({
      profileId: BUILTIN_ANTIGRAVITY_ID,
      availableModels: [{ id: 'neon', name: 'Gemini Neon', description: null }],
      defaultModelId: 'neon',
      availableModes: [],
      defaultModeId: null,
      availableCommands: [{ name: 'plan', description: '规划任务', inputHint: '任务' }],
      updatedAt: 1000,
    })

    // 后续仅刷新模型而不带 availableCommands 时保留旧命令列表。
    await storage.saveCatalog({
      profileId: BUILTIN_ANTIGRAVITY_ID,
      availableModels: [{ id: 'carbon', name: 'Gemini Carbon', description: null }],
      defaultModelId: 'carbon',
      availableModes: [],
      defaultModeId: null,
      updatedAt: 2000,
    })
    let loaded = await storage.loadCatalogs()
    expect(loaded[0]?.availableCommands).toEqual([
      { name: 'plan', description: '规划任务', inputHint: '任务' },
    ])

    // 收到新的权威命令列表后立即替换。
    await storage.saveCatalog({
      profileId: BUILTIN_ANTIGRAVITY_ID,
      availableModels: [{ id: 'carbon', name: 'Gemini Carbon', description: null }],
      defaultModelId: 'carbon',
      availableModes: [],
      defaultModeId: null,
      availableCommands: [{ name: 'deploy', description: '执行部署' }],
      updatedAt: 3000,
    })
    loaded = await storage.loadCatalogs()
    expect(loaded[0]?.availableCommands).toEqual([{ name: 'deploy', description: '执行部署' }])
  })
})

describe('Antigravity CLI 自动安装器与主进程白名单', () => {
  it('主进程白名单仅放行合法的 installBuiltinCli 参数', () => {
    expect(() =>
      checkAcpArguments('installBuiltinCli', { profileId: BUILTIN_ANTIGRAVITY_ID }),
    ).not.toThrow()
    expect(() => checkAcpArguments('installBuiltinCli', { profileId: '../bad' })).toThrow(
      /配置标识无效/u,
    )
    expect(() =>
      checkAcpArguments('installBuiltinCli', {
        profileId: BUILTIN_ANTIGRAVITY_ID,
        url: 'https://evil.test',
      }),
    ).toThrow(/不在允许范围内/u)
  })

  it('仅默认内置 Antigravity 配置允许自动安装；本机已安装时幂等跳过下载', async () => {
    const builtin = createBuiltinAntigravityProfile()
    expect(canAutoInstallBuiltinProfile(builtin)).toBe(true)
    expect(canAutoInstallBuiltinProfile({ ...builtin, command: '/custom/bin/agy' })).toBe(false)
    expect(canAutoInstallBuiltinProfile({ ...builtin, builtin: null })).toBe(false)

    const fetchImpl = vi.fn()
    const runScript = vi.fn()
    const outcome = await installAntigravityCli(undefined, {
      platform: 'darwin',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      runScript,
      resolveExecutable: async () => '/Users/luna/.local/bin/agy',
      clearProbeCache: vi.fn(),
    })
    expect(outcome).toEqual({ installed: false, executablePath: '/Users/luna/.local/bin/agy' })
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(runScript).not.toHaveBeenCalled()
  })

  it('缺失 agy 时按平台下载官方脚本安装、刷新缓存并返回定位路径（macOS 与 Windows）', async () => {
    const cases = [
      ['darwin', ANTIGRAVITY_POSIX_INSTALL_URL, '/Users/luna/.local/bin/agy'],
      ['win32', ANTIGRAVITY_WINDOWS_INSTALL_URL, 'C:\\Users\\luna\\.local\\bin\\agy.exe'],
    ] as const
    await Promise.all(
      cases.map(async ([platform, expectedUrl, installedPath]) => {
        let installed = false
        const clearProbeCache = vi.fn()
        const fetchImpl = vi.fn(async (url: string | URL | Request) => {
          expect(String(url)).toBe(expectedUrl)
          return new Response('#!/usr/bin/env bash\necho ok\n', { status: 200 })
        })
        const runScript = vi.fn(async () => {
          installed = true
          return 'installed'
        })
        const outcome = await installAntigravityCli(undefined, {
          platform,
          fetchImpl: fetchImpl as unknown as typeof fetch,
          runScript,
          resolveExecutable: async () => (installed ? installedPath : null),
          clearProbeCache,
        })
        expect(outcome).toEqual({ installed: true, executablePath: installedPath })
        expect(clearProbeCache).toHaveBeenCalledTimes(1)
      }),
    )
  })

  it('拦截非 HTTPS 重定向、HTTP 失败、脚本非零退出及安装后未定位到可执行文件', async () => {
    await expect(
      installAntigravityCli(undefined, {
        platform: 'darwin',
        resolveExecutable: resolveNoExecutable,
        fetchImpl: (async () =>
          ({
            ok: true,
            status: 200,
            url: 'http://insecure.example/install.sh',
            text: async () => 'echo bad',
          }) as Response) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/非 HTTPS/u)

    await expect(
      installAntigravityCli(undefined, {
        platform: 'darwin',
        resolveExecutable: resolveNoExecutable,
        fetchImpl: (async () => new Response('fail', { status: 503 })) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/HTTP 503/u)

    await expect(
      installAntigravityCli(undefined, {
        platform: 'darwin',
        resolveExecutable: resolveNoExecutable,
        fetchImpl: (async () =>
          new Response('echo ok', { status: 200 })) as unknown as typeof fetch,
        runScript: async () => {
          throw new Error('自动安装 Antigravity CLI 失败（退出码 1）')
        },
      }),
    ).rejects.toThrow(/退出码 1/u)

    await expect(
      installAntigravityCli(undefined, {
        platform: 'darwin',
        resolveExecutable: resolveNoExecutable,
        clearProbeCache: vi.fn(),
        fetchImpl: (async () =>
          new Response('echo ok', { status: 200 })) as unknown as typeof fetch,
        runScript: async () => 'done',
      }),
    ).rejects.toThrow(/未在常见路径定位到 agy/u)
  })

  it('单飞协调器复用并发安装任务并在停用取消时立即中止', async () => {
    const profile = createBuiltinAntigravityProfile()
    const coordinator = new AcpBuiltinInstallCoordinator()
    let started = 0
    const lifetime = new AbortController()
    const caller = new AbortController()

    // 传入拒绝非内置预设的边界校验。
    await expect(
      runBuiltinProfileInstall({
        profile: { ...profile, builtin: null },
        signal: caller.signal,
        probeAfterInstall: async () => {
          throw new Error('should not probe')
        },
      }),
    ).rejects.toThrow(/仅内置 Antigravity/u)

    const p1 = coordinator.run({
      profile,
      lifetimeSignal: lifetime.signal,
      callerSignal: caller.signal,
      deps: {
        resolveExecutable: async () => '/Users/luna/.local/bin/agy',
      },
      probeAfterInstall: async sig => {
        started += 1
        if (sig.aborted) throw sig.reason
        return new Promise((_resolve, reject) => {
          sig.addEventListener('abort', () => reject(sig.reason), { once: true })
        })
      },
    })
    const p2 = coordinator.run({
      profile,
      lifetimeSignal: lifetime.signal,
      callerSignal: caller.signal,
      deps: {
        resolveExecutable: async () => '/Users/luna/.local/bin/agy',
      },
      probeAfterInstall: async () => {
        started += 1
        throw new Error('should dedup')
      },
    })
    expect(p1).toBe(p2)
    coordinator.cancelAll()
    await expect(p1).rejects.toThrow()
    expect(started).toBeLessThanOrEqual(1)
  })
})
