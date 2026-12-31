/**
 * 单个项目的终端视图协调组件：运行在 renderer。
 * 协调终端标签集合、项目脚本/命令启动请求消费与统一工作台顶栏标签发布；
 * 遵循显隐与销毁分离原则，视图隐藏时保留所有 PTY 与缓冲，卸载时注销共享终端组并由各 `TerminalPane` 释放 PTY。
 */
import { MessageSquarePlus, TerminalSquare } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef } from 'react'
import {
  DESKTOP_TERMINAL_LIMITS,
  type DesktopTerminalDescriptor,
} from '../../../../shared/terminal.ts'
import type { DesktopTerminalApi } from '../../platform/contracts.ts'
import { getDesktopBridge } from '../../services/desktop.ts'
import { AppAlert } from '../../shared/ui/AppAlert.tsx'
import { CapabilityState } from '../../shared/ui/CapabilityState.tsx'
import type { ProjectTaskLaunchRequest } from '../project-tasks/ProjectTasksProvider.tsx'
import {
  useWorkspaceTabs,
  type TerminalCommandRequest,
} from '../workspace-tabs/WorkspaceTabsProvider.tsx'
import {
  formatTerminalStatusLabel,
  type TerminalPaneActions,
  type TerminalStatus,
  type TerminalTab,
} from './terminal-model.ts'
import { TerminalPane } from './TerminalPane.tsx'
import { TerminalActionButtons, TerminalLocalTabList } from './TerminalToolbar.tsx'
import { useTerminalTabs } from './useTerminalTabs.ts'
import styles from './TerminalView.module.css'

/** `TerminalView` 组件属性契约。 */
export interface TerminalViewProps {
  projectId: string | null
  projectName?: string
  visible?: boolean
  canCreate?: boolean
  launchRequest?: ProjectTaskLaunchRequest | null
  commandRequest?: TerminalCommandRequest | null
  onConsumeLaunchRequest?: ((key: number) => void) | undefined
  onConsumeCommandRequest?: ((key: number) => void) | undefined
  onTabCountChange?(count: number): void
  onOpenInMain?: (() => void) | undefined
}

type TerminalStatusHandler = (
  key: string,
  status: TerminalStatus,
  descriptor?: DesktopTerminalDescriptor,
  exitCode?: number,
) => void

function SharedTerminalTabContent({
  tab,
  shown,
  projectId,
  projectName,
  api,
  canCreate,
  paneActions,
  onCreate,
  onRestart,
  onRegisterActions,
  onStatus,
  onError,
}: {
  readonly tab: TerminalTab
  readonly shown: boolean
  readonly projectId: string
  readonly projectName: string
  readonly api: DesktopTerminalApi
  readonly canCreate: boolean
  readonly paneActions: TerminalPaneActions | undefined
  readonly onCreate: () => void
  readonly onRestart: () => void
  readonly onRegisterActions: (key: string, actions: TerminalPaneActions | null) => void
  readonly onStatus: TerminalStatusHandler
  readonly onError: (message: string) => void
}) {
  return (
    <section className={`workspace-view ${styles.view}`} aria-label={`${projectName} ${tab.title}`}>
      <header className={styles.toolbar}>
        <span className={styles.projectName}>
          {projectName} · {formatTerminalStatusLabel(tab)}
        </span>
        <TerminalActionButtons
          createDisabled={!canCreate}
          restartDisabled={false}
          actions={paneActions}
          onCreate={onCreate}
          onRestart={onRestart}
        />
      </header>
      <div className={styles.panes}>
        <TerminalPane
          key={`${tab.key}:${String(tab.restart)}`}
          tabKey={tab.key}
          api={api}
          projectId={projectId}
          {...(tab.taskId === undefined ? {} : { taskId: tab.taskId })}
          {...(tab.initialCommand === undefined ? {} : { initialCommand: tab.initialCommand })}
          {...(tab.preservedTerminalId === undefined
            ? {}
            : { existingTerminalId: tab.preservedTerminalId })}
          active={shown}
          onActions={onRegisterActions}
          onStatus={onStatus}
          onError={onError}
        />
      </div>
    </section>
  )
}

