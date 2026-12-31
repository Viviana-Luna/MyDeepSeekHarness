// @vitest-environment jsdom
/**
 * SSH 连接 Agent 权限配置单元测试（运行在 Vitest jsdom 环境）：
 * 校验主机卡片上的 AI 权限徽标显示，以及弹窗「Agent 权限」标签页的档位切换、sudo 开关、
 * POSIX 绝对路径校验拦截与保存载荷归一化。
 * 全局视口替身在 `afterEach` 中通过 `vi.unstubAllGlobals` 回收。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SshStatus } from '../packages/connections/ssh/types.d.ts'
import {
  ConnectionsProvider,
  ConnectionsSidebar,
} from '../src/renderer/src/features/connections/ConnectionsProvider.tsx'
import { ConnectionsWorkspace } from '../src/renderer/src/features/connections/ConnectionsWorkspace.tsx'
import { WorkspaceTabsProvider } from '../src/renderer/src/features/workspace-tabs/WorkspaceTabsProvider.tsx'
import {
  buildSshProfile,
  fillBasicSshConnectionForm,
  installSshViewportStubs,
} from './renderer-ssh-fixtures.ts'

const remoteStub = vi.hoisted(() => ({
  call: vi.fn(),
  snapshot: {
    activeView: 'connections',
    projects: [],
    selectedProjectId: null,
    navigationCollapsed: false,
  },
  toggleNavigation: vi.fn(),
}))

vi.mock('../src/renderer/src/plugins/sdk.ts', () => ({
  callRemote: remoteStub.call,
  useWorkspaceSnapshot: () => remoteStub.snapshot,
  useWorkspaceStore: () => ({ toggleNavigation: remoteStub.toggleNavigation }),
}))

vi.mock('../src/renderer/src/features/connections/DatabaseWorkspace.tsx', () => ({
  DatabaseWorkspace: () => <div>数据库工作区</div>,
}))

vi.mock('../src/renderer/src/features/connections/SshTerminal.tsx', () => ({
  SshTerminal: () => <div>SSH 终端</div>,
}))

let currentStatus: SshStatus

beforeEach(() => {
  installSshViewportStubs()
  currentStatus = {
    supported: true,
    connections: [
      buildSshProfile('a', {
        username: 'ops',
        agentAccess: {
          enabled: true,
          mode: 'standard',
          allowSudo: false,
          allowedPaths: ['/srv/app'],
        },
      }),
    ],
    terminals: [],
  }
  remoteStub.call.mockReset().mockImplementation(async (method: string) => {
    if (method === 'mydshSsh/status') return structuredClone(currentStatus)
    if (method === 'mydshSsh/save') return buildSshProfile('new')
    return true
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('SSH Agent 权限配置', () => {
  it('支持配置开放开关、运维档位、sudo 与路径白名单校验，并在主机卡片展示 AI 徽标', async () => {
    render(
      <WorkspaceTabsProvider>
        <ConnectionsProvider>
          <ConnectionsSidebar />
          <ConnectionsWorkspace />
        </ConnectionsProvider>
      </WorkspaceTabsProvider>,
    )

    await screen.findByRole('region', { name: '全部主机' })
    expect(screen.getByText('AI · 运维')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '新增 SSH 连接' }))
    const dialog = within(await screen.findByRole('dialog'))
    fillBasicSshConnectionForm(dialog, {
      name: '运维新节点',
      host: '10.0.0.12',
      username: 'ops',
      password: 'secret-pass',
    })

    fireEvent.click(dialog.getByRole('tab', { name: 'Agent 权限' }))
    fireEvent.click(dialog.getByRole('switch', { name: '向模型开放此连接' }))
    fireEvent.click(dialog.getByRole('button', { name: /常规运维/u }))
    fireEvent.click(dialog.getByRole('switch', { name: '允许 sudo 提权命令' }))
    fireEvent.click(dialog.getByRole('button', { name: '添加路径' }))

    // 非 POSIX 绝对路径应在前端拦截，禁止提交保存请求。
    fireEvent.change(dialog.getByLabelText('允许访问路径 1'), {
      target: { value: 'relative/path' },
    })
    fireEvent.click(dialog.getByRole('button', { name: '保存连接' }))
    await dialog.findByText(/必须是以 \/ 开头的 POSIX 绝对路径/u)
    expect(remoteStub.call.mock.calls.some(([method]) => method === 'mydshSsh/save')).toBe(false)

    fireEvent.change(dialog.getByLabelText('允许访问路径 1'), { target: { value: '/srv/app/' } })
    fireEvent.click(dialog.getByRole('button', { name: '保存连接' }))
    await waitFor(() => {
      expect(remoteStub.call).toHaveBeenCalledWith(
        'mydshSsh/save',
        {
          request: expect.objectContaining({
            name: '运维新节点',
            agentAccess: {
              enabled: true,
              mode: 'standard',
              allowSudo: true,
              allowedPaths: ['/srv/app'],
            },
          }),
        },
        expect.any(AbortSignal),
      )
    })
  })
})
