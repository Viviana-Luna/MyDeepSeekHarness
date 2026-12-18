/**
 * ACP 协议级登录、退出登录与会话内鉴权失效通知的后端单元测试：
 * 覆盖 `initialize` 认证能力解析、主进程参数白名单、`AcpAuthCoordinator` 单飞/回退/取消清理，
 * 以及 `runSingleAcpPromptTurn` 在 `-32000` 鉴权失效时的时间轴标记。
 */
import { describe, expect, it, vi } from 'vitest'
import {
  AcpAuthCoordinator,
  pickDefaultAcpAuthMethod,
} from '../packages/acp/client/src/auth-ops.ts'
import { runSingleAcpPromptTurn } from '../packages/acp/client/src/client-session-ops.ts'
import type { AcpEngineConnection, AcpEnginePool } from '../packages/acp/client/src/engine-pool.ts'
import type { JsonRpcStdioTransport } from '../packages/acp/client/src/protocol.ts'
import { AcpTimelineStore } from '../packages/acp/client/src/timeline-store.ts'
import { parseInitializeResult } from '../packages/acp/client/src/update-normalizer.ts'
import type {
  AcpAuthMethod,
  AcpEngineProfile,
  AcpProbeResult,
  AcpSessionSummary,
} from '../packages/acp/client/types.d.ts'
import { checkAcpArguments } from '../src/main/runtime/acp-arguments.ts'

const ANTIGRAVITY_PROFILE: AcpEngineProfile = {
  id: 'builtin-antigravity',
  revision: 1,
  name: 'Antigravity',
  builtin: 'antigravity',
  command: 'agy',
  args: ['acp'],
  sandbox: false,
  defaultDomains: ['database', 'ssh'],
  disabled: false,
}

const ANTIGRAVITY_METHODS: AcpAuthMethod[] = [
  { id: 'oauth-personal', name: 'Log in with Google', description: 'Google', type: 'agent' },
  { id: 'oauth-business', name: 'Enterprise', description: 'Business', type: 'agent' },
  {
    id: 'terminal-login',
    name: 'Terminal',
    description: 'SSH login',
    type: 'terminal',
    args: ['--login'],
  },
]

function makeProbe(overrides: Partial<AcpProbeResult> = {}): AcpProbeResult {
  return {
    profileId: ANTIGRAVITY_PROFILE.id,
    available: true,
    executablePath: '/usr/local/bin/agy',
    agentName: 'Antigravity ACP Server',
    agentVersion: '1.5.23',
    protocolVersion: 1,
    supportsLoad: true,
    supportsList: true,
    supportsLogout: true,
    authMethods: ANTIGRAVITY_METHODS,
    error: null,
    checkedAt: Date.now(),
    ...overrides,
  }
}

function makeFakePool(input: {
  readonly request: (method: string, params: unknown, opts?: unknown) => Promise<unknown>
  readonly supportsLogout?: boolean
  readonly authMethods?: AcpAuthMethod[]
  readonly hasActiveSessions?: boolean
}) {
  const disposeProfile = vi.fn(async () => undefined)
  const conn = {
    initInfo: {
      protocolVersion: 1,
      agentName: 'Antigravity ACP Server',
      agentVersion: '1.5.23',
      supportsLoad: true,
      supportsList: true,
      supportsResume: true,
      supportsClose: true,
      supportsLogout: input.supportsLogout ?? true,
      authMethods: input.authMethods ?? ANTIGRAVITY_METHODS,
    },
    transport: { request: input.request } as unknown as JsonRpcStdioTransport,
    hasActiveSessions: () => input.hasActiveSessions ?? false,
  } as unknown as AcpEngineConnection
  const pool = {
    acquire: vi.fn(async () => conn),
    disposeProfile,
  } as unknown as AcpEnginePool
  return { pool, disposeProfile }
}

