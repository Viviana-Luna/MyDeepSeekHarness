/**
 * 受限沙箱 preload 桌面桥（运行在 Electron 沙箱化 preload 上下文）：
 * 仅向受信任本地 renderer 主世界暴露版本化、冻结后的 `window.dshDesktop` 能力白名单，
 * 不暴露 Node、任意 IPC、原始路径访问或 shell；主进程仍对每个通道复核发送方与参数。
 * preload 是独立运行的 CommonJS 沙箱脚本，不能引用 `src/shared/*`，因此通道名与监听封装在本地自包含维护。
 * 所有事件订阅方法均返回幂等清理函数，用于移除对应的 `ipcRenderer` 监听。
 */

const { contextBridge, ipcRenderer, webUtils } = require('electron')

// preload 运行于开启 sandbox 的独立 CommonJS 环境中，不能加载 src/shared/*，通道清单集中在此冻结维护。
const IPC = Object.freeze({
  workspace: Object.freeze({
    tabAction: 'mydsh:workspace:tab-action',
  }),
  browser: Object.freeze({
    request: 'mydsh:browser:request',
    changed: 'mydsh:browser:changed',
  }),
  remote: Object.freeze({
    call: 'mydsh:remote:call',
    cancelCall: 'mydsh:remote:cancel-call',
    follow: 'mydsh:remote:follow',
    cancel: 'mydsh:remote:cancel',
    frame: 'mydsh:remote:frame',
  }),
  plugins: Object.freeze({
    busy: 'mydsh:plugins:busy',
    frontend: 'mydsh:plugins:frontend',
    changed: 'mydsh:plugins:changed',
  }),
  window: Object.freeze({
    read: 'dsh-desktop:window:read',
    act: 'dsh-desktop:window:act',
    edit: 'dsh-desktop:window:edit',
    changed: 'dsh-desktop:window:changed',
  }),
  settings: Object.freeze({
    read: 'dsh-desktop:settings:read',
    update: 'dsh-desktop:settings:update',
    shortcutCapture: 'dsh-desktop:settings:shortcut-capture',
    chooseBackground: 'dsh-desktop:settings:choose-background',
    applyBackground: 'dsh-desktop:settings:apply-background',
    cancelBackground: 'dsh-desktop:settings:cancel-background',
    clearBackground: 'dsh-desktop:settings:clear-background',
    changed: 'dsh-desktop:settings:changed',
    openRequested: 'dsh-desktop:settings:open-requested',
  }),
  attachments: Object.freeze({
    chooseImages: 'dsh-desktop:attachments:choose-images',
    importImages: 'dsh-desktop:attachments:import-images',
    chooseFolders: 'dsh-desktop:attachments:choose-folders',
    inspectDroppedItems: 'dsh-desktop:attachments:inspect-dropped-items',
    readChatAssetImage: 'dsh-desktop:chat-assets:read-image',
    saveChatImageAs: 'dsh-desktop:chat-assets:save-image-as',
    revealChatAssetInFolder: 'dsh-desktop:chat-assets:reveal-in-folder',
    resolveDroppedFiles: 'dsh-desktop:file-references:resolve-dropped-files',
  }),
  host: Object.freeze({
    status: 'dsh-desktop:host:status',
    call: 'dsh-desktop:host:call',
    searchSessions: 'dsh-desktop:host:search-sessions',
    cancelSessionSearch: 'dsh-desktop:host:cancel-session-search',
    statusChanged: 'dsh-desktop:host:status-changed',
    sessionFrame: 'dsh-desktop:host:session-frame',
    hostFrame: 'dsh-desktop:host:host-frame',
  }),
  sessionExports: Object.freeze({
    save: 'dsh-desktop:session-exports:save',
  }),
  interactions: Object.freeze({
    respond: 'dsh-desktop:interactions:respond',
  }),
  commands: Object.freeze({
    list: 'dsh-desktop:commands:list',
    listSkills: 'dsh-desktop:commands:list-skills',
    execute: 'dsh-desktop:commands:execute',
  }),
  projects: Object.freeze({
    list: 'dsh-desktop:project:list',
    call: 'dsh-desktop:project:call',
    resolveDroppedDirectories: 'dsh-desktop:project:resolve-dropped-directories',
    event: 'dsh-desktop:project:event',
  }),
  terminal: Object.freeze({
    create: 'dsh-desktop:terminal:create',
    ready: 'dsh-desktop:terminal:ready',
    write: 'dsh-desktop:terminal:write',
    resize: 'dsh-desktop:terminal:resize',
    close: 'dsh-desktop:terminal:close',
    clipboard: 'dsh-desktop:terminal:clipboard',
    event: 'dsh-desktop:terminal:event',
  }),
  jobs: Object.freeze({
    list: 'dsh-desktop:jobs:list',
    readAt: 'dsh-desktop:jobs:read-at',
    kill: 'dsh-desktop:jobs:kill',
    event: 'dsh-desktop:jobs:event',
  }),
  notifications: Object.freeze({
    show: 'dsh-desktop:notifications:show',
    activated: 'dsh-desktop:notifications:activated',
    activityList: 'dsh-desktop:notifications:activity-list',
    activityEvent: 'dsh-desktop:notifications:activity-event',
  }),
  sessionHandoff: Object.freeze({
    listCandidates: 'dsh-desktop:session-handoff:list-candidates',
    readSnapshot: 'dsh-desktop:session-handoff:read-snapshot',
    buildHandoff: 'dsh-desktop:session-handoff:build-handoff',
  }),
  worktrees: Object.freeze({
    list: 'dsh-desktop:worktree:list',
    suggestPath: 'dsh-desktop:worktree:suggest-path',
    create: 'dsh-desktop:worktree:create',
    remove: 'dsh-desktop:worktree:remove',
    prune: 'dsh-desktop:worktree:prune',
    attach: 'dsh-desktop:worktree:attach',
    reveal: 'dsh-desktop:worktree:reveal',
  }),
  orchestration: Object.freeze({
    readSettings: 'dsh-desktop:orchestration:read-settings',
    updateSettings: 'dsh-desktop:orchestration:update-settings',
    listRuns: 'dsh-desktop:orchestration:list-runs',
    cancelRun: 'dsh-desktop:orchestration:cancel-run',
    listNativeSubagents: 'dsh-desktop:orchestration:list-native-subagents',
    readNativeSubagent: 'dsh-desktop:orchestration:read-native-subagent',
    interruptNativeSubagent: 'dsh-desktop:orchestration:interrupt-native-subagent',
    event: 'dsh-desktop:orchestration:event',
  }),
  github: Object.freeze({
    status: 'dsh-desktop:github:status',
    savePat: 'dsh-desktop:github:save-pat',
    clearPat: 'dsh-desktop:github:clear-pat',
    listPrs: 'dsh-desktop:github:list-prs',
    getPrDetail: 'dsh-desktop:github:get-pr-detail',
    getPrChecks: 'dsh-desktop:github:get-pr-checks',
    createPr: 'dsh-desktop:github:create-pr',
    reviewPr: 'dsh-desktop:github:review-pr',
    listIssues: 'dsh-desktop:github:list-issues',
    getIssueDetail: 'dsh-desktop:github:get-issue-detail',
    commentIssue: 'dsh-desktop:github:comment-issue',
  }),
  lifecycle: Object.freeze({
    documentEdited: 'dsh-desktop:lifecycle:document-edited',
    closeRequested: 'dsh-desktop:lifecycle:close-requested',
    closeDecision: 'dsh-desktop:lifecycle:close-decision',
    closePromptRequested: 'dsh-desktop:lifecycle:close-prompt-requested',
    closePromptDecision: 'dsh-desktop:lifecycle:close-prompt-decision',
  }),
  projectTasks: Object.freeze({
    list: 'dsh-desktop:project-tasks:list',
    save: 'dsh-desktop:project-tasks:save',
    remove: 'dsh-desktop:project-tasks:remove',
    reorder: 'dsh-desktop:project-tasks:reorder',
    event: 'dsh-desktop:project-tasks:event',
  }),
  fileWorkspace: Object.freeze({
    read: 'dsh-desktop:file-state:read',
    save: 'dsh-desktop:file-state:save',
  }),
  automation: Object.freeze({
    readSettings: 'dsh-desktop:automation:read-settings',
    updateSettings: 'dsh-desktop:automation:update-settings',
    status: 'dsh-desktop:automation:status',
    stopTakeover: 'dsh-desktop:automation:stop-takeover',
    checkPermissions: 'dsh-desktop:automation:check-permissions',
    openPermissionSettings: 'dsh-desktop:automation:open-permission-settings',
    detectBrowsers: 'dsh-desktop:automation:detect-browsers',
    testExternalBrowser: 'dsh-desktop:automation:test-external-browser',
    stateChanged: 'dsh-desktop:automation:state-changed',
    settingsChanged: 'dsh-desktop:automation:settings-changed',
  }),
  updates: Object.freeze({
    read: 'dsh-desktop:updates:read',
    check: 'dsh-desktop:updates:check',
    download: 'dsh-desktop:updates:download',
    cancelDownload: 'dsh-desktop:updates:cancel-download',
    install: 'dsh-desktop:updates:install',
    openExternal: 'dsh-desktop:updates:open-external',
    dismiss: 'dsh-desktop:updates:dismiss',
    changed: 'dsh-desktop:updates:changed',
  }),
})

