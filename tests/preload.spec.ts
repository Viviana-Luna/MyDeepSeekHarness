/**
 * Sandbox Preload 能力白名单与 IPC 桥接单元测试（运行在 Vitest Node 进程）：
 * 在隔离 `vm.Script` 上下文中执行真实 `src/preload/index.cjs`，验证唯一暴露的 `dshDesktop` 版本、
 * 各冻结子命名空间方法白名单、全部 IPC 调用通道与载荷映射、事件监听订阅/退订及非函数监听器拦截；
 * 纯内存沙箱执行，无外部副作用。
 */
import { readFileSync } from 'node:fs'
import { Script } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'

const PRELOAD_SOURCE = readFileSync(new URL('../src/preload/index.cjs', import.meta.url), 'utf8')

type MethodMap = Record<string, (...args: unknown[]) => unknown>

interface ExposedDesktopBridge {
  readonly version: number
  onTabAction(listener: unknown): () => void
  readonly attachments: MethodMap
  readonly automation: MethodMap
  readonly browser: MethodMap
  readonly commands: MethodMap
  readonly fileWorkspace: MethodMap
  readonly github: MethodMap
  readonly host: MethodMap
  readonly interactions: MethodMap
  readonly jobs: MethodMap
  readonly lifecycle: MethodMap
  readonly notifications: MethodMap
  readonly orchestration: MethodMap
  readonly projectTasks: MethodMap
  readonly projects: MethodMap
  readonly remote: MethodMap
  readonly sessionExports: MethodMap
  readonly sessionHandoff: MethodMap
  readonly settings: MethodMap
  readonly terminal: MethodMap
  readonly updates: MethodMap
  readonly window: MethodMap
  readonly worktrees: MethodMap
}

function executePreloadInSandbox() {
  const ipcListeners = new Map<string, (...args: unknown[]) => void>()
  const invoke = vi.fn(async (...args: unknown[]) => args)
  const on = vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
    ipcListeners.set(channel, listener)
  })
  const removeListener = vi.fn()
  const exposeInIsolatedWorld = vi.fn()
  const exposeInMainWorld = vi.fn()
  const getPathForFile = vi.fn((_file: unknown) => '/项目/README.md')

  const requireModule = vi.fn((moduleName: string) => {
    if (moduleName !== 'electron') {
      throw new Error(`preload 不得加载 ${moduleName}`)
    }
    return {
      contextBridge: { exposeInIsolatedWorld, exposeInMainWorld },
      ipcRenderer: { invoke, on, removeListener },
      webUtils: { getPathForFile },
    }
  })

  const runPreload = new Script(`(function (require) { ${PRELOAD_SOURCE}\n})`).runInNewContext(
    {},
  ) as (req: (name: string) => unknown) => void
  runPreload(requireModule)

  const [exposedKey, bridge] = exposeInMainWorld.mock.calls[0] as [string, ExposedDesktopBridge]
  return {
    exposedKey,
    bridge,
    ipcListeners,
    invoke,
    removeListener,
    requireModule,
    exposeInIsolatedWorld,
    exposeInMainWorld,
  }
}

