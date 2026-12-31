/**
 * Composer 斜杠命令面板与普通提交路径集成单元测试（运行在 Vitest jsdom 环境）：
 * 校验统一加号菜单（附件/引用/命令/Skill/Plan 模式）、斜杠命令 Portal 列表与 ARIA 关系、
 * 完整键盘导航、IME 组合态保护、Command/Skill 同名冲突禁用、加载期安全降级以及消息提交与失败保草稿。
 */
// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

function buildDefaultCommandDirectory() {
  return {
    status: 'ready' as 'idle' | 'loading' | 'ready' | 'stale' | 'error',
    value: {
      commands: [
        { name: 'compact', description: '压缩当前上下文' },
        { name: 'review', description: '审阅当前工作区变更' },
        { name: 'inspect', description: '检查运行状态' },
        { name: 'trace', description: '打开轨迹视图' },
        { name: 'summarize', description: '总结当前会话' },
        { name: 'tests', description: '运行限定测试' },
        { name: 'lint', description: '运行限定 lint' },
      ],
      skills: [
        {
          name: 'plan-project-change',
          description: '整理项目变更计划',
          whenToUse: '规划实现前的边界、验收和停止条件',
          modelInvocable: true,
        },
        {
          name: 'skill-review',
          description: '审查 Skill 说明',
          whenToUse: 'review skill instruction',
          modelInvocable: true,
        },
      ],
    },
    error: null as string | null,
    commandError: null as string | null,
    skillError: null as string | null,
  }
}

const harness = vi.hoisted(() => {
  const session = {
    sessionId: '会话-1',
    updatedAt: 1,
    running: false,
    blank: false,
    projections: { values: { plan: { active: false, pending: false } } },
  }
  const snapshot = {
    selectedSessionId: '会话-1',
    activeView: 'conversation',
    sessions: [session],
    hostStatus: { kind: 'ready' as const, ownership: 'external' as const, identity: {} },
    error: null as string | null,
    sessionDrafts: {} as Record<string, string>,
    sessionCommandDirectory: {
      status: 'ready' as 'idle' | 'loading' | 'ready' | 'stale' | 'error',
      value: {
        commands: [] as Array<{ name: string; description: string }>,
        skills: [] as Array<{
          name: string
          description: string
          whenToUse: string
          modelInvocable: boolean
        }>,
      },
      error: null as string | null,
      commandError: null as string | null,
      skillError: null as string | null,
    },
    sessionCommandExecution: null as {
      phase: 'submitting' | 'running' | 'success' | 'error'
      name: string
      commandId?: string
      text?: string
    } | null,
    sessionModels: {
      current: { provider: '测试提供方', model: 'mock' },
      routable: true,
      groups: [{ id: '测试提供方', name: '测试提供方', models: [{ id: 'mock', name: 'Mock' }] }],
      failures: [],
    },
    sessionPermission: null,
    loadingSessionModels: false,
    selectingSessionModel: false,
    switchingPermissionPreset: false,
    sessionModelsError: null as string | null,
    awaitingResponseSessionIds: [] as string[],
    sessionQueue: { items: [], totalCount: 0, omittedCount: 0, truncated: false },
    sendingMessage: false,
    busyEnter: 'queue' as const,
  }
  const store = {
    getSnapshot: () => snapshot,
    clearError: vi.fn(),
    selectedSession: vi.fn(() => session),
    loadSessionModels: vi.fn(async () => true),
    loadPermissionCatalog: vi.fn(async () => true),
    loadSessionCommandDirectory: vi.fn(async () => true),
    submitComposerInput: vi.fn(async () => true),
    executeSessionCommand: vi.fn(async () => true),
    setSessionDraft: vi.fn((sessionId: string, text: string) => {
      if (text === '') {
        snapshot.sessionDrafts = Object.fromEntries(
          Object.entries(snapshot.sessionDrafts).filter(([id]) => id !== sessionId),
        )
      } else {
        snapshot.sessionDrafts = { ...snapshot.sessionDrafts, [sessionId]: text }
      }
      snapshot.error = null
    }),
    clearSessionDraft: vi.fn((sessionId: string, submittedText?: string) => {
      const current = snapshot.sessionDrafts[sessionId]
      if (current === undefined) return
      if (submittedText !== undefined && current !== submittedText) return
      snapshot.sessionDrafts = Object.fromEntries(
        Object.entries(snapshot.sessionDrafts).filter(([id]) => id !== sessionId),
      )
    }),
    cancelSession: vi.fn(async () => undefined),
    selectSessionModel: vi.fn(async () => true),
    selectPermissionPreset: vi.fn(async () => true),
    chooseSessionAttachments: vi.fn(async () => true),
    addSessionFiles: vi.fn(async () => undefined),
    listFileReferences: vi.fn(
      async () => [] as Array<{ path: string; kind: 'file' | 'directory' }>,
    ),
  }
  return { session, snapshot, store }
})

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceSnapshot: () => harness.snapshot,
  useWorkspaceStore: () => harness.store,
}))

