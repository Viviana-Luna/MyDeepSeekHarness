/**
 * MyDSH Runtime 监督器与 IPC 通道单元测试（运行在 Vitest Node 进程）：
 * 验证 `MydshRuntimeSupervisor` 的启动恢复顺序、AI 提交回包延长超时、目录选择器去重与取消、
 * 旧凭据桥移除、流式消费完成后才发送 ACK、安装阶段中止恢复以及超时强杀退出；
 * 模拟 Electron `utilityProcess` 与安装模块，临时目录在 `afterEach` 中清理。
 */
import { EventEmitter } from 'node:events'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { followDshRemoteStreams } from '../src/main/host/remote-stream.ts'
import { createRuntimeStreamCarrier } from '../src/main/runtime/runtime-stream.ts'
import { MydshRuntimeSupervisor } from '../src/main/runtime/runtime-supervisor.ts'
import { GIT_AI_EXECUTION_TIMEOUT_MS, GIT_AI_REPLY_TIMEOUT_MS } from '../src/shared/git-ai.ts'

const supervisorMocks = vi.hoisted(() => ({
  fork: vi.fn(),
  install: vi.fn(),
  recover: vi.fn(),
  isEncryptionAvailable: vi.fn(() => true),
  encryptString: vi.fn((text: string) => Buffer.from(text)),
}))

vi.mock('electron', () => ({
  utilityProcess: { fork: supervisorMocks.fork },
  safeStorage: {
    isEncryptionAvailable: supervisorMocks.isEncryptionAvailable,
    encryptString: supervisorMocks.encryptString,
    decryptString: (bytes: Buffer) => bytes.toString('utf8'),
  },
}))

vi.mock('../src/main/runtime/runtime-install.ts', () => ({
  ensureRuntimeInstalled: supervisorMocks.install,
  resolveMydshHome: (home: string) => home,
}))

vi.mock('../src/runtime/import/dsh-import.ts', () => ({
  recoverDshImport: supervisorMocks.recover,
}))

class FakeUtilityChild extends EventEmitter {
  readonly pid = 123_456
  readonly stdout = undefined
  readonly stderr = undefined
  readonly postedMessages: Array<Record<string, unknown>> = []
  rejectPost = false
  swallowStop = false

  postMessage(message: Record<string, unknown>): void {
    if (this.rejectPost) {
      throw new Error('模拟消息通道已关闭')
    }
    this.postedMessages.push(message)
    if (message.type === 'stop' && !this.swallowStop) {
      queueMicrotask(() => this.emit('exit', 0))
    }
  }

  readonly kill = vi.fn(() => {
    this.emit('exit', 1)
    return true
  })
}

const tempHomes: string[] = []
const flushTick = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

async function createSupervisorHarness(
  pickDirectory?: (signal: AbortSignal) => Promise<string | null>,
) {
  const home = await mkdtemp(join(tmpdir(), 'mydsh-supervisor-'))
  tempHomes.push(home)

  const child = new FakeUtilityChild()
  const bootSteps: string[] = []

  supervisorMocks.recover.mockImplementation(async () => {
    bootSteps.push('recover')
  })
  supervisorMocks.install.mockImplementation(async () => {
    bootSteps.push('install')
    return {
      mydshHome: home,
      runtimeDirectory: join(home, 'runtime'),
      entryPath: join(home, 'runtime/entry.js'),
      manifest: { version: 'test' },
      installed: true,
    }
  })
  supervisorMocks.fork.mockImplementation(() => {
    queueMicrotask(() => {
      child.emit('spawn')
      child.emit('message', { type: 'ready', version: 'test' })
    })
    return child
  })

  const supervisor = new MydshRuntimeSupervisor({
    bundleDirectory: '/unused',
    mydshHome: home,
    ...(pickDirectory ? { pickDirectory } : {}),
  })

  return { home, child, bootSteps, supervisor }
}