describe('ACP 认证能力解析与白名单校验', () => {
  it('解析 initialize 中的 auth.logout、terminal 认证与旧版 _meta terminal-auth', () => {
    const parsed = parseInitializeResult({
      protocolVersion: 1,
      agentInfo: { name: 'Antigravity ACP Server', version: '1.5.23' },
      agentCapabilities: {
        loadSession: true,
        auth: { logout: {} },
      },
      authMethods: [
        { id: 'oauth-personal', name: 'Log in with Google', description: 'Personal' },
        {
          id: 'terminal-login',
          name: 'Log in from terminal',
          type: 'terminal',
          args: ['--login'],
          env: { NO_BROWSER: '1' },
        },
        {
          id: 'legacy-term',
          name: 'Legacy Term',
          _meta: { 'terminal-auth': { args: ['login'] } },
        },
      ],
    })
    expect(parsed.supportsLogout).toBe(true)
    expect(parsed.authMethods).toEqual([
      { id: 'oauth-personal', name: 'Log in with Google', description: 'Personal', type: 'agent' },
      {
        id: 'terminal-login',
        name: 'Log in from terminal',
        description: null,
        type: 'terminal',
        args: ['--login'],
        env: { NO_BROWSER: '1' },
      },
      {
        id: 'legacy-term',
        name: 'Legacy Term',
        description: null,
        type: 'terminal',
        args: ['login'],
      },
    ])
    expect(pickDefaultAcpAuthMethod(parsed.authMethods, 'antigravity')?.id).toBe('oauth-personal')
  })

  it('校验 authenticate 与 logout 的主进程白名单边界', () => {
    expect(() =>
      checkAcpArguments('authenticate', { profileId: 'builtin-antigravity', methodId: null }),
    ).not.toThrow()
    expect(() =>
      checkAcpArguments('authenticate', {
        profileId: 'builtin-antigravity',
        methodId: 'oauth-personal',
      }),
    ).not.toThrow()
    expect(() => checkAcpArguments('logout', { profileId: 'builtin-antigravity' })).not.toThrow()
    expect(() =>
      checkAcpArguments('authenticate', {
        profileId: 'builtin-antigravity',
        methodId: 'bad\nmethod',
      }),
    ).toThrow('ACP 认证方式标识无效')
    expect(() =>
      checkAcpArguments('logout', { profileId: 'builtin-antigravity', extra: true }),
    ).toThrow('ACP 桌面方法或参数不在允许范围内')
  })
})

describe('AcpAuthCoordinator 登录与登出编排', () => {
  it('调用 authenticate 并在成功后刷新探测、触发回调与单飞去重', async () => {
    const releaseRef: { current: (() => void) | null } = { current: null }
    const request = vi.fn(
      () =>
        new Promise<unknown>(resolve => {
          releaseRef.current = () => resolve({})
        }),
    )
    const { pool } = makeFakePool({ request })
    const coordinator = new AcpAuthCoordinator()
    const onAuthenticated = vi.fn()
    const probeAfterAuth = vi.fn(async () => makeProbe({ available: true }))
    const lifetime = new AbortController()
    const caller = new AbortController()

    const first = coordinator.authenticate({
      profile: ANTIGRAVITY_PROFILE,
      methodId: null,
      cwd: '/tmp',
      enginePool: pool,
      lifetimeSignal: lifetime.signal,
      callerSignal: caller.signal,
      probeAfterAuth,
      onAuthenticated,
    })
    const second = coordinator.authenticate({
      profile: ANTIGRAVITY_PROFILE,
      methodId: 'oauth-business',
      cwd: '/tmp',
      enginePool: pool,
      lifetimeSignal: lifetime.signal,
      callerSignal: caller.signal,
      probeAfterAuth,
      onAuthenticated,
    })
    await Promise.resolve()
    releaseRef.current?.()

    const [r1, r2] = await Promise.all([first, second])
    expect(r1).toEqual(r2)
    expect(r1.authenticated).toBe(true)
    expect(r1.methodId).toBe('oauth-personal')
    expect(request).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledWith(
      'authenticate',
      { methodId: 'oauth-personal' },
      expect.objectContaining({ timeoutMs: 180_000 }),
    )
    expect(onAuthenticated).toHaveBeenCalledTimes(1)
  })

  it('兼容 ACP v2 回退 auth/login，并在取消空闲登录时销毁连接', async () => {
    const request = vi.fn(async (method: string) => {
      if (method === 'authenticate') {
        const err = new Error('Method not found') as Error & { code?: number }
        err.code = -32601
        throw err
      }
      return {}
    })
    const { pool } = makeFakePool({ request })
    const coordinator = new AcpAuthCoordinator()
    const result = await coordinator.authenticate({
      profile: ANTIGRAVITY_PROFILE,
      methodId: 'oauth-personal',
      cwd: '/tmp',
      enginePool: pool,
      lifetimeSignal: new AbortController().signal,
      callerSignal: new AbortController().signal,
      probeAfterAuth: async () => makeProbe({ available: true }),
    })
    expect(result.authenticated).toBe(true)
    expect(request).toHaveBeenNthCalledWith(
      2,
      'auth/login',
      { methodId: 'oauth-personal' },
      expect.anything(),
    )

    const hangingRequest = vi.fn(
      (_method: string, _params: unknown, opts?: unknown) =>
        new Promise<unknown>((_resolve, reject) => {
          const sig = (opts as { signal?: AbortSignal } | undefined)?.signal
          sig?.addEventListener('abort', () => reject(new Error('已取消 ACP 登录')), { once: true })
        }),
    )
    const hanging = makeFakePool({ request: hangingRequest, hasActiveSessions: false })
    const caller = new AbortController()
    const pending = coordinator.authenticate({
      profile: ANTIGRAVITY_PROFILE,
      methodId: 'oauth-personal',
      cwd: '/tmp',
      enginePool: hanging.pool,
      lifetimeSignal: new AbortController().signal,
      callerSignal: caller.signal,
      probeAfterAuth: async () => makeProbe(),
    })
    await Promise.resolve()
    caller.abort()
    await expect(pending).rejects.toThrow('已取消')
    expect(hanging.disposeProfile).toHaveBeenCalledWith(ANTIGRAVITY_PROFILE.id)
  })

  it('终端型认证返回清晰命令提示，登出关闭会话并兼容 auth/logout', async () => {
    const request = vi.fn(async (method: string) => {
      if (method === 'logout') {
        const err = new Error('Method not found') as Error & { code?: number }
        err.code = -32601
        throw err
      }
      return {}
    })
    const { pool, disposeProfile } = makeFakePool({ request, supportsLogout: true })
    const coordinator = new AcpAuthCoordinator()

    await expect(
      coordinator.authenticate({
        profile: ANTIGRAVITY_PROFILE,
        methodId: 'terminal-login',
        cwd: '/tmp',
        enginePool: pool,
        lifetimeSignal: new AbortController().signal,
        callerSignal: new AbortController().signal,
        probeAfterAuth: async () => makeProbe(),
      }),
    ).rejects.toThrow('agy acp --login')

    const closeProfileSessions = vi.fn(async () => undefined)
    const loggedOut = await coordinator.logout({
      profile: ANTIGRAVITY_PROFILE,
      cwd: '/tmp',
      enginePool: pool,
      lifetimeSignal: new AbortController().signal,
      callerSignal: new AbortController().signal,
      closeProfileSessions,
      probeAfterLogout: async () => makeProbe({ available: false, authRequired: true }),
    })
    expect(closeProfileSessions).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenNthCalledWith(2, 'auth/logout', {}, expect.anything())
    expect(disposeProfile).toHaveBeenCalledWith(ANTIGRAVITY_PROFILE.id)
    expect(loggedOut.loggedOut).toBe(true)
    expect(loggedOut.probe.authRequired).toBe(true)

    const unsupported = makeFakePool({ request: vi.fn(), supportsLogout: false })
    await expect(
      coordinator.logout({
        profile: ANTIGRAVITY_PROFILE,
        cwd: '/tmp',
        enginePool: unsupported.pool,
        lifetimeSignal: new AbortController().signal,
        callerSignal: new AbortController().signal,
        closeProfileSessions: async () => undefined,
        probeAfterLogout: async () => makeProbe(),
      }),
    ).rejects.toThrow('未声明退出登录能力')
  })
})

