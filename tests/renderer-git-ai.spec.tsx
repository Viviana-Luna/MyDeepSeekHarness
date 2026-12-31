/**
 * Git AI 提交左栏组件单元测试（运行在 Vitest jsdom 环境）：
 * 通过真实 GitAiFlowController 驱动 ChangesLeftPanel，校验退出归还焦点并保留手动提交草稿、
 * 混合变更文件的整文件确认门禁以及二次确认后才触发本地提交；测试结束后释放控制器资源。
 */
// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useSyncExternalStore } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  GitAiFlowController,
  type GitAiFlowOptions,
} from '../src/renderer/src/features/source-control/git-ai-flow.ts'
import { ChangesLeftPanel } from '../src/renderer/src/features/source-control/ChangesLeftPanel.tsx'

const mockSourceControl = vi.hoisted(() => ({
  current: {} as Record<string, unknown>,
}))

vi.mock('../src/renderer/src/features/source-control/SourceControlProvider.tsx', () => ({
  useSourceControl: () => mockSourceControl.current,
}))

const activeControllers: GitAiFlowController[] = []

afterEach(() => {
  cleanup()
  for (const controller of activeControllers.splice(0)) {
    controller.dispose()
  }
})

const MODEL_CATALOG = {
  default: { provider: 'test', model: 'model' },
  current: { provider: 'test', model: 'model' },
  routable: true,
  routableProviders: ['test'],
  groups: [{ id: 'test', name: '测试提供方', models: [{ id: 'model', name: '测试模型' }] }],
  failures: [],
}

const WHOLE_FILE_CHANGE = {
  id: 'a'.repeat(64),
  relativePath: 'a.txt',
  mode: 'working',
  requiresWholeFile: true,
}

function GitAiPanelHarness({ controller }: { controller: GitAiFlowController }) {
  const snapshot = useSyncExternalStore(controller.subscribe, controller.snapshot)
  mockSourceControl.current = {
    gitGraph: [],
    selectedCommit: null,
    selectedDiff: null,
    gitMutation: snapshot.running ? 'commit' : null,
    gitSummary: {
      available: true,
      branch: 'main',
      additions: 1,
      deletions: 1,
      files: [
        {
          relativePath: 'a.txt',
          indexStatus: '.',
          workingTreeStatus: 'M',
          conflict: false,
          workingAdditions: 1,
          workingDeletions: 1,
        },
      ],
    },
    refresh: vi.fn(),
    commitStaged: vi.fn(),
    openDiff: vi.fn(),
    openCommit: vi.fn(),
    ai: {
      ...snapshot,
      enter: controller.enter,
      release: controller.release,
      analyze: controller.analyze,
      execute: controller.execute,
      openFile: controller.openFile,
      setPlan: controller.setPlan,
      setScope: controller.setScope,
      setModel: controller.setModel,
      setWholeFileIds: controller.setWholeFileIds,
    },
  }
  return <ChangesLeftPanel />
}

function mountGitAiPanel() {
  const callHost = vi.fn<GitAiFlowOptions['call']>(async operation => {
    if (operation === 'gitAiAnalyze') {
      return {
        id: 'test',
        items: [WHOLE_FILE_CHANGE],
        excluded: [],
        plan: { batches: [], deferred: [WHOLE_FILE_CHANGE.id] },
      }
    }
    if (operation === 'gitAiExecute') {
      return {
        completed: [
          { itemIds: [WHOLE_FILE_CHANGE.id], message: '更新', commitHash: '1'.repeat(40) },
        ],
        error: null,
        stale: false,
      }
    }
    return {}
  })

  const controller = new GitAiFlowController({
    call: callHost,
    models: MODEL_CATALOG,
    catalog: async () => MODEL_CATALOG,
    openDiff: vi.fn(),
    refresh: async () => {},
  })
  activeControllers.push(controller)
  render(<GitAiPanelHarness controller={controller} />)
  return { callHost, controller }
}

describe('ChangesLeftPanel AI 提交工作流', () => {
  it('进入准备态不提前外发代码，保留文件 Diff 入口，按 Escape 退出后还原手动草稿与焦点', async () => {
    const { callHost } = mountGitAiPanel()

    fireEvent.change(screen.getByLabelText('提交消息'), { target: { value: '我的手动草稿' } })
    fireEvent.click(screen.getByRole('button', { name: 'AI 提交' }))

    await screen.findByLabelText('AI 提交模型')
    expect(callHost).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: '查看 a.txt 的工作区 Git Diff' })).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()

    fireEvent.keyDown(screen.getByRole('region', { name: 'AI 提交准备' }), { key: 'Escape' })

    await waitFor(() => {
      const textarea = screen.getByLabelText<HTMLTextAreaElement>('提交消息')
      expect(textarea.value).toBe('我的手动草稿')
    })
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'AI 提交' }))
    })
  })

  it('混合变更文件须勾选整文件确认且经过二次确认弹窗后才调用本地提交接口', async () => {
    const { callHost } = mountGitAiPanel()

    fireEvent.click(screen.getByRole('button', { name: 'AI 提交' }))
    fireEvent.click(await screen.findByRole('button', { name: '开始分析' }))
    await screen.findByRole('region', { name: 'AI 提交方案' })

    const analyzeCall = callHost.mock.calls.find(([op]) => op === 'gitAiAnalyze')
    expect(analyzeCall?.[1]).toMatchObject({
      scope: { staged: false, working: true, untracked: false },
      provider: 'test',
      model: 'model',
      confirmed: true,
    })

    fireEvent.click(screen.getByRole('button', { name: '调整 a.txt' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: '拆为独立新批次' }))
    fireEvent.change(screen.getByLabelText('批次 1 提交消息'), { target: { value: '更新文件' } })

    const batchSubmitButton = screen.getByRole<HTMLButtonElement>('button', {
      name: '按序提交 1 批',
    })
    expect(batchSubmitButton.disabled).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: '调整 a.txt' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: '确认此整文件版本一并提交' }))
    fireEvent.click(batchSubmitButton)
    expect(callHost.mock.calls.some(([op]) => op === 'gitAiExecute')).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: '确认创建本地提交' }))
    await screen.findByRole('button', { name: '完成' })

    const executeCall = callHost.mock.calls.find(([op]) => op === 'gitAiExecute')
    expect(executeCall?.[1]).toMatchObject({
      wholeFileIds: [WHOLE_FILE_CHANGE.id],
      confirmed: true,
    })
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