function subscribeIpc(channel, listener, label) {
  if (typeof listener !== 'function') throw new TypeError(`${label}监听器必须是函数`)
  const wrapped = (_event, payload) => {
    listener(payload)
  }
  ipcRenderer.on(channel, wrapped)
  let active = true
  return () => {
    if (!active) return
    active = false
    ipcRenderer.removeListener(channel, wrapped)
  }
}

function readDroppedPathSafely(file) {
  try {
    return webUtils.getPathForFile(file)
  } catch {
    return ''
  }
}

function createRemoteBridge() {
  let sequence = 0
  return Object.freeze({
    call: (endpoint, args, id) => ipcRenderer.invoke(IPC.remote.call, endpoint, args, id),
    cancelCall: id => ipcRenderer.invoke(IPC.remote.cancelCall, id),
    follow: (endpoint, args, onItem, onError) => {
      if (typeof onItem !== 'function' || typeof onError !== 'function') {
        throw new TypeError('Remote 事件需要数据和错误回调')
      }
      sequence += 1
      const id = String(sequence)
      let stopped = false
      const stop = () => {
        if (stopped) return
        stopped = true
        unlisten()
        void ipcRenderer.invoke(IPC.remote.cancel, id).catch(() => {})
      }
      const unlisten = subscribeIpc(
        IPC.remote.frame,
        frame => {
          if (frame.id !== id || stopped) return
          if (frame.type === 'item') {
            onItem(frame.value)
            return
          }
          stop()
          if (frame.type === 'error') onError(frame.message)
        },
        '插件 Remote',
      )
      void ipcRenderer.invoke(IPC.remote.follow, id, endpoint, args).catch(error => {
        if (stopped) return
        stop()
        onError(error.message)
      })
      return stop
    },
  })
}

