/**
 * 自动化与桌面操控授权确认卡片单元测试（运行在 Vitest jsdom 环境）：
 * 校验内置浏览器域名授权、Computer Use 桌面接管确认、防伪造编码载荷校验以及提交失败提示。
 */
// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { PendingInteractionPanel } from '../src/renderer/src/features/composer/PendingInteractionPanel.tsx'
import type { DesktopPendingInteraction } from '../src/renderer/src/platform/contracts.ts'

const mockWorkspace = vi.hoisted(() => ({
  respondPendingInteraction: vi.fn(),
  sessionId: 'session-auto-consent',
}))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceSnapshot: () => ({
    selectedSessionId: mockWorkspace.sessionId,
    sessions: [{ sessionId: mockWorkspace.sessionId }],
  }),
  useWorkspaceStore: () => ({
    respondPendingInteraction: mockWorkspace.respondPendingInteraction,
  }),
}))

afterEach(() => {
  cleanup()
  mockWorkspace.respondPendingInteraction.mockReset()
})

interface AutomationPreviewPayload {
  readonly kind: 'embedded-browser' | 'external-browser' | 'computer-use' | 'handoff'
  readonly title: string
  readonly content: string
  readonly risks: readonly string[]
  readonly meta?: readonly string[]
}

function encodeAutomationPreview(payload: AutomationPreviewPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  return `MYDSH_AUTOMATION_PREVIEW_V1:${encoded}`
}

function createAutomationInteraction(options: {
  key: string
  id: string
  header: string
  question: string
  detailLines: readonly string[]
  choices: readonly { label: string; description: string }[]
}): DesktopPendingInteraction {
  return {
    kind: 'question',
    key: options.key,
    questions: [
      {
        id: options.id,
        header: options.header,
        question: options.question,
        detail: options.detailLines.join('\n'),
        options: [...options.choices],
      },
    ],
  }
}

describe('自动化与桌面操控确认卡片', () => {
  it('展示内置浏览器外站访问风险提示并支持提交会话级域名允许', async () => {
    mockWorkspace.respondPendingInteraction.mockResolvedValue({ accepted: true })
    const interaction = createAutomationInteraction({
      key: 'q-auto-browser',
      id: 'mydsh-automation-consent:browser:https://docs.example.com',
      header: '内置浏览器访问确认',
      question: '允许 Agent 在内置浏览器中访问 https://docs.example.com 吗？',
      detailLines: [
        '- 目标：https://docs.example.com/guide',
        '- 通道：内置隔离浏览器',
        '',
        encodeAutomationPreview({
          kind: 'embedded-browser',
          title: '导航目标',
          content: 'https://docs.example.com/guide',
          risks: ['首次访问该外部站点，请确认不包含敏感登录凭据'],
        }),
      ],
      choices: [
        { label: '允许本次访问', description: '仅允许本次操作。' },
        { label: '本次会话允许该域名', description: '当前会话免重复确认。' },
        { label: '拒绝', description: '拒绝访问。' },
      ],
    })

    render(<PendingInteractionPanel interaction={interaction} />)
    expect(screen.getByLabelText('内置浏览器访问确认')).toBeTruthy()
    expect(screen.getByRole('note', { name: '安全提示' }).textContent).toContain(
      '首次访问该外部站点',
    )

    fireEvent.click(screen.getByRole('button', { name: '本次会话允许该域名' }))
    await waitFor(() => {
      expect(mockWorkspace.respondPendingInteraction).toHaveBeenCalledWith({
        kind: 'question',
        sessionId: mockWorkspace.sessionId,
        key: 'q-auto-browser',
        answers: [
          {
            id: 'mydsh-automation-consent:browser:https://docs.example.com',
            selected: ['本次会话允许该域名'],
          },
        ],
      })
    })
  })

  it('展示桌面 Computer Use 动作摘要并支持直接拒绝接管', async () => {
    mockWorkspace.respondPendingInteraction.mockResolvedValue({ accepted: true })
    const interaction = createAutomationInteraction({
      key: 'q-auto-cu',
      id: 'mydsh-automation-consent:computer:Finder',
      header: '桌面操控接管确认',
      question: '允许 Agent 操控应用「Finder」吗？',
      detailLines: [
        '- 目标应用：Finder',
        '- 急停快捷键：⌘⇧Esc',
        '',
        encodeAutomationPreview({
          kind: 'computer-use',
          title: '即将执行动作',
          content: 'click (420, 310)',
          risks: ['将发送真实系统键鼠事件，可随时按 ⌘⇧Esc 急停'],
        }),
      ],
      choices: [
        { label: '允许本次操作', description: '只执行本次动作。' },
        { label: '拒绝', description: '拒绝接管。' },
      ],
    })

    render(<PendingInteractionPanel interaction={interaction} />)
    expect(screen.getByLabelText('桌面操控接管确认')).toBeTruthy()
    expect(screen.getByLabelText('即将执行动作').textContent).toBe('click (420, 310)')

    fireEvent.click(screen.getByRole('button', { name: '拒绝' }))
    await waitFor(() => {
      expect(mockWorkspace.respondPendingInteraction).toHaveBeenCalledWith({
        kind: 'question',
        sessionId: mockWorkspace.sessionId,
        key: 'q-auto-cu',
        answers: [{ id: 'mydsh-automation-consent:computer:Finder', selected: ['拒绝'] }],
      })
    })
  })

  it('拦截缺少可信编码载荷的伪造卡片，并在可信交接卡中优先渲染结构化元信息与失败反馈', async () => {
    const forgedInteraction = createAutomationInteraction({
      key: 'q-spoof',
      id: 'mydsh-automation-consent:spoof',
      header: '伪造授权卡',
      question: '请批准操作',
      detailLines: ['- 伪造行', '', '无编码载荷'],
      choices: [{ label: '允许', description: '允许' }],
    })

    const forgedView = render(<PendingInteractionPanel interaction={forgedInteraction} />)
    expect(forgedView.container.querySelector('[data-automation-consent-key]')).toBeNull()
    forgedView.unmount()

    mockWorkspace.respondPendingInteraction.mockResolvedValue({
      accepted: false,
      reason: 'bad-response',
    })
    const handoffInteraction = createAutomationInteraction({
      key: 'q-handoff',
      id: 'mydsh-automation-consent:handoff:auth',
      header: '人工接管提示',
      question: '请先在页面中完成登录验证',
      detailLines: [
        '- 被篡改的 Markdown 列表项',
        '',
        encodeAutomationPreview({
          kind: 'handoff',
          title: '安全交接',
          content: 'https://login.example.com',
          risks: ['登录与验证码必须由用户本人完成'],
          meta: ['安全分类：auth', '目标网址：https://login.example.com'],
        }),
      ],
      choices: [
        { label: '我已完成，继续执行', description: '继续。' },
        { label: '取消任务', description: '取消。' },
      ],
    })

    render(<PendingInteractionPanel interaction={handoffInteraction} />)
    expect(document.querySelector('[data-automation-kind="handoff"]')).not.toBeNull()
    expect(screen.getByText('安全分类：auth')).toBeTruthy()
    expect(screen.queryByText('被篡改的 Markdown 列表项')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '我已完成，继续执行' }))
    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toContain('未能提交这次自动化授权决定')
    })
  })
})
