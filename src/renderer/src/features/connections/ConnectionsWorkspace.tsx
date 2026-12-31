/**
 * 连接主浮岛工作区：运行在 renderer，承接 SSH 服务器与数据库两个独立分组的切换挂载。
 * SSH 终端会话与主机指纹确认生命周期由 `useSshWorkspaceController` 持有，并在窗口卸载时释放。
 */
import { Modal } from 'antd'
import { useEffect, useRef, useState } from 'react'
import type {
  SshProfile,
  SshTerminal as TerminalState,
} from '../../../../../packages/connections/ssh/types.d.ts'
import { AppAlert } from '../../shared/ui/AppAlert.tsx'
import { useWorkspaceTabs } from '../workspace-tabs/WorkspaceTabsProvider.tsx'
import { ConnectionsSidebarContent, useConnectionsNavigation } from './ConnectionsProvider.tsx'
import { DatabaseWorkspace } from './DatabaseWorkspace.tsx'
import { SshConnectionDialog } from './SshConnectionDialog.tsx'
import { SshHostList } from './SshHostList.tsx'
import { SshRecentConnections, SshShellPanel } from './SshWorkspacePanels.tsx'
import { useSshWorkspaceController, type SshHostChallenge } from './useSshWorkspaceController.ts'
import './connections.css'
import './ssh-workspace.css'

/** 渲染 SSH 与数据库共用的主连接容器，按需延迟挂载数据库工作区并在切换时保活状态。 */
export function ConnectionsWorkspace() {
  const { group, sidebarGroup } = useConnectionsNavigation()
  const [hasOpenedDatabase, setHasOpenedDatabase] = useState(false)

  useEffect(() => {
    if (group === 'databases' || sidebarGroup === 'databases') {
      setHasOpenedDatabase(true)
    }
  }, [group, sidebarGroup])

  const shouldMountDatabase =
    hasOpenedDatabase || group === 'databases' || sidebarGroup === 'databases'

  return (
    <section className="connections-shell" aria-label="连接工作区">
      <div
        className="connections-group-content"
        hidden={group !== 'servers'}
        inert={group !== 'servers'}
      >
        <ServerWorkspace />
      </div>
      {shouldMountDatabase && (
        <div
          className="connections-group-content"
          hidden={group !== 'databases'}
          inert={group !== 'databases'}
        >
          <DatabaseWorkspace />
        </div>
      )}
    </section>
  )
}

function formatTerminalAddress(
  terminal: TerminalState,
  connections: readonly SshProfile[],
): string {
  const profile = connections.find(item => item.id === terminal.connectionId)
  return profile ? `${profile.username}@${profile.host}:${String(profile.port)}` : terminal.name
}

function HostFingerprintModal({
  challenge,
  target,
  busy,
  onConfirm,
  onCancel,
}: {
  challenge: SshHostChallenge | null
  target: SshProfile | undefined
  busy: boolean
  onConfirm(): void
  onCancel(): void
}) {
  return (
    <Modal
      open={challenge !== null}
      title="确认 SSH 主机指纹"
      centered
      classNames={{ container: 'mydsh-glass-dialog', mask: 'mydsh-glass-mask' }}
      focusable={{ trap: true, focusTriggerAfterClose: true }}
      okText="指纹一致，信任并继续"
      cancelText="取消"
      cancelButtonProps={{ disabled: busy }}
      confirmLoading={busy}
      closable={!busy}
      keyboard={!busy}
      mask={{ closable: !busy }}
      onCancel={onCancel}
      onOk={onConfirm}
    >
      <p>请通过服务器管理员或可信渠道核对以下指纹。只有确认一致后，MyDSH 才会发送认证信息。</p>
      <code className="connections-fingerprint">{challenge?.fingerprint}</code>
      <p>
        目标：{target?.name} · {target?.host}:{target?.port}
      </p>
    </Modal>
  )
}