function createCoreShellBridges() {
  return {
    browser: Object.freeze({
      version: 1,
      request: request => ipcRenderer.invoke(IPC.browser.request, request),
      onChanged: listener => subscribeIpc(IPC.browser.changed, listener, '浏览器状态'),
    }),
    window: Object.freeze({
      read: () => ipcRenderer.invoke(IPC.window.read),
      act: action => ipcRenderer.invoke(IPC.window.act, action),
      edit: action => ipcRenderer.invoke(IPC.window.edit, action),
      onChanged: listener => subscribeIpc(IPC.window.changed, listener, '窗口状态'),
    }),
    settings: Object.freeze({
      read: () => ipcRenderer.invoke(IPC.settings.read),
      update: patch => ipcRenderer.invoke(IPC.settings.update, patch),
      setShortcutCapture: capturing => ipcRenderer.invoke(IPC.settings.shortcutCapture, capturing),
      chooseBackground: request => ipcRenderer.invoke(IPC.settings.chooseBackground, request),
      applyBackground: request => ipcRenderer.invoke(IPC.settings.applyBackground, request),
      cancelBackground: selectionId =>
        ipcRenderer.invoke(IPC.settings.cancelBackground, selectionId),
      clearBackground: layer => ipcRenderer.invoke(IPC.settings.clearBackground, layer),
      onChanged: listener => subscribeIpc(IPC.settings.changed, listener, '设置'),
      onOpenRequested: listener => subscribeIpc(IPC.settings.openRequested, listener, '打开设置'),
    }),
    lifecycle: Object.freeze({
      setDocumentEdited: edited => ipcRenderer.invoke(IPC.lifecycle.documentEdited, edited),
      resolveClose: decision => ipcRenderer.invoke(IPC.lifecycle.closeDecision, decision),
      onCloseRequested: listener =>
        subscribeIpc(IPC.lifecycle.closeRequested, listener, '关闭窗口'),
      resolveClosePrompt: decision =>
        ipcRenderer.invoke(IPC.lifecycle.closePromptDecision, decision),
      onClosePromptRequested: listener =>
        subscribeIpc(IPC.lifecycle.closePromptRequested, listener, '关闭确认'),
    }),
  }
}