import { Composer } from '../src/renderer/src/features/composer/Composer.tsx'
import { COMMAND_PALETTE_LISTBOX_ID } from '../src/renderer/src/features/composer/CommandPalette.tsx'

function getTextarea(): HTMLTextAreaElement {
  return document.querySelector('#composer') as HTMLTextAreaElement
}

function typeDraft(text: string, caret = text.length): void {
  const input = getTextarea()
  input.focus()
  fireEvent.change(input, {
    target: { value: text, selectionStart: caret, selectionEnd: caret },
  })
}

function buildOptionId(kind: 'command' | 'skill' | 'category', name: string): string {
  return `命令候选-${kind}:${name}`
}

function fireComposingEnter(textarea: HTMLTextAreaElement): void {
  const keyEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
  Object.defineProperty(keyEvent, 'isComposing', { configurable: true, value: true })
  fireEvent(textarea, keyEvent)
}

function resetHarnessState(): void {
  harness.session.sessionId = '会话-1'
  harness.session.running = false
  harness.session.projections.values.plan = { active: false, pending: false }
  harness.snapshot.selectedSessionId = '会话-1'
  harness.snapshot.error = null
  harness.snapshot.sessionDrafts = {}
  harness.snapshot.sessionCommandDirectory = buildDefaultCommandDirectory()
  harness.snapshot.sessionCommandExecution = null
  harness.snapshot.sessionModels = {
    current: { provider: '测试提供方', model: 'mock' },
    routable: true,
    groups: [{ id: '测试提供方', name: '测试提供方', models: [{ id: 'mock', name: 'Mock' }] }],
    failures: [],
  }
  harness.snapshot.sessionPermission = null
  harness.snapshot.loadingSessionModels = false
  harness.snapshot.selectingSessionModel = false
  harness.snapshot.switchingPermissionPreset = false
  harness.snapshot.sessionModelsError = null
  harness.snapshot.awaitingResponseSessionIds = []
  harness.snapshot.sessionQueue = { items: [], totalCount: 0, omittedCount: 0, truncated: false }
  harness.snapshot.sendingMessage = false
  harness.snapshot.busyEnter = 'queue'
  harness.store.selectedSession.mockReturnValue(harness.session)
  harness.store.submitComposerInput.mockResolvedValue(true)
  harness.store.executeSessionCommand.mockResolvedValue(true)
}

beforeEach(() => {
  vi.clearAllMocks()
  resetHarnessState()
})

afterEach(cleanup)

