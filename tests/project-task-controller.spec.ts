/**
 * 项目内 `.mydsh` 混合脚本存储与主进程控制器单元测试。
 * 覆盖惰性创建、旧集中式存储平滑兼容与迁移、`.mydsh/scripts/` 独立脚本扫描与跨平台运行器、
 * 越界符号链接与损坏 JSON 失败路径，以及 IPC 控制器销毁清理。
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const ipcMock = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
    ipcMock.handlers.set(channel, handler)
  }),
  removeHandler: vi.fn((channel: string) => {
    ipcMock.handlers.delete(channel)
  }),
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: ipcMock.handle,
    removeHandler: ipcMock.removeHandler,
  },
}))

import {
  DESKTOP_PROJECT_TASK_CHANNELS,
  type DesktopProjectTaskEvent,
} from '../src/shared/project-tasks.ts'
import {
  installProjectTaskController,
  ProjectTaskService,
} from '../src/main/tasks/project-task-controller.ts'
import {
  assertSafeWindowsBatchPath,
  resolveStandaloneScriptRunner,
} from '../src/main/tasks/project-script-scanner.ts'

const roots: string[] = []

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'mydsh-project-tasks-'))
  roots.push(root)
  return root
}

afterEach(() => {
  ipcMock.handlers.clear()
  vi.clearAllMocks()
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

describe('用户项目任务配置与 .mydsh 混合目录', () => {
  it('列表读取保持惰性不创建 .mydsh，保存时才落盘到项目根目录 .mydsh/scripts.json', async () => {
    const root = temporaryRoot()
    const project = join(root, 'project')
    const otherProject = join(root, 'other-project')
    const serviceDirectory = join(project, 'service')
    mkdirSync(serviceDirectory, { recursive: true })
    mkdirSync(otherProject, { recursive: true })
    const events: DesktopProjectTaskEvent[] = []
    const storagePath = join(root, 'user-data', 'project-tasks.json')
    const resolveDirectory = (id: unknown) => {
      if (id === 'project-1') return project
      if (id === 'project-2') return otherProject
      throw new Error('未知项目')
    }
    const service = new ProjectTaskService(storagePath, resolveDirectory, event => {
      events.push(event)
    })

    // 仅列表读取未配置脚本的项目，绝不创建 .mydsh 目录。
    expect(await service.list('project-1')).toEqual([])
    expect(existsSync(join(project, '.mydsh'))).toBe(false)
    expect(await service.list('project-2')).toEqual([])
    expect(existsSync(join(otherProject, '.mydsh'))).toBe(false)

    const task = await service.save({
      projectId: 'project-1',
      name: '启动服务',
      executable: 'pnpm',
      args: ['run', 'dev'],
      cwd: 'service',
      env: { NODE_ENV: 'development' },
      allowConcurrent: false,
    })

    expect(existsSync(join(project, '.mydsh', 'scripts.json'))).toBe(true)
    expect(existsSync(join(otherProject, '.mydsh'))).toBe(false)
    expect(events).toContainEqual({ type: 'snapshot', projectId: 'project-1', task })
    expect(await service.resolveLaunch('project-1', task.id)).toEqual({
      taskId: task.id,
      name: '启动服务',
      executable: 'pnpm',
      args: ['run', 'dev'],
      cwd: realpathSync.native(serviceDirectory),
      env: { NODE_ENV: 'development' },
      allowConcurrent: false,
    })

    // 即使重新实例化并更换项目访问标识，只要指向同一项目目录即可识别 .mydsh/scripts.json。
    const restored = new ProjectTaskService(
      storagePath,
      () => project,
      () => undefined,
    )
    expect(await restored.list('project-1')).toEqual([task])
    expect(await restored.list('project-rebound')).toEqual([
      { ...task, projectId: 'project-rebound' },
    ])
  })

  it('兼容平滑读取旧集中式存储，仅在保存时惰性迁移至 .mydsh/scripts.json 并清理旧条目', async () => {
    const root = temporaryRoot()
    const project = join(root, 'project')
    mkdirSync(project, { recursive: true })
    const legacyPath = join(root, 'user-data', 'project-tasks.json')
    mkdirSync(join(root, 'user-data'), { recursive: true })
    const legacyId = '11111111-1111-4111-8111-111111111111'
    writeFileSync(
      legacyPath,
      JSON.stringify(
        {
          version: 1,
          projects: {
            'project-1': [
              {
                id: legacyId,
                projectId: 'project-1',
                name: '旧构建任务',
                executable: 'npm',
                args: ['run', 'build'],
                cwd: '',
                env: {},
                allowConcurrent: false,
              },
            ],
          },
        },
        null,
        2,
      ),
    )

    const service = new ProjectTaskService(
      legacyPath,
      () => project,
      () => undefined,
    )
    const listed = await service.list('project-1')
    expect(listed).toHaveLength(1)
    expect(listed[0]?.name).toBe('旧构建任务')
    expect(existsSync(join(project, '.mydsh'))).toBe(false)

    // 新增任务时连同旧任务一并写入 .mydsh/scripts.json，并从旧存储中清除该项目。
    const added = await service.save({
      projectId: 'project-1',
      name: '新测试任务',
      executable: 'pnpm',
      args: ['test'],
      cwd: '',
      env: {},
      allowConcurrent: true,
    })
    expect(existsSync(join(project, '.mydsh', 'scripts.json'))).toBe(true)
    const legacyAfter = JSON.parse(readFileSync(legacyPath, 'utf8')) as {
      projects: Record<string, unknown[]>
    }
    expect(legacyAfter.projects['project-1']).toBeUndefined()

    const afterSave = await service.list('project-1')
    expect(afterSave.map(item => item.name)).toEqual(['旧构建任务', '新测试任务'])

    await service.reorder('project-1', [added.id, legacyId])
    expect((await service.list('project-1')).map(item => item.id)).toEqual([added.id, legacyId])

    // 删除全部后不会重新复活旧存储数据。
    await service.remove(added.id)
    await service.remove(legacyId)
    expect(await service.list('project-1')).toEqual([])
  })

  it('删除仅存在于旧存储的任务时不额外创建 .mydsh 目录', async () => {
    const root = temporaryRoot()
    const project = join(root, 'project')
    mkdirSync(project, { recursive: true })
    const legacyPath = join(root, 'user-data', 'project-tasks.json')
    mkdirSync(join(root, 'user-data'), { recursive: true })
    const legacyId = '22222222-2222-4222-8222-222222222222'
    writeFileSync(
      legacyPath,
      JSON.stringify({
        version: 1,
        projects: {
          'project-1': [
            {
              id: legacyId,
              projectId: 'project-1',
              name: '旧清理任务',
              executable: 'node',
              args: ['-v'],
              cwd: '',
              env: {},
              allowConcurrent: false,
            },
          ],
        },
      }),
    )

    const service = new ProjectTaskService(
      legacyPath,
      () => project,
      () => undefined,
    )
    await service.remove(legacyId)
    expect(existsSync(join(project, '.mydsh'))).toBe(false)
    expect(await service.list('project-1')).toEqual([])
  })

  it('自动扫描 .mydsh/scripts/ 独立脚本文件并解析跨平台终端启动器，同时禁止通过面板删除或编辑文件脚本', async () => {
    const root = temporaryRoot()
    const project = join(root, 'project')
    const scriptsDir = join(project, '.mydsh', 'scripts')
    const nestedDir = join(scriptsDir, 'db')
    mkdirSync(nestedDir, { recursive: true })
    writeFileSync(join(scriptsDir, 'dev.mjs'), 'console.log("ok")\n')
    writeFileSync(join(scriptsDir, 'setup.ps1'), 'Write-Output "ok"\n')
    writeFileSync(join(nestedDir, 'migrate.sh'), '#!/bin/sh\necho ok\n')
    writeFileSync(join(scriptsDir, 'README.md'), '# 说明\n')
    writeFileSync(join(scriptsDir, '.hidden.sh'), 'echo ignore\n')

    const service = new ProjectTaskService(
      join(root, 'project-tasks.json'),
      () => project,
      () => undefined,
      {
        platform: 'win32',
        env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe', MYDSH_PWSH_EXECUTABLE: '' },
      },
    )
    const tasks = await service.list('project-1')
    expect(
      tasks.map(item => ({ name: item.name, source: item.source, scriptPath: item.scriptPath })),
    ).toEqual([
      { name: 'db/migrate.sh', source: 'file', scriptPath: '.mydsh/scripts/db/migrate.sh' },
      { name: 'dev.mjs', source: 'file', scriptPath: '.mydsh/scripts/dev.mjs' },
      { name: 'setup.ps1', source: 'file', scriptPath: '.mydsh/scripts/setup.ps1' },
    ])

    const nodeTask = tasks.find(item => item.name === 'dev.mjs')!
    expect(nodeTask.id).toMatch(/^[a-f0-9-]{36}$/u)
    const launch = await service.resolveLaunch('project-1', nodeTask.id)
    expect(launch).toMatchObject({
      taskId: nodeTask.id,
      name: 'dev.mjs',
      args: [realpathSync.native(join(scriptsDir, 'dev.mjs'))],
      cwd: realpathSync.native(project),
      allowConcurrent: false,
    })
    expect(launch.executable.length).toBeGreaterThan(0)

    await expect(service.remove(nodeTask.id, 'project-1')).rejects.toThrow(
      '独立脚本文件请在项目目录 .mydsh/scripts 中管理',
    )
    await expect(
      service.save({
        projectId: 'project-1',
        taskId: nodeTask.id,
        name: '改写文件脚本',
        executable: 'node',
        args: [],
        cwd: '',
        env: {},
        allowConcurrent: false,
      }),
    ).rejects.toThrow('独立脚本文件请在项目目录 .mydsh/scripts 中管理')

    // 验证 Windows 随包 pwsh.exe 优先级、内置 Node 回退与 .cmd/.bat 防命令注入启动器。
    const winPs1 = resolveStandaloneScriptRunner({
      relativeScriptPath: '.mydsh/scripts/build.ps1',
      absoluteScriptPath: 'C:\\repo\\.mydsh\\scripts\\build.ps1',
      platform: 'win32',
      bundleRoot: 'C:\\MyDSH\\resources\\mydsh-runtime',
      env: { MYDSH_PWSH_EXECUTABLE: 'C:\\tools\\pwsh.exe' },
      runnable: path => path === 'C:\\MyDSH\\resources\\mydsh-runtime\\tools\\powershell\\pwsh.exe',
    })
    expect(winPs1).toEqual({
      executable: 'C:\\MyDSH\\resources\\mydsh-runtime\\tools\\powershell\\pwsh.exe',
      args: [
        '-NoLogo',
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        'C:\\repo\\.mydsh\\scripts\\build.ps1',
      ],
      env: {},
      displayExecutable: 'pwsh',
      displayArgs: ['-File', '.mydsh/scripts/build.ps1'],
    })

    const winCmd = resolveStandaloneScriptRunner({
      relativeScriptPath: '.mydsh/scripts/run.cmd',
      absoluteScriptPath: 'C:\\Projects\\app (1)\\.mydsh\\scripts\\run.cmd',
      platform: 'win32',
      env: { MYDSH_PWSH_EXECUTABLE: 'C:\\tools\\pwsh.exe' },
      runnable: path => path === 'C:\\tools\\pwsh.exe',
    })
    expect(winCmd).toEqual({
      executable: 'C:\\tools\\pwsh.exe',
      args: ['-NoLogo', '-NoProfile', '-Command', '& $env:MYDSH_SCRIPT_FILE; exit $LASTEXITCODE'],
      env: { MYDSH_SCRIPT_FILE: 'C:\\Projects\\app (1)\\.mydsh\\scripts\\run.cmd' },
      displayExecutable: 'cmd',
      displayArgs: ['/c', '.mydsh/scripts/run.cmd'],
    })
    expect(() => assertSafeWindowsBatchPath('C:\\repo\\.mydsh\\scripts\\run&calc.bat')).toThrow(
      '不能包含',
    )

    const fallbackNode = resolveStandaloneScriptRunner({
      relativeScriptPath: '.mydsh/scripts/dev.mjs',
      absoluteScriptPath: '/repo/.mydsh/scripts/dev.mjs',
      platform: 'darwin',
      env: { PATH: '' },
      electronExecPath: '/Applications/MyDSH.app/Contents/MacOS/MyDSH',
      runnable: () => false,
    })
    expect(fallbackNode).toEqual({
      executable: '/Applications/MyDSH.app/Contents/MacOS/MyDSH',
      args: ['/repo/.mydsh/scripts/dev.mjs'],
      env: { ELECTRON_RUN_AS_NODE: '1' },
      displayExecutable: 'node',
      displayArgs: ['.mydsh/scripts/dev.mjs'],
    })

    const macSh = resolveStandaloneScriptRunner({
      relativeScriptPath: '.mydsh/scripts/deploy.sh',
      absoluteScriptPath: '/repo/.mydsh/scripts/deploy.sh',
      platform: 'darwin',
    })
    expect(macSh).toEqual({
      executable: '/bin/sh',
      args: ['/repo/.mydsh/scripts/deploy.sh'],
      env: {},
      displayExecutable: 'sh',
      displayArgs: ['.mydsh/scripts/deploy.sh'],
    })
  })

  it('拒绝越界工作目录、缺失目录、损坏 scripts.json、非 Windows 运行批处理以及越界符号链接', async () => {
    const root = temporaryRoot()
    const project = join(root, 'project')
    const otherProject = join(root, 'other-project')
    const outside = join(root, 'outside')
    mkdirSync(project, { recursive: true })
    mkdirSync(otherProject, { recursive: true })
    mkdirSync(outside, { recursive: true })
    const service = new ProjectTaskService(
      join(root, 'project-tasks.json'),
      id => (id === 'project-2' ? otherProject : project),
      () => undefined,
      { platform: 'darwin' },
    )

    await expect(
      service.save({
        projectId: 'project-1',
        name: '越界',
        executable: 'node',
        args: [],
        cwd: '../outside',
        env: {},
        allowConcurrent: false,
      }),
    ).rejects.toThrow('项目任务工作目录必须位于项目根目录内')

    const task = await service.save({
      projectId: 'project-1',
      name: '目录稍后创建',
      executable: 'node',
      args: [],
      cwd: 'missing',
      env: {},
      allowConcurrent: false,
    })
    await expect(service.resolveLaunch('project-1', task.id)).rejects.toThrow(
      '项目任务工作目录不存在',
    )
    await expect(service.resolveLaunch('project-2', task.id)).rejects.toThrow(
      '项目任务不存在或不属于当前项目',
    )

    // 非 Windows 平台拒绝启动 .bat 批处理脚本。
    mkdirSync(join(project, '.mydsh', 'scripts'), { recursive: true })
    writeFileSync(join(project, '.mydsh', 'scripts', 'win-only.bat'), '@echo off\n')
    const allTasks = await service.list('project-1')
    const batTask = allTasks.find(item => item.name === 'win-only.bat')!
    await expect(service.resolveLaunch('project-1', batTask.id)).rejects.toThrow(
      'Windows 批处理脚本仅支持在 Windows 运行',
    )

    // 越界符号链接脚本在扫描时被跳过（若当前系统允许创建符号链接）。
    const outsideScript = join(outside, 'escape.mjs')
    writeFileSync(outsideScript, 'console.log("escape")\n')
    let symlinkCreated = false
    try {
      symlinkSync(outsideScript, join(project, '.mydsh', 'scripts', 'escape.mjs'))
      symlinkCreated = true
    } catch {
      // Windows 未开启开发者模式时可能无创建符号链接权限，跳过符号链接断言。
    }
    if (symlinkCreated) {
      const scanned = await service.list('project-1')
      expect(scanned.some(item => item.name === 'escape.mjs')).toBe(false)
    }

    // 损坏的 .mydsh/scripts.json 给出明确错误，且不会静默覆盖。
    writeFileSync(join(project, '.mydsh', 'scripts.json'), '{invalid-json')
    await expect(service.list('project-1')).rejects.toThrow(
      '项目 .mydsh/scripts.json 不是有效的 JSON 格式',
    )
    await expect(
      service.save({
        projectId: 'project-1',
        name: '不应覆盖损坏配置',
        executable: 'node',
        args: [],
        cwd: '',
        env: {},
        allowConcurrent: false,
      }),
    ).rejects.toThrow('项目 .mydsh/scripts.json 不是有效的 JSON 格式')
  })

  it('IPC 控制器校验调用方并在销毁时移除全部通道监听', async () => {
    const root = temporaryRoot()
    const project = join(root, 'project')
    mkdirSync(project, { recursive: true })
    const webContents = { send: vi.fn() }
    const assertSender = vi.fn((event: { sender?: unknown }) => {
      if (event.sender !== webContents) throw new Error('未授权调用方')
    })
    const controller = installProjectTaskController({
      window: { isDestroyed: () => false, webContents } as never,
      storagePath: join(root, 'project-tasks.json'),
      assertSender,
      resolveProjectDirectory: () => project,
    })

    const listHandler = ipcMock.handlers.get(DESKTOP_PROJECT_TASK_CHANNELS.list)!
    expect(() => listHandler({ sender: {} }, 'project-1')).toThrow('未授权调用方')
    expect(await listHandler({ sender: webContents }, 'project-1')).toEqual([])

    controller.dispose()
    controller.dispose()
    expect(ipcMock.handlers.size).toBe(0)
  })

  it('串行化同项目并发写入、按 projectId 隔离删除避免跨项目误删，并兼容 UTF-8 BOM 与校验重复 ID', async () => {
    const root = temporaryRoot()
    const projectA = join(root, 'project-a')
    const projectB = join(root, 'project-b')
    mkdirSync(join(projectA, '.mydsh'), { recursive: true })
    mkdirSync(join(projectB, '.mydsh'), { recursive: true })
    const sharedId = '11111111-1111-4111-8111-111111111111'
    const bomJson = `\uFEFF${JSON.stringify({
      version: 1,
      scripts: [{ id: sharedId, name: '共享模板脚本', executable: 'node', args: [] }],
    })}`
    writeFileSync(join(projectA, '.mydsh', 'scripts.json'), bomJson)
    writeFileSync(join(projectB, '.mydsh', 'scripts.json'), bomJson)

    const service = new ProjectTaskService(
      join(root, 'project-tasks.json'),
      id => (id === 'project-a' ? projectA : projectB),
      () => undefined,
    )

    // 未提前调用 list 时直接传 projectId 精确删除，且不影响共享相同 ID 的另一个项目。
    await service.remove(sharedId, 'project-a')
    expect(await service.list('project-a')).toEqual([])
    expect((await service.list('project-b')).map(item => item.id)).toEqual([sharedId])

    // 并发 save 串行化后两条脚本均保留，不互相覆盖。
    const [first, second] = await Promise.all([
      service.save({
        projectId: 'project-a',
        name: '并发一',
        executable: 'node',
        args: ['-v'],
        cwd: '',
        env: {},
        allowConcurrent: false,
      }),
      service.save({
        projectId: 'project-a',
        name: '并发二',
        executable: 'node',
        args: ['-p', '1'],
        cwd: '',
        env: {},
        allowConcurrent: false,
      }),
    ])
    expect((await service.list('project-a')).map(item => item.id).toSorted()).toEqual(
      [first.id, second.id].toSorted(),
    )

    // 拒绝 Windows 盘符相对路径与重复 ID。
    await expect(
      service.save({
        projectId: 'project-a',
        name: '盘符相对路径',
        executable: 'node',
        args: [],
        cwd: 'D:subdir',
        env: {},
        allowConcurrent: false,
      }),
    ).rejects.toThrow('必须位于项目根目录内')

    writeFileSync(
      join(projectA, '.mydsh', 'scripts.json'),
      JSON.stringify({
        version: 1,
        scripts: [
          { id: sharedId, name: '重复一', executable: 'node' },
          { id: sharedId, name: '重复二', executable: 'node' },
        ],
      }),
    )
    await expect(service.list('project-a')).rejects.toThrow('包含重复的脚本 ID')
  })
})