function createAttachmentsBridge() {
  return Object.freeze({
    chooseImages: () => ipcRenderer.invoke(IPC.attachments.chooseImages),
    importImages: images => ipcRenderer.invoke(IPC.attachments.importImages, images),
    chooseFolders: () => ipcRenderer.invoke(IPC.attachments.chooseFolders),
    inspectDroppedItems: files =>
      ipcRenderer.invoke(IPC.attachments.inspectDroppedItems, {
        items: Array.from(files, file => ({
          path: readDroppedPathSafely(file),
          name: typeof file?.name === 'string' ? file.name : '',
          size: typeof file?.size === 'number' ? file.size : 0,
          type: typeof file?.type === 'string' ? file.type : '',
        })),
      }),
    readChatAssetImage: request => ipcRenderer.invoke(IPC.attachments.readChatAssetImage, request),
    saveChatImageAs: request => ipcRenderer.invoke(IPC.attachments.saveChatImageAs, request),
    revealChatAssetInFolder: request =>
      ipcRenderer.invoke(IPC.attachments.revealChatAssetInFolder, request),
    resolveDroppedFiles: (projectId, files) =>
      ipcRenderer.invoke(IPC.attachments.resolveDroppedFiles, {
        projectId,
        absolutePaths: Array.from(files, file => webUtils.getPathForFile(file)),
      }),
  })
}

function createHostAndSessionBridges() {
  return {
    host: Object.freeze({
      status: () => ipcRenderer.invoke(IPC.host.status),
      call: (operation, payload) => ipcRenderer.invoke(IPC.host.call, operation, payload),
      searchSessions: query => ipcRenderer.invoke(IPC.host.searchSessions, query),
      cancelSessionSearch: () => ipcRenderer.invoke(IPC.host.cancelSessionSearch),
      onStatusChanged: listener => subscribeIpc(IPC.host.statusChanged, listener, 'Host 状态'),
      onSessionFrame: listener => subscribeIpc(IPC.host.sessionFrame, listener, 'Session 实时帧'),
      onHostFrame: listener => subscribeIpc(IPC.host.hostFrame, listener, 'Host 实时帧'),
    }),
    sessionExports: Object.freeze({
      save: sessionId => ipcRenderer.invoke(IPC.sessionExports.save, sessionId),
    }),
    interactions: Object.freeze({
      respond: submission => ipcRenderer.invoke(IPC.interactions.respond, submission),
    }),
    commands: Object.freeze({
      list: sessionId => ipcRenderer.invoke(IPC.commands.list, sessionId),
      listSkills: sessionId => ipcRenderer.invoke(IPC.commands.listSkills, sessionId),
      execute: request => ipcRenderer.invoke(IPC.commands.execute, request),
    }),
    sessionHandoff: Object.freeze({
      listCandidates: (query, excludeRefId, currentCwd) =>
        ipcRenderer.invoke(IPC.sessionHandoff.listCandidates, query, excludeRefId, currentCwd),
      readSnapshot: (refId, options) =>
        ipcRenderer.invoke(IPC.sessionHandoff.readSnapshot, refId, options),
      buildHandoff: request => ipcRenderer.invoke(IPC.sessionHandoff.buildHandoff, request),
    }),
  }
}

