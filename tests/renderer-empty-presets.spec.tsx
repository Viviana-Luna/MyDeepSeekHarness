/**
 * 空会话预设选择器与液态玻璃透镜单元测试（运行在 Vitest jsdom 环境）：
 * 校验真实预设清单与锁定态、草稿新建会话透传预设、超五项溢出的更多菜单与并发防重、
 * 透镜形变物理计算以及指针拖拽切换与减少动态降级。
 */
// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const workspaceHarness = vi.hoisted(() => ({
  snapshot: {
    selectedSessionId: '会话-1' as string | null,
    selectedProjectId: null as string | null,
    newSessionProjectId: null as string | null,
    projects: [] as Array<{ id: string; source: 'workspace' | 'inferred' }>,
    sessions: [{ sessionId: '会话-1', blank: true, running: false, agentPreset: 'standard' }],
    hostStatus: { kind: 'ready' },
    awaitingResponseSessionIds: [] as string[],
    creatingSession: false,
    sendingMessage: false,
    sendingNewSession: false,
    error: null as string | null,
    pluginRevision: 0,
  },
  getSnapshot: vi.fn(),
  ensureComposerSession: vi.fn(async () => '新会话-1' as string | null),
  callHost: vi.fn(async (operation: string) => {
    if (operation === 'listAgentPresets') {
      return {
        authorable: true,
        hasDocument: true,
        presets: [
          { id: 'standard', name: '标准模式', trust: 'system', isDefault: true },
          { id: 'coding', name: '编码', trust: 'system', isDefault: false },
          { id: 'broken', name: '不可用', trust: 'user', isDefault: false, broken: '配置错误' },
        ],
      }
    }
    return {}
  }),
  refreshSessions: vi.fn(async () => undefined),
}))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceSnapshot: () => workspaceHarness.snapshot,
  useWorkspaceStore: () => workspaceHarness,
}))

import { SessionPresetPicker } from '../src/renderer/src/pages/workspace/components/rightpanel/chat-rightpanel/SessionPresetPicker.tsx'
import { SessionPresetPills } from '../src/renderer/src/pages/workspace/components/rightpanel/chat-rightpanel/SessionPresetPills.tsx'
import { computePresetLensDeformation } from '../src/renderer/src/pages/workspace/components/rightpanel/chat-rightpanel/usePresetGlass.ts'

function resetHarnessSnapshot(): void {
  workspaceHarness.snapshot.selectedSessionId = '会话-1'
  workspaceHarness.snapshot.selectedProjectId = null
  workspaceHarness.snapshot.newSessionProjectId = null
  workspaceHarness.snapshot.projects = []
  workspaceHarness.snapshot.sessions[0]!.blank = true
  workspaceHarness.snapshot.sessions[0]!.agentPreset = 'standard'
  workspaceHarness.snapshot.error = null
}

function stubGlassMediaGlobals(reducedMotion: boolean): void {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: reducedMotion && query === '(prefers-reduced-motion: reduce)',
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
  }))
}

function buildRect(left: number, width: number, top = 10, height = 28): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect
}

function emitPointer(
  target: EventTarget,
  type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel',
  init: { readonly pointerId: number; readonly clientX: number; readonly button?: number },
): void {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: init.button ?? 0,
    clientX: init.clientX,
  })
  Object.defineProperty(event, 'pointerId', { value: init.pointerId })
  Object.defineProperty(event, 'isPrimary', { value: true })
  target.dispatchEvent(event)
}

function stubPillGeometry(group: HTMLElement) {
  const track = group.firstElementChild as HTMLElement
  const material = group.querySelector<HTMLElement>('[data-preset-material]')!
  const pills = [...group.querySelectorAll<HTMLButtonElement>('button[data-preset-id]')]
  vi.spyOn(track, 'getBoundingClientRect').mockImplementation(() => buildRect(0, 300))
  vi.spyOn(material, 'getBoundingClientRect').mockImplementation(() => buildRect(-4, 308, 0, 48))
  pills.forEach((pill, index) => {
    vi.spyOn(pill, 'getBoundingClientRect').mockImplementation(() => buildRect(index * 100, 98))
  })
  return { track, pills }
}

