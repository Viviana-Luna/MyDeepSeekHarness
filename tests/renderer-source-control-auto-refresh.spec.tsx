// @vitest-environment jsdom
/**
 * 源代码管理自动刷新与手动刷新单元测试（运行在 Vitest jsdom 环境）：
 * 校验外部 Git 变更事件静默更新摘要/提交图并回收已提交 Diff、手动刷新按钮触发、
 * 窗口聚焦刷新及节流保护、切入变更视图校准，以及写操作执行期间延后外部事件刷新。
 * 模拟的 `window.dshDesktop` 事件监听器在 `afterEach` 中清理。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  SourceControlProvider,
  useSourceControl,
} from '../src/renderer/src/features/source-control/SourceControlProvider.tsx'
import { SourceControlSections } from '../src/renderer/src/features/source-control/SourceControlSections.tsx'

const workspaceStub = vi.hoisted(() => ({
  snapshot: {
    activeView: 'chat',
    selectedProjectId: 'proj-ui',
    selectedSessionId: null as string | null,
    projects: [{ id: 'proj-ui', cwd: '/repo', projectAccessId: 'proj-access-1' }],
    sessions: [] as Array<{ sessionId: string; cwd: string }>,
    sessionModels: null,
  },
  store: {
    callProject: vi.fn(),
    setView: vi.fn(),
  },
}))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceSnapshot: () => workspaceStub.snapshot,
  useWorkspaceStore: () => workspaceStub.store,
}))

vi.mock('../src/renderer/src/features/source-control/useGitAiFlow.ts', () => ({
  useGitAiFlow: () => ({
    phase: 'normal',
    running: false,
    scope: { staged: false, working: false, untracked: false },
    enter: vi.fn(),
    release: vi.fn(),
  }),
}))

interface SummaryFileSeed {
  readonly relativePath: string
  readonly workingTreeStatus?: string
  readonly staged?: boolean
}

function buildGitSummary(revision: string, files: readonly SummaryFileSeed[] = []) {
  return {
    available: true,
    branch: 'master',
    upstream: 'origin/master',
    ahead: 0,
    behind: 0,
    statusRevision: revision,
    additions: files.length,
    deletions: 0,
    files: files.map(item => ({
      relativePath: item.relativePath,
      indexStatus: item.staged ? 'M' : '.',
      workingTreeStatus: item.workingTreeStatus ?? 'M',
      staged: item.staged ?? false,
      conflict: false,
      additions: 1,
      deletions: 0,
      binary: false,
      workingAdditions: 1,
      workingDeletions: 0,
      workingBinary: false,
      stagedAdditions: 0,
      stagedDeletions: 0,
      stagedBinary: false,
    })),
  }
}

function buildSingleCommitGraph(hash: string, subject: string) {
  return [
    {
      hash,
      shortHash: hash.slice(0, 7),
      parents: [],
      decorations: ['HEAD -> master'],
      author: 'Tester',
      time: 1_700_000_000_000,
      subject,
    },
  ]
}

function SourceControlObserver() {
  const scm = useSourceControl()
  return (
    <div>
      <span data-testid="loading">{String(scm.loading)}</span>
      <span data-testid="revision">{String(scm.gitRevision)}</span>
      <span data-testid="files">
        {scm.gitSummary?.files.map(item => item.relativePath).join(',')}
      </span>
      <span data-testid="head">{scm.gitGraph[0]?.subject ?? ''}</span>
      <span data-testid="diff">{scm.selectedDiff?.relativePath ?? 'none'}</span>
      <span data-testid="error">{scm.error ?? 'none'}</span>
      <button type="button" onClick={() => void scm.openDiff('src/app.ts', 'working')}>
        打开差异
      </button>
      <button type="button" onClick={() => void scm.stageChanges(['src/app.ts'])}>
        执行暂存
      </button>
      <SourceControlSections>
        <div>内容</div>
      </SourceControlSections>
    </div>
  )
}

let emitProjectEvent: ((event: unknown) => void) | null = null

beforeEach(() => {
  emitProjectEvent = null
  workspaceStub.snapshot = {
    activeView: 'chat',
    selectedProjectId: 'proj-ui',
    selectedSessionId: null,
    projects: [{ id: 'proj-ui', cwd: '/repo', projectAccessId: 'proj-access-1' }],
    sessions: [],
    sessionModels: null,
  }
  workspaceStub.store.callProject.mockReset()
  workspaceStub.store.setView.mockReset()
  window.dshDesktop = {
    version: 22,
    projects: {
      list: vi.fn(),
      call: vi.fn(),
      onEvent: vi.fn((listener: (event: unknown) => void) => {
        emitProjectEvent = listener
        return () => {
          if (emitProjectEvent === listener) emitProjectEvent = null
        }
      }),
    },
  } as unknown as NonNullable<Window['dshDesktop']>
})

afterEach(() => {
  cleanup()
  delete window.dshDesktop
  vi.restoreAllMocks()
})

describe('SourceControlProvider 自动刷新与手动刷新入口', () => {
  it('外部 refs 变更事件静默刷新摘要与提交图、清理已消失的 Diff，工具栏按钮支持手动刷新', async () => {
    let summary = buildGitSummary('rev-1', [{ relativePath: 'src/app.ts' }])
    let graph = buildSingleCommitGraph('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '初始提交')

    workspaceStub.store.callProject.mockImplementation(async (operation: string) => {
      if (operation === 'gitSummary') return summary
      if (operation === 'gitGraph') return graph
      if (operation === 'gitDiff') {
        return {
          relativePath: 'src/app.ts',
          mode: 'working',
          patch: '@@ -1 +1 @@\n-old\n+new\n',
          truncated: false,
          presentation: 'text',
        }
      }
      return null
    })

    render(
      <SourceControlProvider>
        <SourceControlObserver />
      </SourceControlProvider>,
    )

    await waitFor(() => expect(screen.getByTestId('files').textContent).toBe('src/app.ts'))
    await waitFor(() => expect(screen.getByTestId('head').textContent).toBe('初始提交'))

    fireEvent.click(screen.getByRole('button', { name: '打开差异' }))
    await waitFor(() => expect(screen.getByTestId('diff').textContent).toBe('src/app.ts'))

    summary = buildGitSummary('rev-2', [])
    graph = buildSingleCommitGraph('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', '外部软件提交')
    act(() => {
      emitProjectEvent?.({
        type: 'git-changed',
        projectId: 'proj-access-1',
        scope: 'refs',
        reason: 'watcher',
        timestamp: Date.now(),
      })
    })

    await waitFor(() => expect(screen.getByTestId('head').textContent).toBe('外部软件提交'))
    expect(screen.getByTestId('files').textContent).toBe('')
    expect(screen.getByTestId('diff').textContent).toBe('none')
    expect(screen.getByTestId('loading').textContent).toBe('false')
    expect(Number(screen.getByTestId('revision').textContent)).toBeGreaterThan(0)

    const priorCalls = workspaceStub.store.callProject.mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: '刷新 Git 状态' }))
    await waitFor(() => {
      expect(workspaceStub.store.callProject.mock.calls.length).toBeGreaterThan(priorCalls)
    })
  })

  it('窗口聚焦按节流自动刷新，切入 changes 视图立即校准，写操作进行期间延后冲刷外部事件', async () => {
    let summary = buildGitSummary('rev-1', [{ relativePath: 'src/app.ts' }])
    const graph = buildSingleCommitGraph('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '初始提交')
    const stageDeferred = Promise.withResolvers<unknown>()

    workspaceStub.store.callProject.mockImplementation((operation: string) => {
      if (operation === 'gitSummary') return Promise.resolve(summary)
      if (operation === 'gitGraph') return Promise.resolve(graph)
      if (operation === 'gitStage') return stageDeferred.promise
      return Promise.resolve(null)
    })

    const view = render(
      <SourceControlProvider>
        <SourceControlObserver />
      </SourceControlProvider>,
    )
    await waitFor(() => expect(screen.getByTestId('files').textContent).toBe('src/app.ts'))

    summary = buildGitSummary('rev-2', [{ relativePath: 'src/focused.ts' }])
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    await waitFor(() => expect(screen.getByTestId('files').textContent).toBe('src/focused.ts'))

    // 短时间内的连续窗口聚焦应被节流吞并，避免重复拉取 Git 摘要。
    const callCountAfterFocus = workspaceStub.store.callProject.mock.calls.length
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(workspaceStub.store.callProject.mock.calls.length).toBe(callCountAfterFocus)

    summary = buildGitSummary('rev-3', [{ relativePath: 'src/view-switch.ts' }])
    workspaceStub.snapshot = { ...workspaceStub.snapshot, activeView: 'changes' }
    view.rerender(
      <SourceControlProvider>
        <SourceControlObserver />
      </SourceControlProvider>,
    )
    await waitFor(() => expect(screen.getByTestId('files').textContent).toBe('src/view-switch.ts'))

    fireEvent.click(screen.getByRole('button', { name: '执行暂存' }))
    const callCountDuringStage = workspaceStub.store.callProject.mock.calls.length

    summary = buildGitSummary('rev-4', [{ relativePath: 'src/after-stage.ts' }])
    act(() => {
      emitProjectEvent?.({
        type: 'git-changed',
        projectId: 'proj-access-1',
        scope: 'working',
        reason: 'watcher',
        timestamp: Date.now(),
      })
    })
    expect(workspaceStub.store.callProject.mock.calls.length).toBe(callCountDuringStage)

    await act(async () => {
      stageDeferred.resolve(
        buildGitSummary('rev-stage', [{ relativePath: 'src/app.ts', staged: true }]),
      )
    })
    await waitFor(() => expect(screen.getByTestId('files').textContent).toBe('src/after-stage.ts'))
  })
})