function createWorkspaceBridges() {
  return {
    projects: Object.freeze({
      list: () => ipcRenderer.invoke(IPC.projects.list),
      call: (operation, payload) => ipcRenderer.invoke(IPC.projects.call, operation, payload),
      resolveDroppedDirectories: files =>
        ipcRenderer.invoke(IPC.projects.resolveDroppedDirectories, {
          absolutePaths: Array.from(files, readDroppedPathSafely),
        }),
      onEvent: listener => subscribeIpc(IPC.projects.event, listener, '项目事件'),
    }),
    terminal: Object.freeze({
      create: request => ipcRenderer.invoke(IPC.terminal.create, request),
      ready: terminalId => ipcRenderer.invoke(IPC.terminal.ready, terminalId),
      write: (terminalId, data) => ipcRenderer.invoke(IPC.terminal.write, terminalId, data),
      resize: (terminalId, columns, rows) =>
        ipcRenderer.invoke(IPC.terminal.resize, terminalId, columns, rows),
      close: terminalId => ipcRenderer.invoke(IPC.terminal.close, terminalId),
      clipboard: action => ipcRenderer.invoke(IPC.terminal.clipboard, action),
      onEvent: listener => subscribeIpc(IPC.terminal.event, listener, '终端'),
    }),
    jobs: Object.freeze({
      list: () => ipcRenderer.invoke(IPC.jobs.list),
      readAt: (id, from) => ipcRenderer.invoke(IPC.jobs.readAt, id, from),
      kill: (id, reason) =>
        reason === undefined
          ? ipcRenderer.invoke(IPC.jobs.kill, id)
          : ipcRenderer.invoke(IPC.jobs.kill, id, reason),
      onEvent: listener => subscribeIpc(IPC.jobs.event, listener, '命令任务'),
    }),
    projectTasks: Object.freeze({
      list: projectId => ipcRenderer.invoke(IPC.projectTasks.list, projectId),
      save: request => ipcRenderer.invoke(IPC.projectTasks.save, request),
      remove: (taskId, projectId) =>
        projectId === undefined
          ? ipcRenderer.invoke(IPC.projectTasks.remove, taskId)
          : ipcRenderer.invoke(IPC.projectTasks.remove, taskId, projectId),
      reorder: (projectId, taskIds) =>
        ipcRenderer.invoke(IPC.projectTasks.reorder, projectId, taskIds),
      onEvent: listener => subscribeIpc(IPC.projectTasks.event, listener, '项目任务'),
    }),
    fileWorkspace: Object.freeze({
      read: projectId => ipcRenderer.invoke(IPC.fileWorkspace.read, projectId),
      save: state => ipcRenderer.invoke(IPC.fileWorkspace.save, state),
    }),
  }
}

function createCollaborationBridges() {
  return {
    notifications: Object.freeze({
      show: request => ipcRenderer.invoke(IPC.notifications.show, request),
      onActivated: listener => subscribeIpc(IPC.notifications.activated, listener, '通知定位'),
      listActivities: () => ipcRenderer.invoke(IPC.notifications.activityList),
      onActivityEvent: listener =>
        subscribeIpc(IPC.notifications.activityEvent, listener, '会话实时阶段'),
    }),
    worktrees: Object.freeze({
      list: (projectId, managedProjectId) =>
        ipcRenderer.invoke(IPC.worktrees.list, { projectId, managedProjectId }),
      suggestPath: request => ipcRenderer.invoke(IPC.worktrees.suggestPath, request),
      create: request => ipcRenderer.invoke(IPC.worktrees.create, request),
      remove: request => ipcRenderer.invoke(IPC.worktrees.remove, request),
      prune: projectId => ipcRenderer.invoke(IPC.worktrees.prune, { projectId }),
      attach: request => ipcRenderer.invoke(IPC.worktrees.attach, request),
      reveal: (projectId, worktreePath) =>
        ipcRenderer.invoke(IPC.worktrees.reveal, { projectId, worktreePath }),
    }),
    orchestration: Object.freeze({
      readSettings: () => ipcRenderer.invoke(IPC.orchestration.readSettings),
      updateSettings: patch => ipcRenderer.invoke(IPC.orchestration.updateSettings, patch),
      listRuns: parentSessionId =>
        parentSessionId === undefined
          ? ipcRenderer.invoke(IPC.orchestration.listRuns)
          : ipcRenderer.invoke(IPC.orchestration.listRuns, parentSessionId),
      cancelRun: runId => ipcRenderer.invoke(IPC.orchestration.cancelRun, runId),
      listNativeSubagents: parentSessionId =>
        ipcRenderer.invoke(IPC.orchestration.listNativeSubagents, parentSessionId),
      readNativeSubagent: (parentSessionId, childSessionId) =>
        ipcRenderer.invoke(IPC.orchestration.readNativeSubagent, parentSessionId, childSessionId),
      interruptNativeSubagent: (parentSessionId, childSessionId) =>
        ipcRenderer.invoke(
          IPC.orchestration.interruptNativeSubagent,
          parentSessionId,
          childSessionId,
        ),
      onEvent: listener => subscribeIpc(IPC.orchestration.event, listener, '多 Agent 编排'),
    }),
    github: Object.freeze({
      status: (projectId, host) => ipcRenderer.invoke(IPC.github.status, { projectId, host }),
      savePat: request => ipcRenderer.invoke(IPC.github.savePat, request),
      clearPat: host => ipcRenderer.invoke(IPC.github.clearPat, { host }),
      listPrs: (projectId, state, query) =>
        ipcRenderer.invoke(IPC.github.listPrs, { projectId, state, query }),
      getPrDetail: (projectId, prNumber) =>
        ipcRenderer.invoke(IPC.github.getPrDetail, { projectId, prNumber }),
      getPrChecks: (projectId, prNumber) =>
        ipcRenderer.invoke(IPC.github.getPrChecks, { projectId, prNumber }),
      createPr: request => ipcRenderer.invoke(IPC.github.createPr, request),
      reviewPr: request => ipcRenderer.invoke(IPC.github.reviewPr, request),
      listIssues: (projectId, state, query) =>
        ipcRenderer.invoke(IPC.github.listIssues, { projectId, state, query }),
      getIssueDetail: (projectId, issueNumber) =>
        ipcRenderer.invoke(IPC.github.getIssueDetail, { projectId, issueNumber }),
      commentIssue: request => ipcRenderer.invoke(IPC.github.commentIssue, request),
    }),
  }
}