const EXPECTED_FROZEN_SUBSPACES: Readonly<Record<string, readonly string[]>> = {
  window: ['act', 'edit', 'onChanged', 'read'],
  jobs: ['kill', 'list', 'onEvent', 'readAt'],
  notifications: ['listActivities', 'onActivated', 'onActivityEvent', 'show'],
  sessionHandoff: ['buildHandoff', 'listCandidates', 'readSnapshot'],
  worktrees: ['attach', 'create', 'list', 'prune', 'remove', 'reveal', 'suggestPath'],
  orchestration: [
    'cancelRun',
    'interruptNativeSubagent',
    'listNativeSubagents',
    'listRuns',
    'onEvent',
    'readNativeSubagent',
    'readSettings',
    'updateSettings',
  ],
  github: [
    'clearPat',
    'commentIssue',
    'createPr',
    'getIssueDetail',
    'getPrChecks',
    'getPrDetail',
    'listIssues',
    'listPrs',
    'reviewPr',
    'savePat',
    'status',
  ],
  settings: [
    'applyBackground',
    'cancelBackground',
    'chooseBackground',
    'clearBackground',
    'onChanged',
    'onOpenRequested',
    'read',
    'setShortcutCapture',
    'update',
  ],
  attachments: [
    'chooseFolders',
    'chooseImages',
    'importImages',
    'inspectDroppedItems',
    'readChatAssetImage',
    'resolveDroppedFiles',
    'revealChatAssetInFolder',
    'saveChatImageAs',
  ],
  host: [
    'call',
    'cancelSessionSearch',
    'onHostFrame',
    'onSessionFrame',
    'onStatusChanged',
    'searchSessions',
    'status',
  ],
  remote: ['call', 'cancelCall', 'follow'],
  sessionExports: ['save'],
  interactions: ['respond'],
  commands: ['execute', 'list', 'listSkills'],
  projects: ['call', 'list', 'onEvent', 'resolveDroppedDirectories'],
  automation: [
    'checkPermissions',
    'detectBrowsers',
    'onSettingsChanged',
    'onStateChanged',
    'openPermissionSettings',
    'readSettings',
    'status',
    'stopTakeover',
    'testExternalBrowser',
    'updateSettings',
  ],
  terminal: ['clipboard', 'close', 'create', 'onEvent', 'ready', 'resize', 'write'],
  lifecycle: [
    'onClosePromptRequested',
    'onCloseRequested',
    'resolveClose',
    'resolveClosePrompt',
    'setDocumentEdited',
  ],
  projectTasks: ['list', 'onEvent', 'remove', 'reorder', 'save'],
  fileWorkspace: ['read', 'save'],
  updates: [
    'cancelDownload',
    'check',
    'dismiss',
    'download',
    'install',
    'onChanged',
    'openExternal',
    'read',
  ],
}

