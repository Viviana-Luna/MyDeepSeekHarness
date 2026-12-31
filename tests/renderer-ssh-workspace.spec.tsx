// @vitest-environment jsdom
/**
 * SSH 主机导航、表单与多终端标签工作区单元测试（运行在 Vitest jsdom 环境）：
 * 覆盖主机列表搜索、最近连接首页、新增/编辑/删除表单、跨主机与同主机多标签管理、
 * 视图保活与切回、取消与卸载中止、首次指纹信任以及连接失败/迟到回包竞态防护。
 * 每次用例结束后回收 DOM、本地存储和全局视口替身。
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SshConnectResult, SshTerminal } from '../packages/connections/ssh/types.d.ts'
import {
  ConnectionsProvider,
  ConnectionsSidebar,
} from '../src/renderer/src/features/connections/ConnectionsProvider.tsx'
import { ConnectionsWorkspace } from '../src/renderer/src/features/connections/ConnectionsWorkspace.tsx'
import {
  WorkspaceTabsProvider,
  useWorkspaceTabs,
} from '../src/renderer/src/features/workspace-tabs/WorkspaceTabsProvider.tsx'
import {
  buildSshProfile,
  createSshBackendHarness,
  fillBasicSshConnectionForm,
  installSshViewportStubs,
} from './renderer-ssh-fixtures.ts'

const sshBridge = vi.hoisted(() => ({
  call: vi.fn(),
  snapshot: {
    activeView: 'connections',
    projects: [],
    selectedProjectId: null,
    navigationCollapsed: false,
  } as Record<string, unknown>,
  toggleNavigation: vi.fn(),
  setView: vi.fn(),
}))

vi.mock('../src/renderer/src/plugins/sdk.ts', () => ({
  callRemote: sshBridge.call,
  useWorkspaceSnapshot: () => sshBridge.snapshot,
  useWorkspaceStore: () => ({
    toggleNavigation: sshBridge.toggleNavigation,
    setView: sshBridge.setView,
  }),
}))

vi.mock('../src/renderer/src/features/connections/DatabaseWorkspace.tsx', () => ({
  DatabaseWorkspace: () => <div>数据库工作区</div>,
}))

vi.mock('../src/renderer/src/features/connections/SshTerminal.tsx', () => ({
  SshTerminal: ({
    terminal,
    active,
    focusOnActivate,
  }: {
    terminal: SshTerminal
    active: boolean
    focusOnActivate: boolean
  }) => (
    <div
      id={`ssh-terminal-panel-${terminal.id}`}
      role="tabpanel"
      aria-labelledby={`ssh-terminal-tab-${terminal.id}`}
      data-ssh-terminal={terminal.id}
      data-focus={String(focusOnActivate)}
      hidden={!active}
    >
      {terminal.name} 的终端
    </div>
  ),
}))

let backend: ReturnType<typeof createSshBackendHarness>

function SshTabsShell({ visible }: { readonly visible: boolean }) {
  const sshGroup = useWorkspaceTabs()?.sshGroup
  const isInConnections = visible && sshBridge.snapshot.activeView === 'connections'
  const activeId = isInConnections ? sshGroup?.activeId : null

  return (
    <>
      <button type="button" aria-label="SSH" onClick={() => sshGroup?.select(null)}>
        SSH
      </button>
      <div role="tablist" aria-label="工作标签">
        {sshGroup?.tabs.map(tab => (
          <div key={tab.id}>
            <button
              id={`ssh-terminal-tab-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={activeId === tab.id}
              onClick={() => sshGroup.select(tab.id)}
            >
              {tab.title}
            </button>
            <button
              type="button"
              aria-label={`关闭 SSH 终端 ${tab.title}`}
              disabled={sshGroup.busy}
              onClick={() => sshGroup.close(tab.id)}
            >
              关闭
            </button>
          </div>
        ))}
      </div>
      <div hidden={Boolean(activeId) || !visible}>
        <ConnectionsWorkspace />
      </div>
      {sshGroup?.tabs.map(tab => (
        <div key={tab.id} hidden={activeId !== tab.id}>
          {sshGroup.render(tab.id, activeId === tab.id, activeId === tab.id)}
        </div>
      ))}
    </>
  )
}

function buildSshWorkspaceTree(visibility: 'foreground' | 'hidden' = 'foreground') {
  return (
    <WorkspaceTabsProvider>
      <ConnectionsProvider>
        <ConnectionsSidebar />
        <SshTabsShell visible={visibility === 'foreground'} />
      </ConnectionsProvider>
    </WorkspaceTabsProvider>
  )
}

function findHostCard(name: string): HTMLElement {
  return within(screen.getByRole('region', { name: '全部主机' })).getByRole('button', {
    name: `连接 ${name}`,
  })
}

async function connectToHost(name: string) {
  fireEvent.click(findHostCard(name))
  await waitFor(() => {
    expect(
      screen.getByRole('tab', { name: new RegExp(name, 'u') }).getAttribute('aria-selected'),
    ).toBe('true')
  })
}

async function openCreateSshDialog() {
  await screen.findByRole('region', { name: '全部主机' })
  fireEvent.click(screen.getByRole('button', { name: '新增 SSH 连接' }))
  return within(await screen.findByRole('dialog', { name: '新增 SSH 连接' }))
}

beforeEach(() => {
  sshBridge.snapshot = {
    activeView: 'connections',
    projects: [],
    selectedProjectId: null,
    navigationCollapsed: false,
  }
  sshBridge.toggleNavigation.mockReset()
  sshBridge.setView.mockReset()
  backend = createSshBackendHarness([buildSshProfile('a'), buildSshProfile('b')])
  sshBridge.call.mockReset().mockImplementation(backend.handleRemoteCall)
  window.localStorage.clear()
  installSshViewportStubs()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.localStorage.clear()
})

describe('SSH 主机与终端工作区', () => {
  it('左栏收起时，最近连接首页提供展开主机列表入口', async () => {
    sshBridge.snapshot.navigationCollapsed = true
    render(buildSshWorkspaceTree())
    await screen.findByRole('region', { name: '全部主机' })
    expect(screen.getByRole('region', { name: '最近连接' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '展开主机列表' }))
    expect(sshBridge.toggleNavigation).toHaveBeenCalledOnce()
  })

  it('展示主机与最近连接列表，本地搜索不触发远程查询且支持空匹配提示', async () => {
    window.localStorage.setItem('mydsh.ssh.recent.v1', JSON.stringify(['b', 'missing']))
    render(buildSshWorkspaceTree())
    await screen.findByRole('region', { name: '全部主机' })

    const nav = screen.getByLabelText('SSH 导航')
    const toolbar = within(nav).getByRole('toolbar', { name: 'SSH 主机操作' })
    expect(within(toolbar).getByRole('search')).toBeTruthy()
    expect(
      within(toolbar)
        .getAllByRole('button')
        .map(btn => btn.getAttribute('aria-label')),
    ).toEqual(['新增 SSH 连接', '刷新连接列表'])
    expect(nav.querySelector('.ssh-host-card')).not.toBeNull()
    expect(within(nav).queryByRole('region', { name: '最近连接' })).toBeNull()

    const recentRegion = within(screen.getByRole('region', { name: '最近连接' }))
    expect(recentRegion.getByRole('button', { name: '连接 服务器 b' })).toBeTruthy()

    const callsBeforeSearch = sshBridge.call.mock.calls.length
    fireEvent.change(screen.getByLabelText('搜索 SSH 主机'), { target: { value: 'a.example' } })
    expect(findHostCard('服务器 a')).toBeTruthy()
    expect(within(nav).queryByRole('button', { name: '连接 服务器 b' })).toBeNull()
    expect(recentRegion.getByRole('button', { name: '连接 服务器 b' })).toBeTruthy()
    expect(sshBridge.call).toHaveBeenCalledTimes(callsBeforeSearch)

    fireEvent.change(screen.getByLabelText('搜索 SSH 主机'), { target: { value: '不存在' } })
    expect(screen.getByText('没有匹配的主机，请尝试其他名称或地址。')).toBeTruthy()
  })

  it('新增表单校验必填字段后提交完整连接配置', async () => {
    sshBridge.call.mockImplementation((method: string, args: Record<string, unknown>) =>
      method === 'mydshSsh/save'
        ? Promise.resolve(buildSshProfile('new'))
        : backend.handleRemoteCall(method, args),
    )

    render(buildSshWorkspaceTree())
    const dialog = await openCreateSshDialog()
    expect(dialog.getByRole('group', { name: '连接信息' })).toBeTruthy()
    expect(dialog.getByRole('group', { name: '登录认证' })).toBeTruthy()
    expect(dialog.getByRole('group', { name: '其他设置' })).toBeTruthy()
    expect(screen.queryByText(/仅手动使用/u)).toBeNull()

    fireEvent.click(dialog.getByRole('button', { name: '保存连接' }))
    await dialog.findByText('请输入连接名称')
    expect(sshBridge.call.mock.calls.some(([method]) => method === 'mydshSsh/save')).toBe(false)
    expect(screen.queryByText('[object Object]')).toBeNull()

    fillBasicSshConnectionForm(dialog, {
      name: '新服务器',
      host: 'server.example.test',
      username: 'tester',
      password: '隔离测试密码',
    })
    fireEvent.change(dialog.getByLabelText('环境标签'), { target: { value: '测试' } })
    fireEvent.click(dialog.getByRole('switch', { name: '禁用连接' }))
    fireEvent.click(dialog.getByRole('button', { name: '保存连接' }))

    await waitFor(() => {
      expect(sshBridge.call).toHaveBeenCalledWith(
        'mydshSsh/save',
        {
          request: {
            id: null,
            revision: null,
            name: '新服务器',
            host: 'server.example.test',
            port: 22,
            username: 'tester',
            auth: 'password',
            environment: '测试',
            projectId: null,
            disabled: true,
            agentAccess: {
              enabled: false,
              mode: 'readonly',
              allowSudo: false,
              allowedPaths: [],
            },
            password: '隔离测试密码',
          },
        },
        expect.any(AbortSignal),
      )
    })
  })

  it('保存接口失败时在弹窗内反馈错误并保留已填表单内容', async () => {
    sshBridge.call.mockImplementation((method: string, args: Record<string, unknown>) =>
      method === 'mydshSsh/save'
        ? Promise.reject(new Error('隔离凭据保存失败'))
        : backend.handleRemoteCall(method, args),
    )

    render(buildSshWorkspaceTree())
    const dialog = await openCreateSshDialog()
    fillBasicSshConnectionForm(dialog, {
      name: '新服务器',
      host: 'server.example.test',
      username: 'tester',
      password: '隔离测试密码',
    })
    fireEvent.click(dialog.getByRole('button', { name: '保存连接' }))

    await dialog.findByText('隔离凭据保存失败')
    expect((dialog.getByLabelText('连接名称') as HTMLInputElement).value).toBe('新服务器')
  })

  it('点击主机打开并记录最近连接，返回首页与显隐切换均复用终端，卸载统一关闭', async () => {
    const view = render(buildSshWorkspaceTree())
    await screen.findByRole('region', { name: '全部主机' })
    await connectToHost('服务器 a')

    expect(findHostCard('服务器 a').getAttribute('aria-current')).toBe('true')
    expect(document.querySelector('[data-ssh-terminal="terminal-1"]')?.hasAttribute('hidden')).toBe(
      false,
    )
    expect(screen.queryByText(/未授权 Agent/u)).toBeNull()
    expect(JSON.parse(window.localStorage.getItem('mydsh.ssh.recent.v1')!)).toEqual(['a'])

    fireEvent.click(screen.getByRole('button', { name: '返回最近连接' }))
    expect(document.querySelector('[data-ssh-terminal="terminal-1"]')?.hasAttribute('hidden')).toBe(
      true,
    )
    expect(sshBridge.call.mock.calls.some(([method]) => method === 'mydshSsh/close')).toBe(false)

    fireEvent.click(
      within(screen.getByRole('region', { name: '最近连接' })).getByRole('button', {
        name: '连接 服务器 a',
      }),
    )
    await waitFor(() => {
      expect(screen.getByRole('tab', { name: '服务器 a' }).getAttribute('aria-selected')).toBe(
        'true',
      )
    })
    expect(
      sshBridge.call.mock.calls.filter(([method]) => method === 'mydshSsh/connect'),
    ).toHaveLength(1)

    view.rerender(buildSshWorkspaceTree('hidden'))
    expect(document.querySelector('[data-ssh-terminal="terminal-1"]')?.hasAttribute('hidden')).toBe(
      true,
    )
    view.rerender(buildSshWorkspaceTree('foreground'))
    expect(document.querySelector('[data-ssh-terminal="terminal-1"]')?.hasAttribute('hidden')).toBe(
      false,
    )

    view.unmount()
    expect(sshBridge.call).toHaveBeenCalledWith('mydshSsh/closeAll', {})
  })

  it('跨主机维护多个终端标签，关闭当前标签后回退到剩余活跃标签', async () => {
    render(buildSshWorkspaceTree())
    await screen.findByRole('region', { name: '全部主机' })
    await connectToHost('服务器 a')
    fireEvent.click(screen.getByRole('button', { name: '返回最近连接' }))
    await connectToHost('服务器 b')

    const tabA = screen.getByRole('tab', { name: /服务器 a/u })
    const tabB = screen.getByRole('tab', { name: /服务器 b/u })
    fireEvent.click(tabA)
    expect(tabA.getAttribute('aria-selected')).toBe('true')
    expect(
      document.querySelector('[data-ssh-terminal="terminal-1"]')?.getAttribute('data-focus'),
    ).toBe('true')

    fireEvent.click(tabB)
    fireEvent.click(screen.getByRole('button', { name: '关闭 SSH 终端 服务器 b' }))
    await waitFor(() => expect(screen.queryByRole('tab', { name: /服务器 b/u })).toBeNull())
    expect(tabA.getAttribute('aria-selected')).toBe('true')
    expect(sshBridge.call).toHaveBeenCalledWith(
      'mydshSsh/close',
      { id: 'terminal-2' },
      expect.any(AbortSignal),
    )
  })

  it('支持同一主机开启多个独立终端标签并单独关闭', async () => {
    render(buildSshWorkspaceTree())
    await screen.findByRole('region', { name: '全部主机' })
    await connectToHost('服务器 a')

    fireEvent.click(screen.getByRole('button', { name: '为当前主机新建终端' }))
    await waitFor(() => expect(screen.getAllByRole('tab', { name: /服务器 a/u })).toHaveLength(2))
    expect(document.querySelector('[data-ssh-terminal="terminal-2"]')?.hasAttribute('hidden')).toBe(
      false,
    )

    const closeButtons = screen.getAllByRole('button', { name: '关闭 SSH 终端 服务器 a' })
    expect(closeButtons).toHaveLength(2)
    fireEvent.click(closeButtons[1]!)
    await waitFor(() => expect(screen.getAllByRole('tab', { name: /服务器 a/u })).toHaveLength(1))
    expect(document.querySelector('[data-ssh-terminal="terminal-1"]')?.hasAttribute('hidden')).toBe(
      false,
    )
    expect(
      sshBridge.call.mock.calls.filter(([method]) => method === 'mydshSsh/connect'),
    ).toHaveLength(2)
  })

  it.each(['最近连接', '服务器 b'])('关闭请求返回后保留用户在等待期间切到的 %s', async target => {
    backend.state.connections.push(buildSshProfile('c'))
    render(buildSshWorkspaceTree())
    await screen.findByRole('region', { name: '全部主机' })
    await connectToHost('服务器 a')
    await connectToHost('服务器 b')
    await connectToHost('服务器 c')

    fireEvent.click(screen.getByRole('tab', { name: /服务器 a/u }))
    const closeGate = Promise.withResolvers<void>()
    sshBridge.call.mockImplementation(async (method, args) => {
      if (method === 'mydshSsh/close') await closeGate.promise
      return backend.handleRemoteCall(method, args)
    })

    fireEvent.click(screen.getByRole('button', { name: '关闭 SSH 终端 服务器 a' }))
    const nextSelection =
      target === '最近连接'
        ? screen.getByRole('button', { name: 'SSH' })
        : screen.getByRole('tab', { name: target })
    fireEvent.click(nextSelection)

    await act(async () => closeGate.resolve())
    await waitFor(() => expect(screen.queryByRole('tab', { name: /服务器 a/u })).toBeNull())
    if (target === '最近连接') {
      expect(screen.getByRole('region', { name: target })).toBeTruthy()
    } else {
      expect(nextSelection.getAttribute('aria-selected')).toBe('true')
    }
  })

  it('编辑连接弹窗保持密码留空并支持展开核对指纹与凭据状态', async () => {
    render(buildSshWorkspaceTree())
    await screen.findByRole('region', { name: '全部主机' })

    fireEvent.click(
      within(screen.getByRole('region', { name: '全部主机' })).getByRole('button', {
        name: '服务器 a 的连接操作',
      }),
    )
    fireEvent.click(await screen.findByRole('menuitem', { name: '编辑连接' }))

    const passwordInput = (await screen.findByLabelText(
      '新密码（留空保留原密码）',
    )) as HTMLInputElement
    expect(passwordInput.value).toBe('')

    fireEvent.click(screen.getByText('查看主机指纹与凭据状态'))
    expect(screen.getByText('SHA256:已确认')).toBeTruthy()
    expect(screen.getByText('密码已保存')).toBeTruthy()
  })

  it('支持经主机菜单二次确认后删除指定连接', async () => {
    render(buildSshWorkspaceTree())
    await screen.findByRole('region', { name: '全部主机' })

    fireEvent.click(
      within(screen.getByRole('region', { name: '全部主机' })).getByRole('button', {
        name: '服务器 a 的连接操作',
      }),
    )
    fireEvent.click(await screen.findByRole('menuitem', { name: '删除连接' }))
    await screen.findAllByText('删除“服务器 a”？')
    fireEvent.click(screen.getByRole('button', { name: '删除连接' }))

    await waitFor(() => expect(screen.queryByRole('button', { name: '连接 服务器 a' })).toBeNull())
    expect(sshBridge.call).toHaveBeenCalledWith(
      'mydshSsh/remove',
      { id: 'a', revision: 1 },
      expect.any(AbortSignal),
    )
  })

  it('切至数据库视图时保活 SSH 终端，返回连接视图恢复显示', async () => {
    const view = render(buildSshWorkspaceTree())
    await screen.findByRole('region', { name: '全部主机' })
    await connectToHost('服务器 a')

    sshBridge.snapshot = { ...sshBridge.snapshot, activeView: 'database' }
    view.rerender(buildSshWorkspaceTree())
    expect(document.querySelector('[data-ssh-terminal="terminal-1"]')?.hasAttribute('hidden')).toBe(
      true,
    )

    sshBridge.snapshot = { ...sshBridge.snapshot, activeView: 'connections' }
    view.rerender(buildSshWorkspaceTree())
    expect(document.querySelector('[data-ssh-terminal="terminal-1"]')?.hasAttribute('hidden')).toBe(
      false,
    )
    expect(sshBridge.call.mock.calls.some(([method]) => method === 'mydshSsh/closeAll')).toBe(false)
  })

  it('主区位于浏览器模式时点击左侧 SSH 主机将切回 connections 视图', async () => {
    sshBridge.snapshot = {
      activeView: 'browser',
      navigationView: 'connections',
      projects: [],
      selectedProjectId: null,
      navigationCollapsed: false,
    }
    render(buildSshWorkspaceTree())
    await screen.findByRole('region', { name: '全部主机' })
    fireEvent.click(findHostCard('服务器 a'))
    expect(sshBridge.setView).toHaveBeenCalledWith('connections')
  })

  it('主动取消连接与卸载工作区均会中止进行中的连接请求且不遗留终端', async () => {
    let inflightSignal: AbortSignal | undefined
    sshBridge.call.mockImplementation(
      (method: string, args: Record<string, unknown>, signal: AbortSignal) => {
        if (method !== 'mydshSsh/connect') return backend.handleRemoteCall(method, args)
        inflightSignal = signal
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('连接已取消')), { once: true })
        })
      },
    )

    const view = render(buildSshWorkspaceTree())
    await screen.findByRole('region', { name: '全部主机' })
    fireEvent.click(findHostCard('服务器 a'))

    await screen.findByRole('button', { name: '取消连接' })
    expect(screen.getByText('正在连接 服务器 a')).toBeTruthy()
    expect(document.querySelector('.ssh-connecting-card__address')?.textContent).toBe(
      'tester@a.example.test:22',
    )
    expect(document.querySelector('[data-ssh-host="a"]')?.getAttribute('data-connecting')).toBe(
      'true',
    )

    fireEvent.click(screen.getByRole('button', { name: '取消连接' }))
    await waitFor(() => expect(inflightSignal?.aborted).toBe(true))
    expect(document.querySelector('[data-ssh-terminal]')).toBeNull()
    await screen.findByText('连接已取消')

    fireEvent.click(findHostCard('服务器 b'))
    await waitFor(() => expect(inflightSignal?.aborted).toBe(false))
    view.unmount()
    expect(inflightSignal?.aborted).toBe(true)
    expect(sshBridge.call).toHaveBeenCalledWith('mydshSsh/closeAll', {})
  })

  it('未记录指纹的主机首次连接必须先确认指纹并信任后才建立终端', async () => {
    backend.state.connections[0] = buildSshProfile('a', { fingerprint: null })
    render(buildSshWorkspaceTree())
    await screen.findByRole('region', { name: '全部主机' })

    fireEvent.click(findHostCard('服务器 a'))
    await screen.findByText('确认 SSH 主机指纹')
    expect(screen.getByText(/目标：服务器 a · a\.example\.test:22/u)).toBeTruthy()
    expect(document.querySelector('[data-ssh-terminal]')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '指纹一致，信任并继续' }))
    await waitFor(() => {
      expect(screen.getByRole('tab', { name: /服务器 a/u }).getAttribute('aria-selected')).toBe(
        'true',
      )
    })
    expect(sshBridge.call).toHaveBeenCalledWith(
      'mydshSsh/trustHost',
      { id: 'a', revision: 1, fingerprint: 'SHA256:待确认' },
      expect.any(AbortSignal),
    )
  })

  it('连接失败后保留列表；后台迟到完成的连接不抢占用户已切走的页面', async () => {
    const delayedConnect = Promise.withResolvers<SshConnectResult>()
    let startedSecondConnect = false
    sshBridge.call.mockImplementation((method: string, args: Record<string, unknown>) => {
      if (method === 'mydshSsh/connect' && args.id === 'a') {
        return Promise.reject(new Error('认证失败'))
      }
      if (method === 'mydshSsh/connect' && args.id === 'b') {
        startedSecondConnect = true
        return delayedConnect.promise
      }
      return backend.handleRemoteCall(method, args)
    })

    render(buildSshWorkspaceTree())
    await screen.findByRole('region', { name: '全部主机' })
    fireEvent.click(findHostCard('服务器 a'))
    await screen.findByText('认证失败')
    expect(findHostCard('服务器 a')).toBeTruthy()

    fireEvent.click(findHostCard('服务器 b'))
    await waitFor(() => expect(startedSecondConnect).toBe(true))
    fireEvent.click(screen.getByRole('button', { name: 'SSH' }))

    const lateTerminal: SshTerminal = {
      id: 'late',
      connectionId: 'b',
      name: '服务器 b',
      status: 'connected',
      message: null,
    }
    backend.state.terminals.push(lateTerminal)
    await act(async () => delayedConnect.resolve({ kind: 'terminal', terminal: lateTerminal }))

    await waitFor(() => expect(screen.getByRole('tab', { name: /服务器 b/u })).toBeTruthy())
    expect(screen.getByRole('region', { name: '最近连接' })).toBeTruthy()
    expect(document.querySelector('[data-ssh-terminal="late"]')?.hasAttribute('hidden')).toBe(true)
  })
})
