/**
 * 本机凭据按需读取主进程 IPC 安全边界测试。
 * 验证仅受信任本地设置页经主进程发送方复核后可按需读取本机凭据明文，
 * 拒绝未授权调用方与非法引用、不向日志泄漏明文，并在释放时注销通道。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

const electronMock = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
    electronMock.handlers.set(channel, handler)
  }),
  removeHandler: vi.fn((channel: string) => {
    electronMock.handlers.delete(channel)
  }),
}))

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp' },
  dialog: { showSaveDialog: vi.fn() },
  ipcMain: {
    handle: electronMock.handle,
    removeHandler: electronMock.removeHandler,
  },
}))

import { HOST_CHANNELS, installHostIpcController } from '../src/main/host/host-ipc-controller.ts'
import { installRemoteController } from '../src/main/runtime/remote-controller.ts'

afterEach(() => {
  electronMock.handlers.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('受信任设置页按需读取本机凭据安全边界', () => {
  it('主进程 IPC 仅允许通过发送方校验的受信任调用方经内部专用通道读取明文，拒绝未授权调用与多余字段并正确清理', async () => {
    const supervisorCall = vi.fn()
    const supervisorInternalCall = vi.fn(async () => ({
      ok: true,
      value: { configured: true, value: 'sk-local-only-999', source: 'file' },
    }))
    const trustedSender = { id: 1 }
    const assertSender = vi.fn((event: { sender?: unknown }) => {
      if (event.sender !== trustedSender) throw new Error('拒绝来自未受信任窗口或子帧的 IPC 调用')
    })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const controller = installHostIpcController({
      window: { isDestroyed: () => false } as never,
      targetUrl: new URL('http://mydsh.internal/'),
      supervisor: {
        getState: () => ({ kind: 'ready', sessionCookie: 'c=1' }),
        call: supervisorCall,
        internalCall: supervisorInternalCall,
        fetch: vi.fn(),
      } as never,
      runtimeStream: vi.fn() as never,
      liveStreams: { start: vi.fn(), getController: () => undefined } as never,
      interactionBroker: { respond: vi.fn() } as never,
      projectController: {} as never,
      assertSender,
      isQuitting: () => false,
      isDocumentEdited: () => false,
    })

    const handler = electronMock.handlers.get(HOST_CHANNELS.call)!

    // 未受信任发送方或子帧直接被拦截，绝不触达后台 Runtime。
    await expect(
      handler({ sender: { id: 2 } }, 'readCredentialSecret', { ref: 'OPENAI_API_KEY' }),
    ).rejects.toThrow('未受信任窗口')
    expect(supervisorInternalCall).not.toHaveBeenCalled()
    expect(supervisorCall).not.toHaveBeenCalled()

    // 非法引用与多余字段在主进程阶段即拦截。
    await expect(
      handler({ sender: trustedSender }, 'readCredentialSecret', {
        ref: 'OPENAI_API_KEY',
        path: '../credentials.yaml',
      }),
    ).rejects.toThrow('未知字段 path')
    await expect(
      handler({ sender: trustedSender }, 'readCredentialSecret', { ref: 'not-valid-ref' }),
    ).rejects.toThrow('环境变量格式的标识符')
    expect(supervisorInternalCall).not.toHaveBeenCalled()

    // 受信任本地设置页按需读取仅走 internalCall，且不会向普通日志输出明文。
    await expect(
      handler({ sender: trustedSender }, 'readCredentialSecret', { ref: 'OPENAI_API_KEY' }),
    ).resolves.toEqual({
      configured: true,
      value: 'sk-local-only-999',
      source: 'file',
    })
    expect(supervisorInternalCall).toHaveBeenCalledWith('mydshCredentials/read', {
      ref: 'OPENAI_API_KEY',
    })
    expect(supervisorCall).not.toHaveBeenCalled()
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('sk-local-only-999')

    await controller.dispose()
    expect(electronMock.handlers.has(HOST_CHANNELS.call)).toBe(false)
  })

  it('插件 Remote 网关直接拒绝访问 mydshCredentials/read，绝不透传至后台 Runtime', async () => {
    const supervisorCall = vi.fn()
    const dispose = installRemoteController(
      {
        isDestroyed: () => false,
        on: vi.fn(),
        off: vi.fn(),
        removeListener: vi.fn(),
        webContents: { on: vi.fn(), off: vi.fn(), removeListener: vi.fn(), send: vi.fn() },
      } as never,
      {
        getState: () => ({ kind: 'ready' }),
        subscribe: () => () => undefined,
        call: supervisorCall,
        follow: vi.fn(),
      } as never,
      () => undefined,
    )

    const remoteCall = electronMock.handlers.get('mydsh:remote:call')!
    await expect(
      remoteCall({}, 'mydshCredentials/read', { ref: 'OPENAI_API_KEY' }),
    ).rejects.toThrow('不在公开业务范围内')
    expect(supervisorCall).not.toHaveBeenCalled()

    dispose()
  })
})