function createAutomationAndUpdateBridges() {
  return {
    automation: Object.freeze({
      readSettings: () => ipcRenderer.invoke(IPC.automation.readSettings),
      updateSettings: patch => ipcRenderer.invoke(IPC.automation.updateSettings, patch),
      status: () => ipcRenderer.invoke(IPC.automation.status),
      stopTakeover: () => ipcRenderer.invoke(IPC.automation.stopTakeover),
      checkPermissions: () => ipcRenderer.invoke(IPC.automation.checkPermissions),
      openPermissionSettings: kind =>
        ipcRenderer.invoke(IPC.automation.openPermissionSettings, kind),
      detectBrowsers: () => ipcRenderer.invoke(IPC.automation.detectBrowsers),
      testExternalBrowser: () => ipcRenderer.invoke(IPC.automation.testExternalBrowser),
      onStateChanged: listener => subscribeIpc(IPC.automation.stateChanged, listener, '自动化状态'),
      onSettingsChanged: listener =>
        subscribeIpc(IPC.automation.settingsChanged, listener, '自动化配置'),
    }),
    updates: Object.freeze({
      read: () => ipcRenderer.invoke(IPC.updates.read),
      check: () => ipcRenderer.invoke(IPC.updates.check),
      download: () => ipcRenderer.invoke(IPC.updates.download),
      cancelDownload: () => ipcRenderer.invoke(IPC.updates.cancelDownload),
      install: () => ipcRenderer.invoke(IPC.updates.install),
      openExternal: () => ipcRenderer.invoke(IPC.updates.openExternal),
      dismiss: () => ipcRenderer.invoke(IPC.updates.dismiss),
      onChanged: listener => subscribeIpc(IPC.updates.changed, listener, '应用更新'),
    }),
  }
}

contextBridge.exposeInMainWorld(
  'dshDesktop',
  Object.freeze({
    version: 24,
    onTabAction: listener => subscribeIpc(IPC.workspace.tabAction, listener, '工作标签操作'),
    remote: createRemoteBridge(),
    setPluginBusyReasons: reasons => ipcRenderer.invoke(IPC.plugins.busy, reasons),
    getFrontendPlugins: () => ipcRenderer.invoke(IPC.plugins.frontend),
    onFrontendPluginsChanged: listener => subscribeIpc(IPC.plugins.changed, listener, '插件资源'),
    attachments: createAttachmentsBridge(),
    ...createCoreShellBridges(),
    ...createHostAndSessionBridges(),
    ...createWorkspaceBridges(),
    ...createCollaborationBridges(),
    ...createAutomationAndUpdateBridges(),
  }),
)
