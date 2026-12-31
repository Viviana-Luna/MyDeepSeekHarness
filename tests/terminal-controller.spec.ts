/**
 * 桌面终端控制器与 PTY 服务单元测试（运行在 Vitest Node 进程）：
 * 覆盖主进程剪贴板白名单校验、普通 Shell 与项目任务 PTY 创建、跨窗口隔离与边界校验、
 * POSIX/Windows 默认 Shell 探测优先级，以及终端分配与关闭/销毁竞争中的进程树回收与错误传播；
 * 仅使用内存 PTY 桩，不拉起真实系统终端。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProjectTaskLaunch } from '../src/shared/project-tasks.ts'
import { DESKTOP_TERMINAL_CHANNELS } from '../src/shared/terminal.ts'

const ipcMocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
    ipcMocks.handlers.set(channel, handler)
  }),
  removeHandler: vi.fn((channel: string) => {
    ipcMocks.handlers.delete(channel)
  }),
}))

vi.mock('electron', () => ({
  ipcMain: { handle: ipcMocks.handle, removeHandler: ipcMocks.removeHandler },
}))

import { installTerminalController as installDesktopTerminalController } from '../src/main/terminal/terminal-controller.ts'
import {
  createTerminalService,
  resolveLoginShell,
  type TerminalProcess,
  type TerminalShellSpec,
} from '../src/runtime/terminal/terminal-service.ts'

function createFakePtyProcess() {
  let onDataCb: ((data: string) => void) | undefined
  let onExitCb: ((event: { exitCode: number; signal?: number }) => void) | undefined

  const ptyProcess: TerminalProcess = {
    pid: 42,
    onData: listener => {
      onDataCb = listener
      return {
        dispose: () => {
          onDataCb = undefined
        },
      }
    },
    onExit: listener => {
      onExitCb = listener
      return {
        dispose: () => {
          onExitCb = undefined
        },
      }
    },
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
  }

  return {
    ptyProcess,
    emitOutput: (data: string) => onDataCb?.(data),
    emitExit: (event: { exitCode: number; signal?: number }) => onExitCb?.(event),
  }
}

function createFakeWindow() {
  const closedListeners = new Set<() => void>()
  const webContents = { id: 7, send: vi.fn() }
  const hostWindow = {
    webContents,
    isDestroyed: () => false,
    once: (_event: string, listener: () => void) => {
      closedListeners.add(listener)
    },
    removeListener: (_event: string, listener: () => void) => {
      closedListeners.delete(listener)
    },
  }
  return { hostWindow, webContents }
}

interface ServiceBridgeOptions {
  readonly hostWindow: ReturnType<typeof createFakeWindow>['hostWindow']
  readonly assertSender: (...args: unknown[]) => void
  readonly resolveProjectDirectory: (projectId: unknown) => string
  readonly processFactory: Parameters<typeof createTerminalService>[0]['processFactory']
  readonly resolveShell: () => TerminalShellSpec
  readonly resolveTaskLaunch?: (projectId: unknown, taskId: unknown) => Promise<ProjectTaskLaunch>
}

function mountServiceIpcBridge(options: ServiceBridgeOptions) {
  const { hostWindow, assertSender, resolveTaskLaunch, ...serviceConfig } = options
  const service = createTerminalService({
    ...serviceConfig,
    onEvent: event => hostWindow.webContents.send(DESKTOP_TERMINAL_CHANNELS.event, event),
  } as Parameters<typeof createTerminalService>[0])

  const channels = ['create', 'ready', 'write', 'resize', 'close'] as const
  for (const method of channels) {
    ipcMocks.handle(DESKTOP_TERMINAL_CHANNELS[method], async (...args: unknown[]) => {
      const [event, ...params] = args as [{ sender: { id: number } }, ...unknown[]]
      assertSender(event)
      if (method === 'create') {
        const request = params[0] as { projectId: string; taskId?: string }
        const taskLaunch = request.taskId
          ? await resolveTaskLaunch?.(request.projectId, request.taskId)
          : undefined
        return service.create(event.sender.id, request, taskLaunch)
      }
      if (method === 'ready' || method === 'close') {
        return service[method](event.sender.id, params[0])
      }
      if (method === 'write') {
        return service.write(event.sender.id, params[0], params[1])
      }
      return service.resize(event.sender.id, params[0], params[1], params[2])
    })
  }

  return {
    async dispose() {
      await service.dispose()
      for (const method of channels) {
        ipcMocks.removeHandler(DESKTOP_TERMINAL_CHANNELS[method])
      }
    },
  }
}

afterEach(() => {
  ipcMocks.handlers.clear()
  vi.clearAllMocks()
})

describe('主进程与 Runtime 终端控制器', () => {
  it('剪贴板通道只允许受信任窗口执行 copy/paste 并在 dispose 时移除处理函数', async () => {
    const { hostWindow, webContents } = createFakeWindow()
    const contents = Object.assign(webContents, { copy: vi.fn(), paste: vi.fn() })
    const assertSender = vi.fn((event: { sender: unknown }) => {
      if (event.sender !== contents) throw new Error('调用窗口不可信')
    })

    const controller = installDesktopTerminalController({
      window: hostWindow as never,
      runtime: { subscribe: () => () => {} } as never,
      assertSender,
      resolveTaskLaunch: vi.fn(),
    })

    const clipboardHandler = ipcMocks.handlers.get(DESKTOP_TERMINAL_CHANNELS.clipboard)!
    expect(clipboardHandler({ sender: contents }, 'copy')).toBeUndefined()
    expect(clipboardHandler({ sender: contents }, 'paste')).toBeUndefined()
    expect(contents.copy).toHaveBeenCalledOnce()
    expect(contents.paste).toHaveBeenCalledOnce()

    expect(() => clipboardHandler({ sender: contents }, 'readText')).toThrow('终端剪贴板操作无效')
    expect(() => clipboardHandler({ sender: {} }, 'paste')).toThrow('调用窗口不可信')
    expect(contents.paste).toHaveBeenCalledOnce()

    await controller.dispose()
    expect(ipcMocks.handlers.has(DESKTOP_TERMINAL_CHANNELS.clipboard)).toBe(false)
  })

  it('在已授权项目目录启动交互 Shell PTY 并双向转发读写、缩放、输出与退出事件', async () => {
    const fakePty = createFakePtyProcess()
    const { hostWindow, webContents } = createFakeWindow()
    const processFactory = vi.fn(async () => fakePty.ptyProcess)
    const bridge = mountServiceIpcBridge({
      hostWindow,
      assertSender: vi.fn(),
      resolveProjectDirectory: projectId => (projectId === '项目-1' ? '/受信任/项目' : ''),
      processFactory,
      resolveShell: () => ({ executable: '/bin/zsh', args: ['-l'] }),
    })

    const ipcEvent = { sender: webContents }
    const descriptor = (await ipcMocks.handlers.get(DESKTOP_TERMINAL_CHANNELS.create)?.(ipcEvent, {
      projectId: '项目-1',
      columns: 100,
      rows: 32,
    })) as { id: string; pid: number; kind: string; title: string }

    expect(descriptor).toMatchObject({ pid: 42, kind: 'shell', title: 'zsh' })
    expect(processFactory).toHaveBeenCalledWith(
      expect.objectContaining({
        executable: '/bin/zsh',
        args: ['-l'],
        cwd: '/受信任/项目',
        columns: 100,
        rows: 32,
      }),
    )

    await ipcMocks.handlers.get(DESKTOP_TERMINAL_CHANNELS.ready)?.(ipcEvent, descriptor.id)
    await ipcMocks.handlers.get(DESKTOP_TERMINAL_CHANNELS.write)?.(
      ipcEvent,
      descriptor.id,
      'printf 你好\r',
    )
    await ipcMocks.handlers.get(DESKTOP_TERMINAL_CHANNELS.resize)?.(
      ipcEvent,
      descriptor.id,
      120,
      40,
    )
    expect(fakePty.ptyProcess.write).toHaveBeenCalledWith('printf 你好\r')
    expect(fakePty.ptyProcess.resize).toHaveBeenCalledWith(120, 40)

    fakePty.emitOutput('\u001b[32m完成\u001b[0m')
    expect(webContents.send).toHaveBeenCalledWith(DESKTOP_TERMINAL_CHANNELS.event, {
      type: 'data',
      terminalId: descriptor.id,
      data: '\u001b[32m完成\u001b[0m',
    })

    fakePty.emitExit({ exitCode: 7, signal: 1 })
    expect(webContents.send).toHaveBeenLastCalledWith(DESKTOP_TERMINAL_CHANNELS.event, {
      type: 'exit',
      terminalId: descriptor.id,
      exitCode: 7,
      signal: 1,
    })

    await bridge.dispose()
    expect(ipcMocks.removeHandler).toHaveBeenCalledTimes(5)
  })

  it('按主进程解析的任务定义拉起任务 PTY，强制保留终端环境变量并拦截不允许并发的重复启动', async () => {
    const fakePty = createFakePtyProcess()
    const { hostWindow, webContents } = createFakeWindow()
    const launchGate = Promise.withResolvers<TerminalProcess>()
    const processFactory = vi.fn(() => launchGate.promise)
    const taskId = '00000000-0000-0000-0000-000000000001'
    const resolveTaskLaunch = vi.fn(async () => ({
      taskId,
      name: '启动开发服务',
      executable: 'pnpm',
      args: ['run', 'dev'],
      cwd: '/受信任/项目/service',
      env: { NODE_ENV: 'development', TERM: '不能覆盖终端类型' },
      allowConcurrent: false,
    }))

    const bridge = mountServiceIpcBridge({
      hostWindow,
      assertSender: vi.fn(),
      resolveProjectDirectory: vi.fn(() => '/不应由任务模式直接使用'),
      resolveTaskLaunch,
      processFactory,
      resolveShell: () => ({ executable: '/bin/zsh', args: ['-l'] }),
    })

    const createHandler = ipcMocks.handlers.get(DESKTOP_TERMINAL_CHANNELS.create)!
    const requestPayload = { projectId: '项目-1', taskId, columns: 90, rows: 28 }
    const firstLaunch = createHandler({ sender: webContents }, requestPayload) as Promise<{
      id: string
      kind: string
      title: string
      taskId: string
    }>

    await vi.waitFor(() => expect(processFactory).toHaveBeenCalledOnce())
    await expect(createHandler({ sender: webContents }, requestPayload)).rejects.toThrow(
      '该项目任务已经在终端中运行',
    )

    launchGate.resolve(fakePty.ptyProcess)
    const descriptor = await firstLaunch

    expect(resolveTaskLaunch).toHaveBeenCalledWith('项目-1', taskId)
    expect(descriptor).toMatchObject({ kind: 'task', title: '启动开发服务', taskId })
    expect(processFactory).toHaveBeenCalledWith(
      expect.objectContaining({
        executable: 'pnpm',
        args: ['run', 'dev'],
        cwd: '/受信任/项目/service',
        columns: 90,
        rows: 28,
        env: expect.objectContaining({
          NODE_ENV: 'development',
          TERM: 'xterm-256color',
          COLORTERM: 'truecolor',
        }),
      }),
    )
    expect(processFactory).toHaveBeenCalledOnce()

    await bridge.dispose()
  })

  it('拦截越界行列尺寸和跨窗口终端写入，并在 dispose 时终止仍存活的进程', async () => {
    const fakePty = createFakePtyProcess()
    const { hostWindow, webContents } = createFakeWindow()
    const bridge = mountServiceIpcBridge({
      hostWindow,
      assertSender: vi.fn(),
      resolveProjectDirectory: () => '/受信任/项目',
      processFactory: async () => fakePty.ptyProcess,
      resolveShell: () => ({ executable: '/bin/zsh', args: ['-l'] }),
    })

    const createHandler = ipcMocks.handlers.get(DESKTOP_TERMINAL_CHANNELS.create)!
    await expect(
      createHandler({ sender: webContents }, { projectId: '项目-1', columns: 1, rows: 24 }),
    ).rejects.toThrow('终端列数必须是 2 到 500 之间的整数')

    const created = (await createHandler(
      { sender: webContents },
      { projectId: '项目-1', columns: 80, rows: 24 },
    )) as { id: string }

    await expect(
      ipcMocks.handlers.get(DESKTOP_TERMINAL_CHANNELS.write)?.(
        { sender: { id: 8 } },
        created.id,
        'whoami',
      ),
    ).rejects.toThrow('终端不存在或不属于当前窗口')

    await bridge.dispose()
    expect(fakePty.ptyProcess.kill).toHaveBeenCalledWith()
  })
})

describe('默认登录 Shell 探测策略', () => {
  it('POSIX 优先采用可执行 $SHELL，无效或缺失时回退 /bin/zsh', () => {
    expect(resolveLoginShell({ SHELL: '/usr/local/bin/fish' }, 'darwin', () => true)).toEqual({
      executable: '/usr/local/bin/fish',
      args: ['-l'],
    })
    expect(resolveLoginShell({ SHELL: '/不存在/fish' }, 'linux', () => false)).toEqual({
      executable: '/bin/zsh',
      args: ['-l'],
    })
    expect(resolveLoginShell({}, 'darwin', () => false)).toEqual({
      executable: '/bin/zsh',
      args: ['-l'],
    })
  })

  it('Windows 依次探测 PowerShell 7、去引号 PATH 别名与系统 5.1，全缺失时回落 pwsh', () => {
    const winEnv = {
      ProgramFiles: 'C:\\Program Files',
      PATH: '"C:\\商店别名";C:\\空目录',
      SystemRoot: 'C:\\Windows',
    }
    const expectedArgs = ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass']
    const storeAlias = 'C:\\商店别名\\pwsh.exe'
    const legacyPowershell = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'

    const probedHit: string[] = []
    expect(
      resolveLoginShell(winEnv, 'win32', candidate => {
        probedHit.push(candidate)
        return candidate === storeAlias
      }),
    ).toEqual({ executable: storeAlias, args: expectedArgs })
    expect(probedHit).toEqual(['C:\\Program Files\\PowerShell\\7\\pwsh.exe', storeAlias])

    expect(resolveLoginShell(winEnv, 'win32', candidate => candidate === legacyPowershell)).toEqual(
      { executable: legacyPowershell, args: expectedArgs },
    )

    const probedAll: string[] = []
    expect(
      resolveLoginShell(winEnv, 'win32', candidate => {
        probedAll.push(candidate)
        return false
      }),
    ).toEqual({ executable: 'pwsh', args: expectedArgs })
    expect(probedAll).toEqual([
      'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
      storeAlias,
      'C:\\空目录\\pwsh.exe',
      legacyPowershell,
    ])
  })
})

describe('终端分配与销毁竞态清理', () => {
  it('close 等待进程树回收完成，分配尚未返回时 dispose 也会清理随后落地的 PTY', async () => {
    const fakePty = createFakePtyProcess()
    const killGate = Promise.withResolvers<void>()
    fakePty.ptyProcess.kill = vi.fn(() => killGate.promise)

    const service = createTerminalService({
      onEvent: vi.fn(),
      resolveProjectDirectory: () => '/项目',
      processFactory: () => fakePty.ptyProcess,
      resolveShell: () => ({ executable: 'shell', args: [] }),
    })

    const descriptor = await service.create(7, { projectId: '项目', columns: 80, rows: 24 })
    let closeSettled = false
    const closePromise = service.close(7, descriptor.id).then(() => {
      closeSettled = true
    })
    await Promise.resolve()
    expect(closeSettled).toBe(false)
    killGate.resolve()
    await closePromise
    await service.dispose()

    const allocGate = Promise.withResolvers<TerminalProcess>()
    const delayedService = createTerminalService({
      onEvent: vi.fn(),
      resolveProjectDirectory: () => '/项目',
      processFactory: () => allocGate.promise,
      resolveShell: () => ({ executable: 'shell', args: [] }),
    })
    const pendingCreate = expect(
      delayedService.create(7, { projectId: '项目', columns: 80, rows: 24 }),
    ).rejects.toThrow('关闭')
    let disposeSettled = false
    const disposePromise = delayedService.dispose().then(() => {
      disposeSettled = true
    })
    await Promise.resolve()
    expect(disposeSettled).toBe(false)

    fakePty.ptyProcess.kill = vi.fn(async () => {})
    allocGate.resolve(fakePty.ptyProcess)
    await pendingCreate
    await disposePromise
    expect(fakePty.ptyProcess.kill).toHaveBeenCalledOnce()
  })

  it('回收进程树失败时同时向在途创建者与 dispose 调用方上报明确错误', async () => {
    const failingPty = createFakePtyProcess()
    failingPty.ptyProcess.kill = vi.fn(async () => {
      throw new Error('进程树仍存活')
    })

    const allocGate = Promise.withResolvers<TerminalProcess>()
    const racingService = createTerminalService({
      onEvent: vi.fn(),
      resolveProjectDirectory: () => '/项目',
      processFactory: () => allocGate.promise,
      resolveShell: () => ({ executable: 'shell', args: [] }),
    })

    const createCheck = expect(
      racingService.create(7, { projectId: '项目', columns: 80, rows: 24 }),
    ).rejects.toThrow('终端分配失败且清理未完成')
    const disposeCheck = expect(racingService.dispose()).rejects.toThrow('终端进程清理失败')
    allocGate.resolve(failingPty.ptyProcess)
    await Promise.all([createCheck, disposeCheck])

    const activeService = createTerminalService({
      onEvent: vi.fn(),
      resolveProjectDirectory: () => '/项目',
      processFactory: () => failingPty.ptyProcess,
      resolveShell: () => ({ executable: 'shell', args: [] }),
    })
    await activeService.create(7, { projectId: '项目', columns: 80, rows: 24 })
    await expect(activeService.dispose()).rejects.toThrow('终端进程清理失败')
  })
})
