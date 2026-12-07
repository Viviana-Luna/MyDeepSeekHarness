// @vitest-environment jsdom

/**
 * 验证 ACP 流式改代码期间的前端性能隔离：
 * - 高频 `item-delta` / `item-upsert` / 重复目录 `session` 不触发侧栏与顶层 `useAcp()` 重渲染；
 * - 隐藏 ACP 标签页暂停订阅，切回可见后立刻同步最新内容；
 * - `AcpMessageList` 默认折叠工具 diff、上滚立即解除吸底且不回拉，并在滚动期标记 `data-scrolling`；
 * - `extractThinkingPreview` 端扫准确且保留长行，不破坏扫光动画校验；
 * - `SourceControlProvider` 的 `gitSummary` 静默刷新不触发 `useOptionalSourceControlTabs()` 重渲染。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AcpMessageList } from '../src/renderer/src/features/acp/AcpMessageList.tsx'
import {
  AcpProvider,
  AcpSessionPane,
  useAcp,
  useOptionalAcpLiveSessionsMeta,
} from './helpers/acp-perf-exports.ts'
import type {
  AcpSessionEvent,
  AcpSessionSummary,
  AcpTimelineItem,
} from '../src/renderer/src/features/acp/acp-types.ts'
import { extractThinkingPreview } from '../src/renderer/src/features/conversation/tool-summary.ts'
import {
  SourceControlProvider,
  useOptionalSourceControlTabs,
  useSourceControl,
} from '../src/renderer/src/features/source-control/SourceControlProvider.tsx'
import { WorkspaceTabsProvider } from '../src/renderer/src/features/workspace-tabs/WorkspaceTabsProvider.tsx'
import { ProjectSessionNavigation } from '../src/renderer/src/pages/workspace/components/leftpanel/chat-leftpanel/index.tsx'
import { PROJECT_SESSION_ORDER_STORAGE_KEY } from '../src/renderer/src/pages/workspace/components/leftpanel/chat-leftpanel/project-session-order.ts'

const mocks = vi.hoisted(() => ({
  call: vi.fn(),
  follow: vi.fn(),
  callProject: vi.fn(),
  gitChangedHandlers: new Set<() => void>(),
  eventHandlers: new Map<string, (value: unknown) => void>(),
}))

const PROJECT = {
  id: 'ws-perf',
  source: 'workspace' as const,
  workspaceId: 'ws-perf',
  projectAccessId: 'access-perf',
  name: 'MyDSH',
  cwd: 'E:\\Projects\\MyDeepSeekHarness',
  displayPath: 'E:\\Projects\\MyDeepSeekHarness',
  sessionCount: 0,
  lastActivity: 1_000,
  sessionIds: [],
}

const SNAPSHOT = {
  activeView: 'acp',
  navigationView: 'conversation',
  initialized: true,
  loadingSessions: false,
  hostStatus: { kind: 'ready' },
  projects: [PROJECT],
  selectedProjectId: PROJECT.id,
  selectedSessionId: null as string | null,
  newSessionProjectId: null as string | null,
  conversationWidth: null as number | null,
  composerHeight: 112,
  sessions: [],
  sessionModels: [],
  openedSessionIds: [],
  unreadSessionIds: [],
  pinnedSessionIds: [],
  archivingSessionIds: [],
  sessionArchiveCapability: 'available' as const,
  workspaceCapability: 'available' as const,
}

const STORE = {
  selectedProject: () => PROJECT,
  setView: vi.fn(),
  setConversationWidth: vi.fn(),
  resizeComposer: vi.fn(),
  resetComposerHeight: vi.fn(),
  callProject: mocks.callProject,
}

vi.mock('../src/renderer/src/plugins/sdk.ts', () => ({
  callRemote: mocks.call,
  followRemote: mocks.follow,
}))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceSnapshot: () => SNAPSHOT,
  useWorkspaceStore: () => STORE,
}))

const SESSION_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SESSION_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

function readSidebarSessionTitles(): (string | null)[] {
  return [...document.querySelectorAll('.session-row strong')].map(node => node.textContent)
}

function makeSummary(
  id: string,
  title: string,
  status: AcpSessionSummary['status'],
): AcpSessionSummary {
  return {
    id,
    remoteSessionId: `remote-${id}`,
    profileId: 'builtin-antigravity',
    profileName: 'Antigravity',
    projectId: PROJECT.id,
    workspaceId: PROJECT.id,
    cwd: PROJECT.cwd,
    title,
    status,
    enabledDomains: ['database'],
    currentModelId: 'gemini-pro',
    availableModels: [{ id: 'gemini-pro', name: 'Gemini Pro', description: null }],
    currentThoughtLevelId: null,
    availableThoughtLevels: [],
    currentModeId: 'default',
    availableModes: [{ id: 'default', name: 'Default', description: null }],
    turbo: false,
    usage: {
      contextUsed: 1000,
      contextSize: 32000,
      inputTokens: 800,
      outputTokens: 200,
      cachedReadTokens: null,
      totalTokens: 1000,
      costAmount: 0.01,
      costCurrency: 'USD',
    },
    error: null,
    updatedAt: 2_000,
  }
}

beforeEach(() => {
  mocks.call.mockReset()
  mocks.follow.mockReset()
  mocks.callProject.mockReset()
  mocks.gitChangedHandlers.clear()
  mocks.eventHandlers.clear()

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
            defaultDomains: ['database'],
            disabled: false,
          },
        ],
        probes: [
          {
            profileId: 'builtin-antigravity',
            available: true,
            executablePath: '/usr/local/bin/agy',
            agentName: 'Antigravity',
            agentVersion: '1.0.0',
            protocolVersion: 1,
            supportsLoad: true,
            supportsList: true,
            authMethods: [],
            error: null,
            checkedAt: 1,
          },
        ],
        catalogs: [],
        history: [],
        sessions: [
          makeSummary(SESSION_A, '会话 A', 'running'),
          makeSummary(SESSION_B, '会话 B', 'running'),
        ],
      }
    }
    if (endpoint === 'mydshAcp/listSessions') return []
    return {}
  })

  mocks.follow.mockImplementation(
    (_endpoint: string, args: { sessionId: string }, onEvent: (v: unknown) => void) => {
      mocks.eventHandlers.set(args.sessionId, onEvent)
      return () => {
        mocks.eventHandlers.delete(args.sessionId)
      }
    },
  )
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('ACP 性能与滚动隔离回归测试', () => {
  it('流式增量与工具更新不触发侧栏元数据与顶层 useAcp() 重复渲染，且隐藏标签页暂停更新', async () => {
    const rafQueue: FrameRequestCallback[] = []
    const origRaf = window.requestAnimationFrame
    const origCancelRaf = window.cancelAnimationFrame
    window.requestAnimationFrame = callback => {
      rafQueue.push(callback)
      return rafQueue.length
    }
    window.cancelAnimationFrame = () => undefined

    const contextRenders = vi.fn()
    const metaRenders = vi.fn()
    let selectSession: ((id: string | null) => void) | null = null

    function ContextObserver() {
      const acp = useAcp()
      selectSession = acp.selectSession
      contextRenders()
      return null
    }
    function MetaObserver() {
      const list = useOptionalAcpLiveSessionsMeta()
      metaRenders(list.length)
      return <div data-testid="meta-count">{list.length}</div>
    }

    try {
      const { rerender } = render(
        <WorkspaceTabsProvider>
          <AcpProvider>
            <ContextObserver />
            <MetaObserver />
            <AcpSessionPane sessionId={SESSION_A} visible />
            <AcpSessionPane sessionId={SESSION_B} visible={false} />
          </AcpProvider>
        </WorkspaceTabsProvider>,
      )

      await waitFor(() => {
        expect(mocks.eventHandlers.has(SESSION_A)).toBe(true)
        expect(mocks.eventHandlers.has(SESSION_B)).toBe(true)
      })

      // 聚焦活动会话 A 后记录基线渲染次数
      act(() => {
        selectSession?.(SESSION_A)
      })
      const baseContextRenders = contextRenders.mock.calls.length
      const baseMetaRenders = metaRenders.mock.calls.length

      // 向聚焦会话 A 推送高频 delta、tool upsert 与仅更新用量的 session 事件
      act(() => {
        const emitA = mocks.eventHandlers.get(SESSION_A)!
        emitA({
          type: 'item-upsert',
          item: { kind: 'assistant', id: 'asst-a', text: '第一段', streaming: true, createdAt: 1 },
        } satisfies AcpSessionEvent)
        emitA({ type: 'item-delta', id: 'asst-a', kind: 'assistant', delta: '，继续流式输出' })
        emitA({
          type: 'session',
          session: {
            ...makeSummary(SESSION_A, '会话 A', 'running'),
            updatedAt: 9_999,
            usage: {
              contextUsed: 2048,
              contextSize: 32000,
              inputTokens: 1500,
              outputTokens: 548,
              cachedReadTokens: null,
              totalTokens: 2048,
              costAmount: 0.02,
              costCurrency: 'USD',
            },
          },
        } satisfies AcpSessionEvent)
        while (rafQueue.length > 0) rafQueue.shift()!(16)
      })

      // 可见会话 A 正常展示合并后的文本，且顶层 useAcp() 与侧栏轻量元数据均保持零重渲染
      expect(screen.getByText('第一段，继续流式输出')).toBeTruthy()
      expect(contextRenders.mock.calls.length).toBe(baseContextRenders)
      expect(metaRenders.mock.calls.length).toBe(baseMetaRenders)

      // 隐藏会话 B 推送首条事件后仅在未读态翻转时刷新一次元数据，后续流式增量零渲染且不更新隐藏 DOM
      act(() => {
        const emitB = mocks.eventHandlers.get(SESSION_B)!
        emitB({
          type: 'item-upsert',
          item: {
            kind: 'assistant',
            id: 'asst-b',
            text: '隐藏会话新输出',
            streaming: true,
            createdAt: 1,
          },
        } satisfies AcpSessionEvent)
        while (rafQueue.length > 0) rafQueue.shift()!(16)
      })
      const metaAfterUnread = metaRenders.mock.calls.length
      act(() => {
        const emitB = mocks.eventHandlers.get(SESSION_B)!
        emitB({ type: 'item-delta', id: 'asst-b', kind: 'assistant', delta: '（后台追加）' })
        while (rafQueue.length > 0) rafQueue.shift()!(32)
      })
      expect(screen.queryByText('隐藏会话新输出（后台追加）')).toBeNull()
      expect(contextRenders.mock.calls.length).toBe(baseContextRenders)
      expect(metaRenders.mock.calls.length).toBe(metaAfterUnread)

      // 切换会话 B 为可见时，立刻同步最新快照
      rerender(
        <WorkspaceTabsProvider>
          <AcpProvider>
            <ContextObserver />
            <MetaObserver />
            <AcpSessionPane sessionId={SESSION_A} visible={false} />
            <AcpSessionPane sessionId={SESSION_B} visible />
          </AcpProvider>
        </WorkspaceTabsProvider>,
      )
      expect(screen.getByText('隐藏会话新输出（后台追加）')).toBeTruthy()
    } finally {
      window.requestAnimationFrame = origRaf
      window.cancelAnimationFrame = origCancelRaf
    }
  })

  it('AcpMessageList 默认折叠 diff 工具卡、上滚解除吸底不回拉并标记滚动态', () => {
    vi.useFakeTimers()
    const baseItems: AcpTimelineItem[] = [
      { kind: 'user', id: 'u1', text: '重构这段代码', createdAt: 1 },
      { kind: 'assistant', id: 'a0', text: '上一轮已完成回答', streaming: false, createdAt: 1 },
      {
        kind: 'tool',
        id: 't1',
        toolCallId: 'tc-1',
        toolName: 'edit_file',
        title: '编辑 App.tsx',
        toolKind: 'edit',
        status: 'completed',
        inputPreview: null,
        outputText: 'ok',
        diffs: [{ path: 'src/App.tsx', oldText: 'old()', newText: 'new()' }],
        updatedAt: 2,
      },
      { kind: 'assistant', id: 'a1', text: '初始输出', streaming: true, createdAt: 3 },
    ]

    const { rerender } = render(
      <AcpMessageList items={baseItems} projectCwd={PROJECT.cwd} running visible />,
    )

    // 工具 diff 卡片默认折叠，不直接渲染内联 diff 块，摘要附带变更计数
    const toolDetails = document.querySelector<HTMLDetailsElement>('[data-tool-disclosure="true"]')
    expect(toolDetails?.open).toBe(false)
    expect(screen.queryByText('new()')).toBeNull()
    expect(toolDetails?.textContent).toContain('1 处变更')

    // 仅已落定的助手正文与完成工具行带有离屏优化属性；用户气泡不设 settled 以避免裁切外扩阴影
    expect(document.querySelector('[data-message-status="settled"]')?.textContent).toContain(
      '上一轮已完成回答',
    )
    expect(
      screen.getByText('重构这段代码').closest('li')?.getAttribute('data-message-status'),
    ).toBeNull()
    expect(document.querySelector('[data-row-status="settled"]')).toBeTruthy()

    const scroller = screen.getByRole('log', { name: 'ACP 会话对话' })
    Object.defineProperty(scroller, 'clientHeight', { value: 400, configurable: true })
    Object.defineProperty(scroller, 'scrollHeight', { value: 2_000, configurable: true })
    scroller.scrollTop = 1_600

    // 向上滚动滚轮立即脱离吸底并显示「回到最新」按钮
    fireEvent.wheel(scroller, { deltaY: -100 })
    expect(scroller.getAttribute('data-following-latest')).toBe('false')
    expect(screen.getByRole('button', { name: '回到最新' })).toBeTruthy()

    // 模拟真实向上滚动事件：写入 data-scrolling="true" 并在静止后清除
    scroller.scrollTop = 1_200
    fireEvent.scroll(scroller)
    expect(scroller.dataset.scrolling).toBe('true')

    // 后续流式追加不会把 scrollTop 拉回底部，且按钮变为「有新内容，回到最新」
    rerender(
      <AcpMessageList
        items={[
          ...baseItems.slice(0, 3),
          {
            kind: 'assistant',
            id: 'a1',
            text: '初始输出，继续追加一段长文本',
            streaming: true,
            createdAt: 3,
          },
        ]}
        projectCwd={PROJECT.cwd}
        running
        visible
      />,
    )
    expect(scroller.scrollTop).toBe(1_200)
    expect(screen.getByRole('button', { name: '有新内容，回到最新' })).toBeTruthy()

    // 静止超过 160ms 后自动清除滚动态标记
    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect(scroller.dataset.scrolling).toBeUndefined()

    // 点击「有新内容，回到最新」重新吸底
    fireEvent.click(screen.getByRole('button', { name: '有新内容，回到最新' }))
    expect(scroller.scrollTop).toBe(2_000)
    expect(scroller.getAttribute('data-following-latest')).toBe('true')
  })

  it('extractThinkingPreview 正确提取首尾非空行并保留超长单行文本', () => {
    const longLine = `**分析细节**：${'这是一段很长的实时思考过程用于验证扫光宽度不被截断'.repeat(6)}`
    const content = `\n  # 第一步标题  \n\n   \n${longLine}\n  \n`
    expect(extractThinkingPreview(content, false)).toBe('第一步标题')
    const activePreview = extractThinkingPreview(content, true)
    expect(activePreview).toContain('分析细节：')
    expect(activePreview.length).toBeGreaterThan(120)
    expect(extractThinkingPreview('   \n\r\n  ', true)).toBe('')
  })

  it('SourceControlProvider 静默刷新 gitSummary 不触发 useOptionalSourceControlTabs() 重渲染', async () => {
    let summaryCallCount = 0
    mocks.callProject.mockImplementation(async (operation: string) => {
      if (operation === 'gitSummary') {
        summaryCallCount += 1
        return {
          available: true,
          branch: 'main',
          upstream: null,
          ahead: 0,
          behind: 0,
          additions: summaryCallCount,
          deletions: 0,
          statusRevision: `rev-${String(summaryCallCount)}`,
          files: [
            {
              relativePath: 'src/a.ts',
              indexStatus: '.',
              workingTreeStatus: 'M',
              staged: false,
              conflict: false,
              additions: summaryCallCount,
              deletions: 0,
            },
          ],
        }
      }
      if (operation === 'gitGraph') return []
      return {}
    })

    const tabsRenders = vi.fn()
    let triggerRefresh: (() => Promise<void>) | null = null

    function TabsOnlyConsumer() {
      const tabs = useOptionalSourceControlTabs()
      tabsRenders(tabs?.openedDiffs.length ?? 0)
      return <div data-testid="diff-tab-count">{tabs?.openedDiffs.length ?? 0}</div>
    }
    function FullConsumer() {
      const source = useSourceControl()
      triggerRefresh = source.refresh
      return <div data-testid="git-additions">{source.gitSummary?.additions ?? 0}</div>
    }

    render(
      <SourceControlProvider>
        <TabsOnlyConsumer />
        <FullConsumer />
      </SourceControlProvider>,
    )

    await waitFor(() => {
      expect(screen.getByTestId('git-additions').textContent).toBe('1')
    })
    const baselineTabsRenders = tabsRenders.mock.calls.length

    // 触发刷新使 gitSummary 与 gitRevision 更新，但未打开任何 diff 标签
    await act(async () => {
      await triggerRefresh?.()
    })
    await waitFor(() => {
      expect(screen.getByTestId('git-additions').textContent).toBe('2')
    })

    expect(tabsRenders.mock.calls.length).toBe(baselineTabsRenders)
  })

  it('左侧栏支持 ACP 与普通会话统一手动拖拽排序，且打开历史变为活动会话后位置不变', () => {
    window.localStorage.removeItem(PROJECT_SESSION_ORDER_STORAGE_KEY)
    const reorderSession = vi.fn()
    const historyItems = [
      {
        profileId: 'builtin-antigravity',
        remoteSessionId: 'remote-new',
        projectId: PROJECT.id,
        workspaceId: PROJECT.id,
        cwd: PROJECT.cwd,
        title: '较新 ACP',
        source: 'remote' as const,
        updatedAt: 3_000,
      },
      {
        profileId: 'builtin-antigravity',
        remoteSessionId: 'remote-old',
        projectId: PROJECT.id,
        workspaceId: PROJECT.id,
        cwd: PROJECT.cwd,
        title: '较旧 ACP',
        source: 'remote' as const,
        updatedAt: 1_000,
      },
    ]
    const nativeSessions = [
      {
        sessionId: 'native-mid',
        title: '原生会话',
        cwd: PROJECT.cwd,
        updatedAt: 2_000,
        running: false,
        blank: false,
      },
    ]
    const projectWithNative = { ...PROJECT, sessionIds: ['native-mid'], sessionCount: 1 }

    const { rerender } = render(
      <ProjectSessionNavigation
        projects={[projectWithNative]}
        sessions={nativeSessions}
        selectedProjectId={PROJECT.id}
        selectedSessionId={null}
        initialized
        loadingSessions={false}
        acpEnabled
        acpLiveSessions={[]}
        acpHistory={historyItems}
        onSelectSession={() => undefined}
        onReorderSession={reorderSession}
      />,
    )

    expect(readSidebarSessionTitles()).toEqual(['较新 ACP', '原生会话', '较旧 ACP'])

    const oldRow = document.querySelector<HTMLElement>(
      '[data-acp-entry="history:builtin-antigravity:remote-old"]',
    )!
    const newRow = document.querySelector<HTMLElement>(
      '[data-acp-entry="history:builtin-antigravity:remote-new"]',
    )!
    expect(oldRow.getAttribute('draggable')).toBe('true')
    Object.defineProperty(newRow, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ top: 0, bottom: 34, height: 34, left: 0, right: 200, width: 200 }),
    })

    const dataTransfer = { effectAllowed: '', dropEffect: '', setData: vi.fn() }
    fireEvent.dragStart(oldRow, { dataTransfer })
    fireEvent.dragOver(newRow, { dataTransfer, clientY: 4 })
    expect(newRow.classList.contains('is-drop-before')).toBe(true)
    fireEvent.drop(newRow, { dataTransfer, clientY: 4 })
    expect(readSidebarSessionTitles()).toEqual(['较旧 ACP', '较新 ACP', '原生会话'])

    // 较旧 ACP 被点击恢复为活动会话后，顺序仍固定在用户拖放的位置
    rerender(
      <ProjectSessionNavigation
        projects={[projectWithNative]}
        sessions={nativeSessions}
        selectedProjectId={PROJECT.id}
        selectedSessionId={null}
        initialized
        loadingSessions={false}
        acpEnabled
        acpLiveSessions={[
          {
            id: SESSION_A,
            remoteSessionId: 'remote-old',
            profileId: 'builtin-antigravity',
            profileName: 'Antigravity',
            projectId: PROJECT.id,
            cwd: PROJECT.cwd,
            title: '较旧 ACP',
            status: 'idle',
            running: false,
            unread: false,
            updatedAt: 1_000,
          },
        ]}
        acpHistory={historyItems}
        onSelectSession={() => undefined}
        onReorderSession={reorderSession}
      />,
    )
    expect(readSidebarSessionTitles()).toEqual(['较旧 ACP', '较新 ACP', '原生会话'])

    // 原生会话也可直接拖到 ACP 会话前面并同步触发 onReorderSession
    const nativeRow = document.querySelector<HTMLElement>(
      '.session-row-shell[data-session-id="native-mid"]',
    )!
    const liveOldRow = document.querySelector<HTMLElement>(`[data-acp-entry="live:${SESSION_A}"]`)!
    Object.defineProperty(liveOldRow, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ top: 0, bottom: 34, height: 34, left: 0, right: 200, width: 200 }),
    })
    fireEvent.dragStart(nativeRow, { dataTransfer })
    fireEvent.dragOver(liveOldRow, { dataTransfer, clientY: 4 })
    fireEvent.drop(liveOldRow, { dataTransfer, clientY: 4 })
    expect(readSidebarSessionTitles()).toEqual(['原生会话', '较旧 ACP', '较新 ACP'])
    expect(reorderSession).toHaveBeenCalledWith(PROJECT.id, 'native-mid', undefined)

    window.localStorage.removeItem(PROJECT_SESSION_ORDER_STORAGE_KEY)
  })
})