describe('Composer 斜杠命令面板与加号菜单集成', () => {
  it('支持通过加号菜单搜索并插入 Skill、浏览分类与切换 Plan 模式，同时完整保留草稿与光标', async () => {
    harness.snapshot.sessionCommandDirectory.value.commands.push({
      name: 'plan',
      description: '切换规划模式',
    })
    const view = render(<Composer />)
    const draft = '先检查输入框，再修复窗口布局'
    typeDraft(draft, 6)

    const plusBtn = screen.getByRole('button', { name: '添加内容或命令' })
    fireEvent.click(plusBtn)
    expect(screen.getByRole('menu', { name: '添加内容' })).toBeTruthy()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Skill' }))

    const searchBox = screen.getByRole('combobox', { name: '搜索命令与 Skill' })
    expect(document.activeElement).toBe(searchBox)
    fireEvent.change(searchBox, { target: { value: '规划' } })
    expect(getTextarea().value).toBe(draft)

    fireEvent.keyDown(searchBox, { key: 'Enter' })
    const expectedDraft = `/plan-project-change ${draft}`
    await waitFor(() => expect(getTextarea().value).toBe(expectedDraft))
    expect(getTextarea().selectionStart).toBe('/plan-project-change '.length + 6)
    expect(harness.store.submitComposerInput).not.toHaveBeenCalled()

    fireEvent.click(plusBtn)
    fireEvent.click(screen.getByRole('menuitem', { name: /^命令/u }))
    expect(screen.queryByRole('option', { name: /\/plan-project-change/u })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '返回分类' }))
    expect(screen.getAllByRole('option')).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: '关闭候选面板' }))
    expect(screen.queryByRole('dialog', { name: '命令与 Skill' })).toBeNull()

    fireEvent.click(plusBtn)
    expect(screen.getByRole('menu', { name: '添加内容' })).toBeTruthy()
    fireEvent.click(plusBtn)
    expect(screen.queryByRole('menu', { name: '添加内容' })).toBeNull()
    expect(screen.queryByRole('button', { name: '切换工作模式' })).toBeNull()

    fireEvent.click(plusBtn)
    fireEvent.click(screen.getByRole('menuitem', { name: /Plan 模式/u }))
    await waitFor(() => {
      expect(harness.store.executeSessionCommand).toHaveBeenCalledWith('/plan', '会话-1')
    })

    harness.session.projections.values.plan.active = true
    view.rerender(<Composer />)
    const exitPlanBtn = screen.getByRole('button', { name: '退出 Plan 模式' })
    expect(exitPlanBtn.getAttribute('data-plan-active')).toBe('true')
    expect(getTextarea().placeholder).toBe('描述你的任务以生成计划…')

    fireEvent.click(exitPlanBtn)
    await waitFor(() => {
      expect(harness.store.executeSessionCommand).toHaveBeenLastCalledWith('/plan off', '会话-1')
    })
    expect(getTextarea().value).toBe(expectedDraft)
    expect(harness.store.submitComposerInput).not.toHaveBeenCalled()
  })

  it('Plan 模式切换失败时保持原模式并保留草稿', async () => {
    harness.snapshot.sessionCommandDirectory.value.commands.push({
      name: 'plan',
      description: '切换规划模式',
    })
    harness.store.executeSessionCommand.mockResolvedValue(false)
    render(<Composer />)
    typeDraft('不要丢失这段内容')

    fireEvent.click(screen.getByRole('button', { name: '添加内容或命令' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Plan 模式/u }))
    await waitFor(() => {
      expect(harness.store.executeSessionCommand).toHaveBeenCalledWith('/plan', '会话-1')
    })
    expect(screen.queryByRole('button', { name: '退出 Plan 模式' })).toBeNull()
    expect(getTextarea().value).toBe('不要丢失这段内容')
    expect(harness.store.submitComposerInput).not.toHaveBeenCalled()
  })

  it('加号按钮统一收口附件、项目文件引用、命令与 Skill 入口并支持文件上传', async () => {
    harness.store.listFileReferences.mockResolvedValue([{ path: 'README.md', kind: 'file' }])
    render(<Composer />)

    const plusBtn = screen.getByRole('button', { name: '添加内容或命令' })
    expect(plusBtn.hasAttribute('disabled')).toBe(false)
    expect(plusBtn.querySelector('.lucide-plus')).not.toBeNull()
    expect(plusBtn.textContent).toBe('')
    expect(screen.queryByRole('button', { name: '附加图片' })).toBeNull()
    expect(screen.queryByRole('button', { name: '打开命令与 Skill' })).toBeNull()
    expect(screen.queryByRole('button', { name: '选择 Skill' })).toBeNull()

    fireEvent.click(plusBtn)
    const menu = screen.getByRole('menu', { name: '添加内容' })
    expect(within(menu).getByRole('menuitem', { name: '附加图片' })).toBeTruthy()
    expect(within(menu).getByRole('menuitem', { name: '附加文件' })).toBeTruthy()
    expect(within(menu).getByRole('menuitem', { name: /引用项目文件/u })).toBeTruthy()
    expect(within(menu).getByRole('menuitem', { name: /^命令/u })).toBeTruthy()
    expect(within(menu).getByRole('menuitem', { name: 'Skill' })).toBeTruthy()

    typeDraft('请检查', 3)
    fireEvent.click(plusBtn)
    fireEvent.click(screen.getByRole('menuitem', { name: /引用项目文件/u }))
    await waitFor(() => {
      expect(getTextarea().value).toBe('请检查 @')
      expect(harness.store.listFileReferences).toHaveBeenCalledWith('会话-1', '')
    })

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')
    expect(fileInput).not.toBeNull()
    const report = new File(['hello'], 'report.txt', { type: 'text/plain' })
    fireEvent.change(fileInput!, { target: { files: [report] } })
    await waitFor(() => {
      expect(harness.store.addSessionFiles).toHaveBeenCalledWith('会话-1', [report])
    })
  })

  it('键入斜杠触发 Portal 命令面板并维护 textarea 与 listbox 的无障碍绑定', async () => {
    render(<Composer />)
    typeDraft('/')

    const textarea = getTextarea()
    const listbox = await screen.findByRole('listbox', { name: '命令候选' })
    expect(screen.getByRole('dialog', { name: '命令与 Skill' }).parentElement).toBe(document.body)
    expect(listbox.id).toBe(COMMAND_PALETTE_LISTBOX_ID)
    expect(textarea.getAttribute('aria-controls')).toBe(COMMAND_PALETTE_LISTBOX_ID)
    expect(textarea.getAttribute('aria-expanded')).toBe('true')
    expect(textarea.getAttribute('aria-activedescendant')).toBe(buildOptionId('category', 'skill'))
    expect(listbox.getAttribute('aria-activedescendant')).toBe(buildOptionId('category', 'skill'))
    expect(within(listbox).getAllByRole('option')).toHaveLength(2)
    expect(within(listbox).getByRole('option', { name: /Skill/u })).toBeTruthy()
    expect(within(listbox).getByRole('option', { name: /^命令/u })).toBeTruthy()

    typeDraft('/review')
    const filteredList = screen.getByRole('listbox', { name: '命令候选' })
    expect(within(filteredList).getByRole('option', { name: /^review/u })).toBeTruthy()
    expect(within(filteredList).getByRole('option', { name: /\/skill-review/u })).toBeTruthy()
    expect(within(filteredList).queryByRole('option', { name: /^compact/u })).toBeNull()
    expect(getTextarea().getAttribute('aria-activedescendant')).toBe(
      buildOptionId('command', 'review'),
    )
  })

  it('完整支持方向键、Home/End、PageUp/PageDown、Tab、Enter 与 Escape 快捷键行为', async () => {
    render(<Composer />)
    typeDraft('/')
    await screen.findByRole('listbox', { name: '命令候选' })
    fireEvent.click(screen.getByRole('option', { name: /^命令/u }))
    const listbox = screen.getByRole('listbox', { name: '命令候选' })

    const navigationSteps: readonly [key: string, expectedCommand: string][] = [
      ['ArrowDown', 'review'],
      ['ArrowUp', 'compact'],
      ['End', 'lint'],
      ['Home', 'compact'],
      ['PageDown', 'tests'],
      ['PageUp', 'compact'],
    ]
    for (const [key, expectedName] of navigationSteps) {
      fireEvent.keyDown(listbox, { key })
      expect(listbox.getAttribute('aria-activedescendant')).toBe(
        buildOptionId('command', expectedName),
      )
    }

    fireEvent.keyDown(listbox, { key: 'Tab' })
    expect(harness.store.setSessionDraft).toHaveBeenLastCalledWith('会话-1', '/compact ')
    expect(harness.store.submitComposerInput).not.toHaveBeenCalled()

    cleanup()
    harness.snapshot.sessionDrafts = {}
    vi.clearAllMocks()
    render(<Composer />)
    typeDraft('/')
    await screen.findByRole('listbox', { name: '命令候选' })
    fireEvent.click(screen.getByRole('option', { name: /^命令/u }))
    const enterList = screen.getByRole('listbox', { name: '命令候选' })
    fireEvent.keyDown(enterList, { key: 'ArrowDown' })
    fireEvent.keyDown(enterList, { key: 'Enter' })
    expect(harness.store.setSessionDraft).toHaveBeenLastCalledWith('会话-1', '/review ')
    expect(harness.store.submitComposerInput).not.toHaveBeenCalled()

    cleanup()
    harness.snapshot.sessionDrafts = {}
    vi.clearAllMocks()
    render(<Composer />)
    typeDraft('/')
    await screen.findByRole('listbox', { name: '命令候选' })
    fireEvent.keyDown(getTextarea(), { key: 'Escape' })
    expect(screen.queryByRole('listbox', { name: '命令候选' })).toBeNull()
    expect(getTextarea().getAttribute('aria-expanded')).toBe('false')
  })

  it('IME 组合态回车不选命令也不发送，点击候选项仅填充规范命令前缀', async () => {
    render(<Composer />)
    typeDraft('/')
    await screen.findByRole('listbox', { name: '命令候选' })
    vi.clearAllMocks()

    fireComposingEnter(getTextarea())
    expect(harness.store.setSessionDraft).not.toHaveBeenCalled()
    expect(harness.store.submitComposerInput).not.toHaveBeenCalled()
    expect(screen.getByRole('listbox', { name: '命令候选' })).toBeTruthy()

    typeDraft('/compact')
    await screen.findByRole('listbox', { name: '命令候选' })
    vi.clearAllMocks()
    fireEvent.click(screen.getByRole('option', { name: /^compact/u }))
    expect(harness.store.setSessionDraft).toHaveBeenCalledWith('会话-1', '/compact ')
    expect(harness.store.submitComposerInput).not.toHaveBeenCalled()
  })

  it('同名 Command 与 Skill 双双禁用并提示不可从面板执行，目录重载期清除悬挂 ARIA 引用', async () => {
    harness.snapshot.sessionCommandDirectory.value = {
      commands: [{ name: 'review-code', description: 'Host 审查命令' }],
      skills: [
        {
          name: 'review-code',
          description: '代码审查 Skill',
          whenToUse: '需要审查代码时使用',
          modelInvocable: true,
        },
      ],
    }
    const collisionView = render(<Composer />)
    typeDraft('/review-code')
    const conflictOptions = await screen.findAllByRole('option')
    expect(conflictOptions).toHaveLength(2)
    for (const option of conflictOptions) {
      expect(option.getAttribute('aria-disabled')).toBe('true')
      expect(option.textContent).toContain('暂不能从面板执行')
    }
    collisionView.unmount()

    resetHarnessState()
    const loadingView = render(<Composer />)
    typeDraft('/compact')
    await screen.findByRole('listbox', { name: '命令候选' })
    expect(getTextarea().getAttribute('aria-controls')).toBe(COMMAND_PALETTE_LISTBOX_ID)
    expect(getTextarea().getAttribute('aria-activedescendant')).toBe(
      buildOptionId('command', 'compact'),
    )

    harness.snapshot.sessionCommandDirectory = {
      status: 'loading',
      value: { commands: [{ name: 'compact', description: '压缩当前上下文' }], skills: [] },
      error: null,
      commandError: null,
      skillError: null,
    }
    loadingView.rerender(<Composer />)
    expect(screen.queryByRole('listbox', { name: '命令候选' })).toBeNull()
    expect(screen.getByRole('status').textContent).toContain('正在加载命令')
    expect(getTextarea().getAttribute('aria-controls')).toBeNull()
    expect(getTextarea().getAttribute('aria-activedescendant')).toBeNull()
  })
})