afterEach(async () => {
  vi.useRealTimers()
  vi.clearAllMocks()
  supervisorMocks.install.mockReset()
  supervisorMocks.recover.mockReset()
  supervisorMocks.fork.mockReset()
  supervisorMocks.isEncryptionAvailable.mockReset().mockReturnValue(true)
  await Promise.all(tempHomes.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('MyDSH Runtime 监督器通道与生命周期', () => {
  it('仅为 gitAiExecute 延长 IPC 回包超时，其余工作区调用保持默认 300 秒上限', async () => {
    const { supervisor, child } = await createSupervisorHarness()
    await supervisor.ensureReady()
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout')

    try {
      const executeCall = supervisor.call('mydshWorkspace/call', {
        args: { operation: 'gitAiExecute' },
      })
      const summaryCall = supervisor.call('mydshWorkspace/call', {
        args: { operation: 'gitSummary' },
      })

      expect(timeoutSpy.mock.calls).toEqual([[GIT_AI_REPLY_TIMEOUT_MS], [300_000]])
      expect(GIT_AI_REPLY_TIMEOUT_MS).toBeGreaterThan(GIT_AI_EXECUTION_TIMEOUT_MS)

      const mockReply = { ok: true, value: '已完成' }
      for (const req of child.postedMessages.filter(msg => msg.type === 'call')) {
        child.emit('message', { type: 'result', id: req.id, result: mockReply })
      }
      await expect(Promise.all([executeCall, summaryCall])).resolves.toEqual([mockReply, mockReply])
    } finally {
      timeoutSpy.mockRestore()
      await supervisor.shutdown()
    }
  })

  it('转发目录选择结果与取消态、拦截并发重入，并在调用取消或退出时中止原生选择器', async () => {
    const pickDirectory = vi
      .fn<(signal: AbortSignal) => Promise<string | null>>()
      .mockResolvedValueOnce('/tmp/项目')
      .mockResolvedValueOnce(null)
      .mockImplementation(
        signal =>
          new Promise((_resolve, reject) => {
            signal.throwIfAborted()
            signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          }),
      )

    const { supervisor, child } = await createSupervisorHarness(pickDirectory)
    await supervisor.ensureReady()

    const sendDirectoryPick = (id: string) =>
      child.emit('message', { type: 'main-call', id, method: 'directory.pick', payload: {} })

    sendDirectoryPick('selected')
    await vi.waitFor(() =>
      expect(child.postedMessages).toContainEqual({
        type: 'main-result',
        id: 'selected',
        value: '/tmp/项目',
      }),
    )

    sendDirectoryPick('cancelled')
    await vi.waitFor(() =>
      expect(child.postedMessages).toContainEqual({
        type: 'main-result',
        id: 'cancelled',
        value: null,
      }),
    )

    sendDirectoryPick('aborted')
    await flushTick()
    sendDirectoryPick('duplicate')
    await vi.waitFor(() =>
      expect(child.postedMessages).toContainEqual({
        type: 'main-result',
        id: 'duplicate',
        error: '请先完成当前目录选择',
      }),
    )

    child.emit('message', { type: 'cancel-main-call', id: 'aborted' })
    await vi.waitFor(() =>
      expect(child.postedMessages).toContainEqual(
        expect.objectContaining({ type: 'main-result', id: 'aborted', error: expect.any(String) }),
      ),
    )
    expect(pickDirectory.mock.calls[2]![0].aborted).toBe(true)

    sendDirectoryPick('shutdown')
    await flushTick()
    await supervisor.shutdown()
    expect(pickDirectory.mock.calls[3]![0].aborted).toBe(true)
    expect(supervisorMocks.isEncryptionAvailable).not.toHaveBeenCalled()
  })

  it('先恢复未完导入再就地校验核心、拒绝废弃凭据桥、消费完成后发送 ACK 并阻止退出后重启', async () => {
    const { supervisor, child, bootSteps, home } = await createSupervisorHarness()
    await supervisor.ensureReady()
    expect(bootSteps).toEqual(['recover', 'install'])

    // 凭据已迁入运行时私有文件服务，主进程拒绝一切旧钥匙串回调。
    for (const action of ['keys', 'get', 'delete']) {
      child.emit('message', {
        type: 'main-call',
        id: action,
        method: `credentials.${action}`,
        payload: { key: 'API_KEY' },
      })
    }
    await vi.waitFor(() => {
      expect(child.postedMessages.filter(msg => msg.type === 'main-result')).toHaveLength(3)
    })
    expect(child.postedMessages.filter(msg => msg.type === 'main-result')).toEqual([
      { type: 'main-result', id: 'keys', error: '未知系统操作' },
      { type: 'main-result', id: 'get', error: '未知系统操作' },
      { type: 'main-result', id: 'delete', error: '未知系统操作' },
    ])
    expect(supervisorMocks.isEncryptionAvailable).not.toHaveBeenCalled()
    expect(supervisorMocks.encryptString).not.toHaveBeenCalled()
    expect(await readdir(home)).toEqual([])

    const streamAbort = new AbortController()
    const itemGate = Promise.withResolvers<void>()
    const onItem = vi.fn(async () => {
      await itemGate.promise
    })

    const streamTask = followDshRemoteStreams({
      targetUrl: new URL('http://mydsh.internal/'),
      signal: streamAbort.signal,
      maxFrameBytes: 1024,
      subject: '验收',
      streams: [{ endpoint: 'test/follow', payload: {}, onItem }],
      openSocket: createRuntimeStreamCarrier(supervisor),
    })

    await flushTick()
    const openMsg = child.postedMessages.find(msg => msg.type === 'open')!
    child.emit('message', { type: 'item', id: openMsg.id, value: { message: '事件' } })
    await flushTick()

    expect(onItem).toHaveBeenCalledOnce()
    expect(child.postedMessages.some(msg => msg.type === 'ack')).toBe(false)

    itemGate.resolve()
    await flushTick()
    expect(child.postedMessages.some(msg => msg.type === 'ack' && msg.id === openMsg.id)).toBe(true)

    streamAbort.abort()
    await streamTask
    await supervisor.shutdown()

    expect(supervisorMocks.encryptString).not.toHaveBeenCalled()
    expect(supervisorMocks.isEncryptionAvailable).not.toHaveBeenCalled()
    expect(await readdir(home)).toEqual([])
    await expect(supervisor.ensureReady()).rejects.toThrow('正在退出')
  })

  it('支持准备阶段取消后重试、妥善处理通道断写取消，并在子进程拒不退出时超时强杀', async () => {
    const { supervisor, child } = await createSupervisorHarness()
    supervisorMocks.install.mockImplementationOnce(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('安装已取消')), { once: true })
        }),
    )

    const initialBoot = supervisor.ensureReady()
    await flushTick()
    await supervisor.stop()
    await initialBoot
    expect(supervisorMocks.fork).not.toHaveBeenCalled()

    expect((await supervisor.retry()).kind).toBe('ready')

    const callAbort = new AbortController()
    const pendingCall = expect(supervisor.call('test/call', {}, callAbort.signal)).rejects.toThrow()
    child.rejectPost = true
    callAbort.abort()
    await pendingCall

    child.rejectPost = false
    child.swallowStop = true
    vi.useFakeTimers()
    child.emit('message', { type: 'failed', error: { message: '模拟核心加载失败' } })
    const stopPromise = supervisor.stop()
    await vi.advanceTimersByTimeAsync(20_000)
    await stopPromise

    expect(child.kill).toHaveBeenCalledOnce()
    expect(supervisor.getState().kind).toBe('unavailable')
  })
})