function StandaloneTerminalView({
  projectId,
  projectName,
  visible,
  canCreate,
  api,
  state,
  onOpenInMain,
}: {
  readonly projectId: string
  readonly projectName: string
  readonly visible: boolean
  readonly canCreate: boolean
  readonly api: DesktopTerminalApi
  readonly state: ReturnType<typeof useTerminalTabs>
  readonly onOpenInMain?: (() => void) | undefined
}) {
  const activeActions = state.actionsMapRef.current.get(state.activeKey)
  const createDisabled =
    !canCreate || state.visibleTabs.length >= DESKTOP_TERMINAL_LIMITS.maxTerminals

  return (
    <section
      id={visible ? 'terminal-view' : undefined}
      className={`workspace-view ${styles.view}`}
      aria-label={`${projectName} 用户终端`}
      hidden={!visible}
    >
      <header className={styles.toolbar}>
        <TerminalLocalTabList
          tabs={state.visibleTabs}
          activeKey={state.activeKey}
          onSelect={state.selectTab}
          onClose={key => {
            void state.closeTab(key)
          }}
        />
        <TerminalActionButtons
          projectName={projectName}
          createDisabled={createDisabled}
          restartDisabled={state.activeKey === ''}
          actions={activeActions}
          onCreate={state.createTab}
          onRestart={() => {
            state.restartTab(state.activeKey)
          }}
          onOpenInMain={onOpenInMain}
        />
      </header>
      <div className={styles.panes}>
        {state.error !== null && (
          <AppAlert
            tone="error"
            title="终端操作失败"
            floating
            dismissAfterMs={8_000}
            onClose={state.clearError}
          >
            {state.error}
          </AppAlert>
        )}
        {state.visibleTabs.length === 0 && (
          <div className={styles.empty}>
            <TerminalSquare size={24} aria-hidden="true" />
            <strong>没有打开的终端</strong>
            <button type="button" disabled={!canCreate} onClick={state.createTab}>
              <MessageSquarePlus size={16} aria-hidden="true" />
              新建终端
            </button>
          </div>
        )}
        {state.tabs.map(tab => (
          <TerminalPane
            key={`${tab.key}:${String(tab.restart)}`}
            tabKey={tab.key}
            api={api}
            projectId={projectId}
            {...(tab.taskId === undefined ? {} : { taskId: tab.taskId })}
            {...(tab.initialCommand === undefined ? {} : { initialCommand: tab.initialCommand })}
            {...(tab.preservedTerminalId === undefined
              ? {}
              : { existingTerminalId: tab.preservedTerminalId })}
            active={visible && !state.closingKeys.has(tab.key) && tab.key === state.activeKey}
            onActions={state.registerActions}
            onStatus={state.handleStatus}
            onError={state.setError}
          />
        ))}
      </div>
    </section>
  )
}

function useTerminalRequestSync(options: {
  readonly visible: boolean
  readonly launchRequest: ProjectTaskLaunchRequest | null
  readonly commandRequest: TerminalCommandRequest | null
  readonly onConsumeLaunchRequest?: ((key: number) => void) | undefined
  readonly onConsumeCommandRequest?: ((key: number) => void) | undefined
  readonly state: ReturnType<typeof useTerminalTabs>
}) {
  const {
    visible,
    launchRequest,
    commandRequest,
    onConsumeLaunchRequest,
    onConsumeCommandRequest,
    state,
  } = options
  const consumedLaunchKeyRef = useRef(0)
  const consumedCommandKeyRef = useRef<number | null>(null)

  useEffect(() => {
    if (launchRequest === null || launchRequest.key === consumedLaunchKeyRef.current) return
    consumedLaunchKeyRef.current = launchRequest.key
    state.activatedRef.current = true
    state.launchTask(launchRequest)
    onConsumeLaunchRequest?.(launchRequest.key)
  }, [launchRequest, onConsumeLaunchRequest, state.activatedRef, state.launchTask])

  useEffect(() => {
    if (commandRequest === null || commandRequest.key === consumedCommandKeyRef.current) return
    consumedCommandKeyRef.current = commandRequest.key
    state.activatedRef.current = true
    state.launchCommand(commandRequest)
    onConsumeCommandRequest?.(commandRequest.key)
  }, [commandRequest, onConsumeCommandRequest, state.activatedRef, state.launchCommand])

  useEffect(() => {
    if (
      !visible ||
      state.activatedRef.current ||
      launchRequest !== null ||
      commandRequest !== null
    ) {
      return
    }
    state.activatedRef.current = true
    if (state.tabsRef.current.length === 0) state.createTab()
  }, [commandRequest, launchRequest, state.activatedRef, state.createTab, state.tabsRef, visible])
}