afterEach(() => {
  cleanup()
  resetHarnessSnapshot()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

describe('SessionPresetPicker 与透镜物理交互', () => {
  it('按真实清单渲染预设按钮，禁用损坏项并在会话非空白后锁定切换', async () => {
    const view = render(<SessionPresetPicker />)

    const standardBtn = await screen.findByRole('button', { name: '标准模式' })
    expect(standardBtn.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '不可用' }).disabled).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: '编码' }))
    await waitFor(() => {
      expect(workspaceHarness.callHost).toHaveBeenCalledWith('selectSessionAgentPreset', {
        sessionId: '会话-1',
        agentPreset: 'coding',
      })
    })
    await waitFor(() => expect(workspaceHarness.refreshSessions).toHaveBeenCalled())

    workspaceHarness.snapshot.sessions[0]!.blank = false
    view.rerender(<SessionPresetPicker />)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '编码' }).disabled).toBe(true)
  })

  it('未落盘的新会话草稿允许点击预设以创建实体会话，并在失败时呈现告警', async () => {
    workspaceHarness.snapshot.selectedSessionId = null
    workspaceHarness.snapshot.newSessionProjectId = 'project:alpha'
    workspaceHarness.snapshot.projects = [{ id: 'project:alpha', source: 'workspace' }]
    workspaceHarness.getSnapshot.mockImplementation(() => workspaceHarness.snapshot)
    workspaceHarness.ensureComposerSession.mockResolvedValueOnce('新会话-预设')

    render(<SessionPresetPicker />)
    const codingBtn = await screen.findByRole<HTMLButtonElement>('button', { name: '编码' })
    expect(codingBtn.disabled).toBe(false)

    fireEvent.click(codingBtn)
    await waitFor(() => {
      expect(workspaceHarness.ensureComposerSession).toHaveBeenCalledWith('coding')
    })

    workspaceHarness.snapshot.error = '创建新会话失败'
    workspaceHarness.ensureComposerSession.mockResolvedValueOnce(null)
    fireEvent.click(screen.getByRole('button', { name: '编码' }))
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', '创建新会话失败')
  })

  it('预设数超过五项时收纳入更多菜单，保存期间置为忙碌态并拦截重复提交', async () => {
    workspaceHarness.callHost.mockResolvedValueOnce({
      authorable: true,
      hasDocument: true,
      presets: Array.from({ length: 7 }, (_, index) => ({
        id: `preset-${String(index + 1)}`,
        name: `预设 ${String(index + 1)}`,
        trust: 'system',
        isDefault: index === 0,
      })),
    })
    const activeSession = workspaceHarness.snapshot.sessions[0]!
    activeSession.agentPreset = 'preset-1'

    const view = render(<SessionPresetPicker />)
    const moreBtn = await screen.findByRole<HTMLButtonElement>('button', { name: '更多预设' })
    const group = screen.getByRole('group', { name: 'Agent 预设' })
    expect(within(group).getAllByRole('button')).toHaveLength(5)

    fireEvent.click(moreBtn)
    const menu = screen.getByRole('menu', { name: '更多预设' })
    expect(menu.dataset.menuMorph).toBe('settled')
    expect(within(menu).getAllByRole('menuitemradio')).toHaveLength(3)

    let resolveSave!: (value: object) => void
    workspaceHarness.callHost.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveSave = resolve
        }),
    )

    fireEvent.click(within(menu).getByRole('menuitemradio', { name: '预设 7' }))
    expect(group.getAttribute('aria-busy')).toBe('true')
    expect(moreBtn.disabled).toBe(false)

    fireEvent.click(within(group).getByRole('button', { name: '预设 2' }))
    const selectCalls = workspaceHarness.callHost.mock.calls.filter(
      ([operation]) => operation === 'selectSessionAgentPreset',
    )
    expect(selectCalls).toHaveLength(1)
    expect(workspaceHarness.callHost).toHaveBeenCalledWith('selectSessionAgentPreset', {
      sessionId: '会话-1',
      agentPreset: 'preset-7',
    })

    activeSession.agentPreset = 'preset-7'
    resolveSave({})
    await waitFor(() => expect(group.getAttribute('aria-busy')).toBe('false'))

    view.rerender(<SessionPresetPicker />)
    expect(moreBtn.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(moreBtn)
    expect(screen.getByRole('menuitemradio', { name: '预设 7' }).getAttribute('aria-checked')).toBe(
      'true',
    )
  })

  it('computePresetLensDeformation 按按压、高速滑行、落位冲击与边缘挤压计算形变并在减少动态下归零', () => {
    const baseInput = {
      center: 150,
      width: 100,
      targetWidth: 100,
      trackWidth: 300,
      velocity: 0,
      pressure: 0,
      bulge: 0,
      impact: 0,
      reducedMotion: false,
    }

    const idle = computePresetLensDeformation(baseInput)
    expect(idle.scaleX).toBe(1)
    expect(idle.scaleY).toBe(1)

    const pressed = computePresetLensDeformation({ ...baseInput, pressure: 1 })
    expect(pressed.scaleX).toBeGreaterThan(1.03)
    expect(pressed.scaleY).toBeGreaterThan(1.08)
    expect(pressed.specular).toBeGreaterThan(idle.specular)
    expect(pressed.strengthBoost).toBeGreaterThan(0)

    const gliding = computePresetLensDeformation({ ...baseInput, velocity: 900, bulge: 1 })
    expect(gliding.scaleX).toBeGreaterThan(1.06)
    expect(gliding.scaleX).toBeLessThanOrEqual(1.1)
    expect(gliding.scaleY).toBeLessThan(1)
    expect(gliding.scaleY).toBeGreaterThanOrEqual(0.94)

    const impacted = computePresetLensDeformation({ ...baseInput, velocity: 180, impact: 1 })
    expect(impacted.scaleX).toBeLessThan(0.96)
    expect(impacted.scaleY).toBeGreaterThan(1.06)

    const squeezed = computePresetLensDeformation({ ...baseInput, center: 20, velocity: -400 })
    expect(squeezed.squeeze).toBeGreaterThan(0.05)
    expect(squeezed.scaleX).toBeLessThan(0.95)
    expect(squeezed.scaleY).toBeGreaterThan(1.05)
    expect(squeezed.paintedCenter).toBeGreaterThanOrEqual((100 * squeezed.scaleX) / 2 - 0.01)

    const reduced = computePresetLensDeformation({
      ...baseInput,
      center: 20,
      velocity: 900,
      pressure: 1,
      bulge: 1,
      impact: 1,
      reducedMotion: true,
    })
    expect(reduced.scaleX).toBe(1)
    expect(reduced.scaleY).toBe(1)
    expect(reduced.squeeze).toBe(0)
    expect(reduced.strengthBoost).toBe(0)
  })

  it('SessionPresetPills 支持按压蓄力与横向拖动切换，减少动态下抑制按压缩放', () => {
    const roster = {
      authorable: true,
      hasDocument: true,
      presets: [
        { id: 'standard', name: '标准模式', trust: 'system' as const, isDefault: true },
        { id: 'minimal', name: '极简模式', trust: 'system' as const, isDefault: false },
        { id: 'gpt-coding', name: 'ChatGPT', trust: 'system' as const, isDefault: false },
      ],
    }

    stubGlassMediaGlobals(false)
    const onSelect = vi.fn()
    const view = render(
      <SessionPresetPills
        roster={roster}
        selected="standard"
        disabled={false}
        saving={false}
        onSelect={onSelect}
      />,
    )
    const group = screen.getByRole('group', { name: 'Agent 预设' })
    const { track, pills } = stubPillGeometry(group)
    track.setPointerCapture = vi.fn()
    track.releasePointerCapture = vi.fn()
    track.hasPointerCapture = vi.fn(() => false)

    view.rerender(
      <SessionPresetPills
        roster={{ ...roster, presets: [...roster.presets] }}
        selected="standard"
        disabled={false}
        saving={false}
        onSelect={onSelect}
      />,
    )
    const lens = group.querySelector<HTMLElement>('[data-preset-lens]')!
    expect(track.dataset.glassReady).toBe('true')

    emitPointer(pills[0]!, 'pointerdown', { pointerId: 1, clientX: 48 })
    expect(lens.dataset.pressed).toBe('true')
    emitPointer(window, 'pointermove', { pointerId: 1, clientX: 250 })
    expect(track.dataset.dragging).toBe('true')
    emitPointer(window, 'pointerup', { pointerId: 1, clientX: 250 })
    expect(lens.dataset.pressed).toBeUndefined()
    expect(track.dataset.dragging).toBeUndefined()
    expect(onSelect).toHaveBeenCalledWith('gpt-coding')

    cleanup()
    stubGlassMediaGlobals(true)
    const reducedView = render(
      <SessionPresetPills
        roster={roster}
        selected="standard"
        disabled={false}
        saving={false}
        onSelect={vi.fn()}
      />,
    )
    const reducedGroup = screen.getByRole('group', { name: 'Agent 预设' })
    const { pills: reducedPills } = stubPillGeometry(reducedGroup)
    reducedView.rerender(
      <SessionPresetPills
        roster={{ ...roster, presets: [...roster.presets] }}
        selected="standard"
        disabled={false}
        saving={false}
        onSelect={vi.fn()}
      />,
    )
    const reducedLens = reducedGroup.querySelector<HTMLElement>('[data-preset-lens]')!
    emitPointer(reducedPills[0]!, 'pointerdown', { pointerId: 2, clientX: 48 })
    expect(reducedLens.dataset.pressed).toBeUndefined()
    expect(reducedLens.style.transform).toContain('scale(1, 1)')
  })
})
