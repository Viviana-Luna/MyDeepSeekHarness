// @vitest-environment jsdom

/**
 * 验证 ACP 输入框图片附件交互：
 * - 支持剪贴板直接粘贴截图（含无文件名的 image/png 剪贴板条目）与回形针按钮选图；
 * - 支持缩略图预览与单张移除，以及仅附带图片直接回车建会话并调用 `mydshAcp/prompt`；
 * - 支持在 ACP 用户消息气泡内渲染已发送图片。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AcpProvider } from '../src/renderer/src/features/acp/AcpProvider.tsx'
import { AcpWorkspace } from '../src/renderer/src/features/acp/AcpWorkspace.tsx'
import type {
  AcpSessionEvent,
  AcpSessionSummary,
} from '../src/renderer/src/features/acp/acp-types.ts'
import {
  WorkspaceTabsProvider,
  useWorkspaceTabs,
} from '../src/renderer/src/features/workspace-tabs/WorkspaceTabsProvider.tsx'

const mocks = vi.hoisted(() => ({
  call: vi.fn(),
  follow: vi.fn(),
  onEvent: null as ((value: unknown) => void) | null,
}))

vi.mock('../src/renderer/src/plugins/sdk.ts', () => ({
  callRemote: mocks.call,
  followRemote: mocks.follow,
}))

const MOCK_PROJECT = {
  id: 'ws-1',
  source: 'workspace' as const,
  workspaceId: 'ws-1',
  name: 'MyDSH',
  cwd: 'E:\\Projects\\MyDeepSeekHarness',
  displayPath: 'E:\\Projects\\MyDeepSeekHarness',
  sessionCount: 0,
  lastActivity: 1_000,
  sessionIds: [],
}

const MOCK_SNAPSHOT = {
  activeView: 'acp',
  navigationView: 'conversation',
  initialized: true,
  loadingSessions: false,
  hostStatus: { kind: 'ready' },
  projects: [MOCK_PROJECT],
  selectedProjectId: 'ws-1',
  selectedSessionId: null,
  conversationWidth: null,
  composerHeight: 112,
  sessions: [],
  openedSessionIds: [],
  unreadSessionIds: [],
  pinnedSessionIds: [],
  archivingSessionIds: [],
  sessionArchiveCapability: 'available' as const,
  workspaceCapability: 'available' as const,
}

const MOCK_STORE = {
  selectedProject: () => MOCK_PROJECT,
  setView: vi.fn(),
  setConversationWidth: vi.fn(),
  resizeComposer: vi.fn(),
  resetComposerHeight: vi.fn(),
}

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceSnapshot: () => MOCK_SNAPSHOT,
  useWorkspaceStore: () => MOCK_STORE,
}))

const SESSION_ID = '11111111-1111-4111-8111-111111111111'

const BASE_SESSION: AcpSessionSummary = {
  id: SESSION_ID,
  remoteSessionId: 'remote-1',
  profileId: 'builtin-antigravity',
  profileName: 'Antigravity',
  projectId: 'ws-1',
  workspaceId: 'ws-1',
  cwd: 'E:\\Projects\\MyDeepSeekHarness',
  title: '新 ACP 会话',
  status: 'idle',
  enabledDomains: ['database', 'ssh'],
  currentModelId: 'gemini-pro',
  availableModels: [{ id: 'gemini-pro', name: 'Gemini Pro', description: null }],
  currentModeId: 'default',
  availableModes: [{ id: 'default', name: 'Default', description: null }],
  turbo: false,
  error: null,
  updatedAt: 2_000,
}

function Harness() {
  const tabs = useWorkspaceTabs()
  const activeTab = tabs?.acpGroup?.tabs.find(item => item.id === tabs.acpGroup?.activeId)
  return activeTab && tabs?.acpGroup ? (
    <div>{tabs.acpGroup.render(activeTab.id, true, true)}</div>
  ) : (
    <AcpWorkspace placement="main" visibility="foreground" />
  )
}

beforeEach(() => {
  mocks.call.mockReset()
  mocks.follow.mockReset()
  mocks.onEvent = null
  mocks.call.mockImplementation(async (endpoint: string) => {
    if (endpoint === 'mydshAcp/status') {
      return {
        enabled: true,
        profiles: [
          {
            id: 'builtin-antigravity',
            revision: 1,
            name: 'Antigravity',
            builtin: 'antigravity',
            command: 'agy',
            args: ['acp'],
            sandbox: false,
            defaultDomains: ['database', 'ssh'],
            disabled: false,
          },
        ],
        probes: [],
        catalogs: [],
        history: [],
        sessions: [],
      }
    }
    if (endpoint === 'mydshAcp/listSessions') return []
    if (endpoint === 'mydshAcp/createSession') return { ...BASE_SESSION }
    return true
  })
  mocks.follow.mockImplementation(
    (_endpoint: string, _args: unknown, onItem: (value: unknown) => void) => {
      mocks.onEvent = onItem
      onItem({
        type: 'snapshot',
        snapshot: {
          session: BASE_SESSION,
          timeline: [],
          pendingPermissions: [],
          pendingInteractions: [],
        },
      } satisfies AcpSessionEvent)
      return () => undefined
    },
  )
})

afterEach(() => {
  cleanup()
})

describe('ACP 图片粘贴与附件交互', () => {
  it('支持粘贴无文件名剪贴板截图、回形针选图、移除附件、纯图发送与气泡展示', async () => {
    const sampleAttachment = {
      name: 'pasted-image-1.png',
      mediaType: 'image/png' as const,
      base64: 'iVBORw0KGgo=',
      bytes: 8,
    }
    const pickedAttachment = {
      name: 'picked.webp',
      mediaType: 'image/webp' as const,
      base64: 'UklGRgAA',
      bytes: 6,
    }
    const importImages = vi.fn(async () => [sampleAttachment])
    const chooseImages = vi.fn(async () => [pickedAttachment])
    const previousDesktop = window.dshDesktop
    Object.defineProperty(window, 'dshDesktop', {
      configurable: true,
      writable: true,
      value: { version: 11, attachments: { importImages, chooseImages } },
    })

    try {
      render(
        <WorkspaceTabsProvider>
          <AcpProvider>
            <Harness />
          </AcpProvider>
        </WorkspaceTabsProvider>,
      )

      const textarea = (await screen.findByLabelText('ACP 会话输入框')) as HTMLTextAreaElement
      const clipboardBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      const pastedFile = new File([clipboardBytes], '', { type: 'image/png' })
      Object.defineProperty(pastedFile, 'arrayBuffer', {
        value: async () => clipboardBytes.buffer,
      })

      fireEvent.paste(textarea, {
        clipboardData: { files: [pastedFile], items: [], getData: () => '' },
      })

      await waitFor(() => {
        expect(importImages).toHaveBeenCalledWith([
          expect.objectContaining({ name: 'pasted-image-1.png' }),
        ])
      })
      expect(await screen.findByAltText('pasted-image-1.png')).toBeTruthy()

      fireEvent.click(screen.getByRole('button', { name: '添加内容或命令' }))
      fireEvent.click(screen.getByRole('menuitem', { name: '附加图片' }))
      expect(await screen.findByAltText('picked.webp')).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: '移除附件 pasted-image-1.png' }))
      expect(screen.queryByAltText('pasted-image-1.png')).toBeNull()

      fireEvent.keyDown(textarea, { key: 'Enter' })
      await waitFor(() => {
        expect(mocks.call).toHaveBeenCalledWith('mydshAcp/prompt', {
          sessionId: SESSION_ID,
          text: '',
          images: [pickedAttachment],
        })
      })
      await waitFor(() => {
        expect(mocks.onEvent).not.toBeNull()
      })

      act(() => {
        mocks.onEvent?.({
          type: 'item-upsert',
          item: {
            kind: 'user',
            id: 'user-img-1',
            text: '看看这张截图',
            images: [pickedAttachment],
            createdAt: 10,
          },
        } satisfies AcpSessionEvent)
      })
      expect(await screen.findByAltText('picked.webp')).toBeTruthy()
      expect(screen.getByText('看看这张截图')).toBeTruthy()
    } finally {
      if (previousDesktop === undefined) {
        delete window.dshDesktop
      } else {
        Object.defineProperty(window, 'dshDesktop', {
          configurable: true,
          writable: true,
          value: previousDesktop,
        })
      }
    }
  })
})