describe('Composer 提交路径、错误告警与命令运行态', () => {
  it('未知斜杠命令透传提交并在失败时保留草稿；普通消息提交成功后清理匹配草稿', async () => {
    const firstView = render(<Composer />)
    typeDraft('/unknown')
    vi.clearAllMocks()
    harness.store.submitComposerInput.mockReset().mockResolvedValueOnce(false)

    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    await waitFor(() => {
      expect(harness.store.submitComposerInput).toHaveBeenCalledWith(
        '/unknown',
        'queue',
        undefined,
        '会话-1',
      )
    })
    expect(harness.store.clearSessionDraft).not.toHaveBeenCalled()
    expect(harness.snapshot.sessionDrafts['会话-1']).toBe('/unknown')
    firstView.unmount()

    resetHarnessState()
    render(<Composer />)
    typeDraft('你好，DSH')
    vi.clearAllMocks()
    harness.store.submitComposerInput.mockReset().mockResolvedValueOnce(true)

    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    await waitFor(() => {
      expect(harness.store.clearSessionDraft).toHaveBeenCalledWith('会话-1', '你好，DSH')
    })
    expect(harness.store.submitComposerInput).toHaveBeenCalledWith(
      '你好，DSH',
      'queue',
      undefined,
      '会话-1',
    )
    expect(harness.snapshot.sessionDrafts['会话-1']).toBeUndefined()
  })

  it('普通消息提交失败后保留草稿并弹出全局错误提示，关闭提示后草稿无损', async () => {
    const view = render(<Composer />)
    typeDraft('网络失败时不要丢')
    vi.clearAllMocks()
    harness.store.submitComposerInput.mockReset().mockResolvedValueOnce(false)

    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    await waitFor(() => {
      expect(harness.store.submitComposerInput).toHaveBeenCalledWith(
        '网络失败时不要丢',
        'queue',
        undefined,
        '会话-1',
      )
    })
    expect(harness.store.clearSessionDraft).not.toHaveBeenCalled()
    expect(harness.snapshot.sessionDrafts['会话-1']).toBe('网络失败时不要丢')

    harness.snapshot.error = '连接失败，请重试'
    view.rerender(<Composer />)
    const alert = screen.getByRole('alert')
    expect(alert.parentElement).toBe(document.body)
    expect(alert.className).toContain('app-alert--error')

    fireEvent.click(screen.getByRole('button', { name: '关闭提示' }))
    expect(harness.store.clearError).toHaveBeenCalledWith('连接失败，请重试')
    expect(getTextarea().value).toBe('网络失败时不要丢')
  })

  it('命令运行期间独立展示执行状态与停止按钮，并阻止回车误发消息', () => {
    harness.snapshot.sessionCommandExecution = {
      phase: 'running',
      name: 'compact',
      commandId: '命令-1',
    }
    harness.snapshot.awaitingResponseSessionIds = ['会话-1']

    render(<Composer />)
    expect(screen.queryByText('等待 DSH')).toBeNull()
    expect(screen.getByRole('status', { name: '正在执行 /compact' }).textContent).toBe('')

    typeDraft('压缩期间继续编辑')
    fireEvent.keyDown(getTextarea(), { key: 'Enter' })
    expect(harness.store.submitComposerInput).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: '停止运行' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '发送' })).toBeNull()
  })
})