describe('会话内发消息遇到鉴权失效', () => {
  it('在 session/prompt 返回 -32000 时写入带 authRequired 的错误消息并回调 onAuthFailure', async () => {
    const timeline = new AcpTimelineStore(
      () => undefined,
      () => false,
    )
    const summary: AcpSessionSummary = {
      id: 'session-1',
      remoteSessionId: 'remote-1',
      profileId: ANTIGRAVITY_PROFILE.id,
      profileName: 'Antigravity',
      projectId: 'project:test',
      workspaceId: null,
      cwd: '/tmp',
      title: '测试会话',
      status: 'idle',
      enabledDomains: [],
      currentModelId: null,
      availableModels: [],
      currentModeId: null,
      availableModes: [],
      turbo: false,
      error: null,
      updatedAt: 1,
    }
    const onAuthFailure = vi.fn()
    const updateSummary = vi.fn()
    const authErr = new Error('Authentication required') as Error & { code?: number }
    authErr.code = -32000
    const transport = {
      request: vi.fn(async () => {
        throw authErr
      }),
    } as unknown as JsonRpcStdioTransport

    await runSingleAcpPromptTurn({
      profile: ANTIGRAVITY_PROFILE,
      text: '帮我检查一下登录态',
      images: [],
      hasMoreQueued: () => false,
      ensureReady: async () => undefined,
      isClosed: () => false,
      getTransport: () => transport,
      getSummary: () => summary,
      getAuthMethods: () => ANTIGRAVITY_METHODS,
      timeline,
      bridgeAgent: undefined,
      markPromptSubmitted: () => undefined,
      updateSummary,
      onAuthFailure,
      onSnapshotDirty: () => undefined,
    })

    expect(onAuthFailure).toHaveBeenCalledTimes(1)
    const last = timeline.snapshot().at(-1)
    expect(last?.kind).toBe('notice')
    if (last?.kind === 'notice') {
      expect(last.tone).toBe('error')
      expect(last.authRequired).toBe(true)
      expect(last.text).toContain('尚未登录或登录态已过期')
    }
  })
})
