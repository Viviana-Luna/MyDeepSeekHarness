// @vitest-environment jsdom
/** 测试 ACP 结构化选择/提问卡片（`AcpQuestionCard`）的推荐徽章、多题翻页、多选与自定义回答交互。 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AcpQuestionCard,
  parseRecommendedOptionLabel,
} from '../src/renderer/src/features/acp/AcpQuestionCard.tsx'
import { AcpApprovalStack } from '../src/renderer/src/features/acp/AcpComposerParts.tsx'
import type { AcpUserInteractionRequest } from '../src/renderer/src/features/acp/acp-types.ts'

const acpMocks = vi.hoisted(() => ({
  answerPermission: vi.fn(),
  answerInteraction: vi.fn(),
}))

vi.mock('../src/renderer/src/features/acp/AcpProvider.tsx', () => ({
  useAcp: () => ({
    answerPermission: acpMocks.answerPermission,
    answerInteraction: acpMocks.answerInteraction,
  }),
}))

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

const MULTI_QUESTION_REQUEST: AcpUserInteractionRequest = {
  interactionId: '11111111-1111-4111-8111-111111111111',
  source: 'acp-elicitation',
  message: 'The agent has 2 questions.',
  createdAt: 1_700_000_000_000,
  questions: [
    {
      id: 'q1',
      header: '',
      question: 'Java 后端目录树你想按哪种风格重编?',
      detail: null,
      multiSelect: false,
      allowCustomText: true,
      customPlaceholder: '输入其他目录风格',
      options: [
        {
          value: '1',
          label: '(Recommended) 方案 A: 经典 Spring Boot 分层',
          description: null,
        },
        {
          value: '2',
          label: '方案 B: 领域内部分层',
          description: null,
        },
      ],
    },
    {
      id: 'q2',
      header: '',
      question: '确认 Rust 清理范围与旧数据库文件处理方式:',
      detail: null,
      multiSelect: true,
      allowCustomText: true,
      customPlaceholder: '补充其他清理说明',
      options: [
        {
          value: '1',
          label: '(Recommended) 删除 crates/ 但保留旧库备份',
          description: null,
        },
        {
          value: '2',
          label: '连同旧库备份一起删除',
          description: null,
        },
      ],
    },
  ],
}

describe('ACP 结构化选择与提问卡片', () => {
  it('正确识别前置与后置推荐标记并清洗展示文案', () => {
    expect(parseRecommendedOptionLabel('(Recommended) 方案 A')).toEqual({
      text: '方案 A',
      recommended: true,
    })
    expect(parseRecommendedOptionLabel('方案 B（推荐）')).toEqual({
      text: '方案 B',
      recommended: true,
    })
    expect(parseRecommendedOptionLabel('普通选项')).toEqual({
      text: '普通选项',
      recommended: false,
    })
  })

  it('通过 AcpApprovalStack 按来源分发至 AcpQuestionCard，支持单选自动翻页、多选合并自定义回答与提交', () => {
    render(
      <AcpApprovalStack
        sessionId="22222222-2222-4222-8222-222222222222"
        pendingPermissions={[]}
        pendingInteractions={[MULTI_QUESTION_REQUEST]}
      />,
    )

    expect(screen.getByRole('heading', { name: 'Java 后端目录树你想按哪种风格重编?' })).toBeTruthy()
    expect(screen.getByText('推荐')).toBeTruthy()
    expect(screen.getByText('1 / 2')).toBeTruthy()

    // 第 1 题单选后自动翻到第 2 题。
    fireEvent.click(screen.getByRole('radio', { name: /方案 A: 经典 Spring Boot 分层/u }))
    expect(
      screen.getByRole('heading', { name: '确认 Rust 清理范围与旧数据库文件处理方式:' }),
    ).toBeTruthy()
    expect(screen.getByText('2 / 2')).toBeTruthy()

    // 第 2 题多选同时填写自定义“其他回答”。
    fireEvent.click(screen.getByRole('checkbox', { name: /删除 crates\/ 但保留旧库备份/u }))
    fireEvent.change(screen.getByPlaceholderText('补充其他清理说明'), {
      target: { value: '顺便清理 target/' },
    })

    fireEvent.click(screen.getByRole('button', { name: '提交回答' }))
    expect(acpMocks.answerInteraction).toHaveBeenCalledWith({
      sessionId: '22222222-2222-4222-8222-222222222222',
      interactionId: MULTI_QUESTION_REQUEST.interactionId,
      cancelled: false,
      answers: [
        { id: 'q1', selected: ['1'], customText: null },
        { id: 'q2', selected: ['1'], customText: '顺便清理 target/' },
      ],
    })
  })

  it('支持关闭取消、必填校验与整数类型输入校验', () => {
    const onSubmit = vi.fn()
    const numericRequest: AcpUserInteractionRequest = {
      interactionId: '33333333-3333-4333-8333-333333333333',
      source: 'acp-elicitation',
      message: '请填写服务端口',
      createdAt: 1_700_000_000_000,
      questions: [
        {
          id: 'port',
          header: '',
          question: '服务监听端口',
          detail: null,
          multiSelect: false,
          options: [],
          allowCustomText: true,
          inputKind: 'integer',
          required: true,
        },
      ],
    }

    render(<AcpQuestionCard request={numericRequest} onSubmit={onSubmit} />)
    expect(screen.queryByRole('button', { name: '跳过此题' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '提交回答' }))
    expect(screen.getByRole('status').textContent).toContain('必填项')
    expect(onSubmit).not.toHaveBeenCalled()

    fireEvent.change(screen.getByRole('textbox'), { target: { value: '80.5' } })
    fireEvent.click(screen.getByRole('button', { name: '提交回答' }))
    expect(screen.getByRole('status').textContent).toContain('整数')
    expect(onSubmit).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '关闭问题' }))
    expect(onSubmit).toHaveBeenCalledWith(true, [])
  })
})