describe('sandbox preload 能力白名单与 IPC 桥', () => {
  it('只加载 electron 并向主世界暴露冻结的 v24 dshDesktop 窄桥及全部子命名空间', () => {
    const { exposedKey, bridge, requireModule, exposeInIsolatedWorld, exposeInMainWorld } =
      executePreloadInSandbox()

    expect(requireModule).toHaveBeenCalledOnce()
    expect(exposeInIsolatedWorld).not.toHaveBeenCalled()
    expect(exposeInMainWorld).toHaveBeenCalledOnce()
    expect(exposedKey).toBe('dshDesktop')
    expect(bridge.version).toBe(24)
    expect(Object.isFrozen(bridge)).toBe(true)

    expect(Object.keys(bridge).toSorted()).toEqual([
      'attachments',
      'automation',
      'browser',
      'commands',
      'fileWorkspace',
      'getFrontendPlugins',
      'github',
      'host',
      'interactions',
      'jobs',
      'lifecycle',
      'notifications',
      'onFrontendPluginsChanged',
      'onTabAction',
      'orchestration',
      'projectTasks',
      'projects',
      'remote',
      'sessionExports',
      'sessionHandoff',
      'setPluginBusyReasons',
      'settings',
      'terminal',
      'updates',
      'version',
      'window',
      'worktrees',
    ])

    for (const [namespace, expectedMethods] of Object.entries(EXPECTED_FROZEN_SUBSPACES)) {
      const target = bridge[namespace as keyof ExposedDesktopBridge] as Record<string, unknown>
      expect(Object.keys(target).toSorted()).toEqual(expectedMethods)
      expect(Object.isFrozen(target)).toBe(true)
    }
  })

  it('将全部受信任 IPC 方法精准转发到约定通道并转换拖放文件对象路径', async () => {
    const { bridge, invoke } = executePreloadInSandbox()

    const settingsPatch = { islandGap: 10 }
    const chooseBg = { layer: 'canvas', targetAspectRatio: 1.6 }
    const applyBg = { selectionId: 'selection', crop: { x: 0, y: 0, width: 1, height: 1 } }
    const droppedImages = [{ name: '界面.png', bytes: new Uint8Array([1, 2, 3]) }]
    const droppedFiles = [{ name: 'README.md', size: 12, type: 'text/markdown' }]
    const terminalCreate = { projectId: 'project', columns: 80, rows: 24 }
    const taskPayload = {
      projectId: 'project',
      name: '开发',
      executable: 'npm',
      args: ['run', 'dev'],
      cwd: '',
      env: {},
      allowConcurrent: false,
    }
    const workspaceState = {
      projectId: '0123456789abcdef01234567',
      pinnedFiles: ['README.md'],
      activeFile: 'README.md',
      expandedDirectories: [''],
      recentFiles: ['README.md'],
      treeScrollLeft: 18,
      treeScrollTop: 36,
    }

    await bridge.settings.read?.()
    await bridge.settings.update?.(settingsPatch)
    await bridge.settings.setShortcutCapture?.(true)
    await bridge.settings.chooseBackground?.(chooseBg)
    await bridge.settings.applyBackground?.(applyBg)
    await bridge.settings.cancelBackground?.('selection')
    await bridge.settings.clearBackground?.('sidebar')
    await bridge.attachments.chooseImages?.()
    await bridge.attachments.importImages?.(droppedImages)
    await bridge.attachments.chooseFolders?.()
    await bridge.attachments.inspectDroppedItems?.(droppedFiles)
    await bridge.attachments.readChatAssetImage?.({ filePath: '/项目/图.png' })
    await bridge.attachments.saveChatImageAs?.({
      name: '图.png',
      mediaType: 'image/png',
      base64: 'iVBORw0KGgo=',
    })
    await bridge.attachments.revealChatAssetInFolder?.({ filePath: '/项目/图.png' })
    await bridge.attachments.resolveDroppedFiles?.('项目-1', droppedFiles)
    await bridge.host.status?.()
    await bridge.host.call?.('listSessions', {})
    await bridge.host.searchSessions?.('数据库迁移')
    await bridge.host.cancelSessionSearch?.()
    await bridge.sessionExports.save?.('会话-1')
    await bridge.interactions.respond?.({
      kind: 'approval',
      sessionId: '会话-1',
      key: 'approval:rpc-1',
      outcome: 'rejected',
    })
    await bridge.commands.list?.('会话-1')
    await bridge.commands.listSkills?.('会话-1')
    await bridge.commands.execute?.({ sessionId: '会话-1', line: '/compact' })
    await bridge.projects.list?.()
    await bridge.projects.call?.('readFile', { projectId: 'project', relativePath: 'README.md' })
    await bridge.projects.resolveDroppedDirectories?.(droppedFiles)
    await bridge.terminal.create?.(terminalCreate)
    await bridge.terminal.ready?.('终端-1')
    await bridge.terminal.write?.('终端-1', 'printf 你好\r')
    await bridge.terminal.resize?.('终端-1', 100, 30)
    await bridge.terminal.close?.('终端-1')
    await bridge.terminal.clipboard?.('paste')
    await bridge.lifecycle.setDocumentEdited?.(true)
    await bridge.lifecycle.resolveClose?.('cancel')
    await bridge.lifecycle.resolveClosePrompt?.({ action: 'tray', remember: true })
    await bridge.projectTasks.list?.('project')
    await bridge.projectTasks.save?.(taskPayload)
    await bridge.projectTasks.remove?.('task-1')
    await bridge.projectTasks.remove?.('task-1', 'project')
    await bridge.projectTasks.reorder?.('project', ['task-1'])
    await bridge.fileWorkspace.read?.(workspaceState.projectId)
    await bridge.fileWorkspace.save?.(workspaceState)
    await bridge.remote.call?.('workspaceFiles/list', {}, '1')
    await bridge.remote.cancelCall?.('1')
    await bridge.updates.read?.()
    await bridge.updates.check?.()
    await bridge.updates.download?.()
    await bridge.updates.cancelDownload?.()
    await bridge.updates.install?.()
    await bridge.updates.openExternal?.()
    await bridge.updates.dismiss?.()
    await bridge.window.read?.()
    await bridge.window.act?.('toggle-maximize')
    await bridge.orchestration.listNativeSubagents?.('sess-parent')
    await bridge.orchestration.readNativeSubagent?.('sess-parent', 'sess-child')
    await bridge.orchestration.interruptNativeSubagent?.('sess-parent', 'sess-child')

    expect(invoke.mock.calls).toEqual([
      ['dsh-desktop:settings:read'],
      ['dsh-desktop:settings:update', settingsPatch],
      ['dsh-desktop:settings:shortcut-capture', true],
      ['dsh-desktop:settings:choose-background', chooseBg],
      ['dsh-desktop:settings:apply-background', applyBg],
      ['dsh-desktop:settings:cancel-background', 'selection'],
      ['dsh-desktop:settings:clear-background', 'sidebar'],
      ['dsh-desktop:attachments:choose-images'],
      ['dsh-desktop:attachments:import-images', droppedImages],
      ['dsh-desktop:attachments:choose-folders'],
      [
        'dsh-desktop:attachments:inspect-dropped-items',
        {
          items: [{ path: '/项目/README.md', name: 'README.md', size: 12, type: 'text/markdown' }],
        },
      ],
      ['dsh-desktop:chat-assets:read-image', { filePath: '/项目/图.png' }],
      [
        'dsh-desktop:chat-assets:save-image-as',
        { name: '图.png', mediaType: 'image/png', base64: 'iVBORw0KGgo=' },
      ],
      ['dsh-desktop:chat-assets:reveal-in-folder', { filePath: '/项目/图.png' }],
      [
        'dsh-desktop:file-references:resolve-dropped-files',
        { projectId: '项目-1', absolutePaths: ['/项目/README.md'] },
      ],
      ['dsh-desktop:host:status'],
      ['dsh-desktop:host:call', 'listSessions', {}],
      ['dsh-desktop:host:search-sessions', '数据库迁移'],
      ['dsh-desktop:host:cancel-session-search'],
      ['dsh-desktop:session-exports:save', '会话-1'],
      [
        'dsh-desktop:interactions:respond',
        { kind: 'approval', sessionId: '会话-1', key: 'approval:rpc-1', outcome: 'rejected' },
      ],
      ['dsh-desktop:commands:list', '会话-1'],
      ['dsh-desktop:commands:list-skills', '会话-1'],
      ['dsh-desktop:commands:execute', { sessionId: '会话-1', line: '/compact' }],
      ['dsh-desktop:project:list'],
      ['dsh-desktop:project:call', 'readFile', { projectId: 'project', relativePath: 'README.md' }],
      ['dsh-desktop:project:resolve-dropped-directories', { absolutePaths: ['/项目/README.md'] }],
      ['dsh-desktop:terminal:create', terminalCreate],
      ['dsh-desktop:terminal:ready', '终端-1'],
      ['dsh-desktop:terminal:write', '终端-1', 'printf 你好\r'],
      ['dsh-desktop:terminal:resize', '终端-1', 100, 30],
      ['dsh-desktop:terminal:close', '终端-1'],
      ['dsh-desktop:terminal:clipboard', 'paste'],
      ['dsh-desktop:lifecycle:document-edited', true],
      ['dsh-desktop:lifecycle:close-decision', 'cancel'],
      ['dsh-desktop:lifecycle:close-prompt-decision', { action: 'tray', remember: true }],
      ['dsh-desktop:project-tasks:list', 'project'],
      ['dsh-desktop:project-tasks:save', taskPayload],
      ['dsh-desktop:project-tasks:remove', 'task-1'],
      ['dsh-desktop:project-tasks:remove', 'task-1', 'project'],
      ['dsh-desktop:project-tasks:reorder', 'project', ['task-1']],
      ['dsh-desktop:file-state:read', workspaceState.projectId],
      ['dsh-desktop:file-state:save', workspaceState],
      ['mydsh:remote:call', 'workspaceFiles/list', {}, '1'],
      ['mydsh:remote:cancel-call', '1'],
      ['dsh-desktop:updates:read'],
      ['dsh-desktop:updates:check'],
      ['dsh-desktop:updates:download'],
      ['dsh-desktop:updates:cancel-download'],
      ['dsh-desktop:updates:install'],
      ['dsh-desktop:updates:open-external'],
      ['dsh-desktop:updates:dismiss'],
      ['dsh-desktop:window:read'],
      ['dsh-desktop:window:act', 'toggle-maximize'],
      ['dsh-desktop:orchestration:list-native-subagents', 'sess-parent'],
      ['dsh-desktop:orchestration:read-native-subagent', 'sess-parent', 'sess-child'],
      ['dsh-desktop:orchestration:interrupt-native-subagent', 'sess-parent', 'sess-child'],
    ])
  })

  it('分发全部主进程推送事件、正确注销监听，并拒绝非函数监听器', () => {
    const { bridge, ipcListeners, removeListener } = executePreloadInSandbox()

    const subscriptions: ReadonlyArray<{
      readonly subscribe: (fn: unknown) => () => void
      readonly channel: string
      readonly payload?: unknown
      readonly errorMessage: string
    }> = [
      {
        subscribe: fn => bridge.settings.onChanged!(fn) as () => void,
        channel: 'dsh-desktop:settings:changed',
        payload: { revision: 3 },
        errorMessage: '设置监听器必须是函数',
      },
      {
        subscribe: fn => bridge.settings.onOpenRequested!(fn) as () => void,
        channel: 'dsh-desktop:settings:open-requested',
        errorMessage: '打开设置监听器必须是函数',
      },
      {
        subscribe: fn => bridge.host.onStatusChanged!(fn) as () => void,
        channel: 'dsh-desktop:host:status-changed',
        payload: { kind: 'ready' },
        errorMessage: 'Host 状态监听器必须是函数',
      },
      {
        subscribe: fn => bridge.host.onSessionFrame!(fn) as () => void,
        channel: 'dsh-desktop:host:session-frame',
        payload: { type: 'session/subscribed', sessionId: 'session-1', lastSeq: 12 },
        errorMessage: 'Session 实时帧监听器必须是函数',
      },
      {
        subscribe: fn => bridge.host.onHostFrame!(fn) as () => void,
        channel: 'dsh-desktop:host:host-frame',
        payload: { type: 'host/session-status', sessionId: 'session-1', running: true },
        errorMessage: 'Host 实时帧监听器必须是函数',
      },
      {
        subscribe: fn => bridge.terminal.onEvent!(fn) as () => void,
        channel: 'dsh-desktop:terminal:event',
        payload: { type: 'data', terminalId: '终端-1', data: '完成' },
        errorMessage: '终端监听器必须是函数',
      },
      {
        subscribe: fn => bridge.lifecycle.onCloseRequested!(fn) as () => void,
        channel: 'dsh-desktop:lifecycle:close-requested',
        errorMessage: '关闭窗口监听器必须是函数',
      },
      {
        subscribe: fn => bridge.lifecycle.onClosePromptRequested!(fn) as () => void,
        channel: 'dsh-desktop:lifecycle:close-prompt-requested',
        errorMessage: '关闭确认监听器必须是函数',
      },
      {
        subscribe: fn => bridge.projectTasks.onEvent!(fn) as () => void,
        channel: 'dsh-desktop:project-tasks:event',
        payload: { type: 'removed', projectId: 'project', taskId: 'task-1' },
        errorMessage: '项目任务监听器必须是函数',
      },
      {
        subscribe: fn => bridge.window.onChanged!(fn) as () => void,
        channel: 'dsh-desktop:window:changed',
        payload: { maximized: true },
        errorMessage: '窗口状态监听器必须是函数',
      },
      {
        subscribe: fn => bridge.projects.onEvent!(fn) as () => void,
        channel: 'dsh-desktop:project:event',
        payload: {
          type: 'git-changed',
          projectId: 'project',
          scope: 'refs',
          reason: 'watcher',
          timestamp: 1,
        },
        errorMessage: '项目事件监听器必须是函数',
      },
      {
        subscribe: fn => bridge.onTabAction(fn),
        channel: 'mydsh:workspace:tab-action',
        payload: 'close',
        errorMessage: '工作标签操作监听器必须是函数',
      },
      {
        subscribe: fn => bridge.updates.onChanged!(fn) as () => void,
        channel: 'dsh-desktop:updates:changed',
        payload: { status: 'available' },
        errorMessage: '应用更新监听器必须是函数',
      },
    ]

    for (const item of subscriptions) {
      expect(() => item.subscribe('不是函数')).toThrow(item.errorMessage)

      const callback = vi.fn()
      const dispose = item.subscribe(callback)
      const registeredListener = ipcListeners.get(item.channel)
      expect(registeredListener).toBeDefined()

      if (item.payload === undefined) {
        registeredListener!({})
        expect(callback).toHaveBeenCalledOnce()
      } else {
        registeredListener!({}, item.payload)
        expect(callback).toHaveBeenCalledWith(item.payload)
      }

      dispose()
      expect(removeListener).toHaveBeenLastCalledWith(item.channel, registeredListener)
    }

    expect(removeListener).toHaveBeenCalledTimes(subscriptions.length)
  })
})