/** 渲染单个项目目录关联的用户终端视图，自动适配统一工作标签模式与独立局部标签模式。 */
export function TerminalView({
  projectId,
  projectName = '当前项目',
  visible = true,
  canCreate = true,
  launchRequest = null,
  commandRequest = null,
  onConsumeLaunchRequest,
  onConsumeCommandRequest,
  onTabCountChange,
  onOpenInMain,
}: TerminalViewProps) {
  const sharedTabs = useWorkspaceTabs()
  const publishTerminalGroup = sharedTabs?.publishTerminalGroup
  const removeTerminalGroup = sharedTabs?.removeTerminalGroup
  const api = getDesktopBridge().terminal

  const state = useTerminalTabs({ api, canCreate, onTabCountChange })
  useTerminalRequestSync({
    visible,
    launchRequest,
    commandRequest,
    onConsumeLaunchRequest,
    onConsumeCommandRequest,
    state,
  })

  useLayoutEffect(() => {
    if (projectId === null) return
    publishTerminalGroup?.({
      projectAccessId: projectId,
      activeKey: state.activeKey,
      tabs: state.visibleTabs.map(tab => ({ ...tab, description: formatTerminalStatusLabel(tab) })),
      select: state.selectTab,
      close: state.closeTab,
      create: state.createTab,
      render: (key, shown) => {
        const matched = state.visibleTabs.find(item => item.key === key)
        if (matched === undefined || api === undefined) return null
        return (
          <SharedTerminalTabContent
            tab={matched}
            shown={shown}
            projectId={projectId}
            projectName={projectName}
            api={api}
            canCreate={canCreate}
            paneActions={state.actionsMapRef.current.get(key)}
            onCreate={state.createTab}
            onRestart={() => {
              state.restartTab(key)
            }}
            onRegisterActions={state.registerActions}
            onStatus={state.handleStatus}
            onError={state.setError}
          />
        )
      },
    })
  }, [
    api,
    canCreate,
    projectId,
    projectName,
    publishTerminalGroup,
    state.actionsMapRef,
    state.activeKey,
    state.closeTab,
    state.createTab,
    state.error,
    state.handleStatus,
    state.registerActions,
    state.restartTab,
    state.selectTab,
    state.setError,
    state.visibleTabs,
  ])

  useEffect(
    () => () => {
      if (projectId !== null) removeTerminalGroup?.(projectId)
    },
    [projectId, removeTerminalGroup],
  )

  if (projectId === null) {
    return (
      <section className="workspace-view" hidden={!visible}>
        <CapabilityState
          icon={TerminalSquare}
          title="请选择一个可访问的项目"
          detail="请先选择项目，再在该项目目录中启动终端。"
        />
      </section>
    )
  }

  if (api === undefined) {
    return (
      <section className="workspace-view" hidden={!visible}>
        <CapabilityState
          icon={TerminalSquare}
          title="当前桌面桥不支持终端"
          detail="请重新启动最新版本的 MyDSH。"
        />
      </section>
    )
  }

  if (sharedTabs !== null) {
    return (
      <>
        {state.error !== null && (
          <AppAlert tone="error" title="终端操作失败" floating onClose={state.clearError}>
            {state.error}
          </AppAlert>
        )}
        {state.visibleTabs.length === 0 && (
          <div className={styles.empty}>
            <TerminalSquare size={24} />
            <strong>没有打开的终端</strong>
            <button type="button" disabled={!canCreate} onClick={state.createTab}>
              新建终端
            </button>
          </div>
        )}
      </>
    )
  }

  return (
    <StandaloneTerminalView
      projectId={projectId}
      projectName={projectName}
      visible={visible}
      canCreate={canCreate}
      api={api}
      state={state}
      onOpenInMain={onOpenInMain}
    />
  )
}