function useSshWorkspaceTabsBridge(controller: ReturnType<typeof useSshWorkspaceController>) {
  const publishSshGroup = useWorkspaceTabs()?.publishSshGroup
  const latestActionsRef = useRef({
    select: controller.selectTerminal,
    close: controller.closeTerminalAction,
    openNew: controller.openNewTerminalForHost,
    cancel: controller.cancelPending,
  })
  latestActionsRef.current = {
    select: controller.selectTerminal,
    close: controller.closeTerminalAction,
    openNew: controller.openNewTerminalForHost,
    cancel: controller.cancelPending,
  }

  useEffect(() => {
    if (!publishSshGroup) return
    const activity = {
      connecting: controller.isConnecting,
      target: controller.connectingTarget,
      testOnly: controller.connectingTestOnly,
      onCancel: () => latestActionsRef.current.cancel(),
    }

    publishSshGroup({
      activeId: controller.activeTerminalId,
      busy: controller.busy,
      tabs: controller.state.terminals.map(terminal => {
        const address = formatTerminalAddress(terminal, controller.state.connections)
        const stateText = terminal.status === 'connected' ? '已连接' : '已断开'
        return {
          id: terminal.id,
          title: terminal.name,
          description: `${address} · ${stateText}`,
        }
      }),
      select: id => latestActionsRef.current.select(id),
      close: id => latestActionsRef.current.close(id),
      render: (id, visible, focused) => {
        const terminal = controller.state.terminals.find(item => item.id === id)
        if (!terminal) return null
        const profile = controller.state.connections.find(item => item.id === terminal.connectionId)
        return (
          <SshShellPanel
            terminal={terminal}
            address={formatTerminalAddress(terminal, controller.state.connections)}
            agentAccess={profile?.agentAccess}
            activity={activity}
            visible={visible}
            focused={focused}
            canNew={!controller.busy && profile !== undefined && !profile.disabled}
            onHome={() => latestActionsRef.current.select(null)}
            onNew={() => latestActionsRef.current.openNew(terminal.connectionId)}
            onStatus={controller.handleTerminalStatus}
            onError={controller.reportError}
          />
        )
      },
    })
  }, [
    controller.activeTerminalId,
    controller.busy,
    controller.connectingTarget,
    controller.connectingTestOnly,
    controller.handleTerminalStatus,
    controller.isConnecting,
    controller.reportError,
    controller.state,
    publishSshGroup,
  ])

  useEffect(() => () => publishSshGroup?.(null), [publishSshGroup])
}

function ServerWorkspace() {
  const [modal, modalContext] = Modal.useModal()
  const controller = useSshWorkspaceController(modal)
  useSshWorkspaceTabsBridge(controller)

  const showFloatingBanner =
    controller.workspace.activeView === 'connections' && controller.editing === null

  return (
    <section className="connections-workspace" aria-label="服务器连接" data-connections-workspace>
      {modalContext}
      {showFloatingBanner && controller.error && (
        <AppAlert
          tone="error"
          title="连接操作未完成"
          floating
          dismissAfterMs={8_000}
          onClose={controller.clearError}
        >
          {controller.error}
        </AppAlert>
      )}
      {showFloatingBanner && !controller.error && controller.notice && (
        <AppAlert
          tone="success"
          title={controller.notice}
          floating
          dismissAfterMs={4_500}
          onClose={controller.clearNotice}
        />
      )}
      <ConnectionsSidebarContent group="servers">
        <SshHostList
          connections={controller.state.connections}
          selectedId={controller.selectedId}
          connectingId={controller.connectingTarget?.id ?? null}
          terminals={controller.state.terminals}
          supported={controller.state.supported}
          loaded={controller.loaded}
          busy={controller.busy}
          onAdd={() => controller.openEditor('new')}
          onRefresh={controller.refreshList}
          onConnect={controller.openHost}
          onAction={controller.handleHostAction}
        />
      </ConnectionsSidebarContent>
      <SshRecentConnections
        profiles={controller.recentProfiles}
        terminals={controller.state.terminals}
        activity={{
          connecting: controller.isConnecting,
          target: controller.connectingTarget,
          testOnly: controller.connectingTestOnly,
          onCancel: controller.cancelPending,
        }}
        busy={controller.busy}
        loaded={controller.loaded}
        supported={controller.state.supported}
        hasHosts={controller.state.connections.length > 0}
        onConnect={controller.openHost}
        onAdd={() => controller.openEditor('new')}
        onExpand={
          controller.workspace.navigationCollapsed
            ? () => controller.workspaceStore.toggleNavigation()
            : undefined
        }
      />
      <SshConnectionDialog
        editing={controller.editing}
        busy={controller.busy}
        error={controller.error}
        form={controller.form}
        formTab={controller.formTab}
        agentAccess={controller.agentAccess}
        projects={controller.workspace.projects}
        onTabChange={controller.setFormTab}
        onAgentAccessChange={controller.setAgentAccess}
        onSave={controller.submitDialog}
        onCancel={controller.closeEditor}
      />
      <HostFingerprintModal
        challenge={controller.hostChallenge}
        target={controller.confirmationTarget}
        busy={controller.busy}
        onConfirm={controller.confirmHostFingerprint}
        onCancel={controller.cancelChallenge}
      />
    </section>
  )
}
