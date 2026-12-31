/**
 * 数据库变更与提权确认卡片单元测试（运行在 Vitest jsdom 环境）：
 * 校验 PendingInteractionPanel 对数据库批量变更/DDL 单次确认、会话级放行、拒绝及权限提权交互的呈现与提交载荷。
 */
// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { PendingInteractionPanel } from '../src/renderer/src/features/composer/PendingInteractionPanel.tsx'
import type { DesktopPendingInteraction } from '../src/renderer/src/platform/contracts.ts'

const mockWorkspace = vi.hoisted(() => ({
  respondPendingInteraction: vi.fn(),
  sessionId: 'session-db-consent',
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

function encodeSqlPreview(sql: string): string {
  return `MYDSH_DATABASE_SQL_PREVIEW_V1:${Buffer.from(sql).toString('base64url')}`
}

function buildMutationConsent(statementCount: number): DesktopPendingInteraction {
  const allowOnceLabel =
    statementCount === 1 ? '允许本次操作' : `允许本次（全部 ${statementCount} 条）`
  const sql = [
    '-- [1/2] INSERT orders.items',
    "INSERT INTO orders.items (name) VALUES ('```');",
    '-- [2/2] ALTER TABLE orders.audit_log',
    'ALTER TABLE orders.audit_log ADD COLUMN note VARCHAR(64);',
  ].join('\n')

  return {
    kind: 'question',
    key: 'q-db-1',
    questions: [
      {
        id: 'mydsh-database-consent:conn-1',
        header: '数据库变更确认',
        question: `允许对数据库连接「测试主库」执行以下 ${statementCount} 条操作吗？`,
        detail: [
          '- 连接：测试主库 (127.0.0.1:3306)',
          '- 涉及对象：orders.items (INSERT)、orders.audit_log (DDL)',
          '',
          '```sql',
          sql,
          '```',
          '',
          encodeSqlPreview(sql),
        ].join('\n'),
        options: [
          { label: allowOnceLabel, description: '只授权本次调用中的全部语句执行一次。' },
          { label: '本次会话允许该连接变更', description: '当前会话内不再重复确认。' },
          { label: '拒绝', description: '拒绝本次请求。' },
        ],
      },
    ],
  }
}

function buildElevationConsent(): DesktopPendingInteraction {
  const sql = "INSERT INTO orders.items (name) VALUES ('elevated');"
  return {
    kind: 'question',
    key: 'q-db-elevate',
    questions: [
      {
        id: 'mydsh-database-consent:conn-1',
        header: '数据库权限提权',
        question: '当前权限不允许这次操作。是否临时提权并执行以下 1 条语句？',
        detail: [
          '- 连接：测试主库 (127.0.0.1:3306)',
          '- 权限：只读 → 数据读写',
          '',
          '```sql',
          sql,
          '```',
          '',
          encodeSqlPreview(sql),
        ].join('\n'),
        options: [
          { label: '提权并允许本次操作', description: '只授权本次调用中的全部操作执行一次。' },
          { label: '本次会话允许该提权', description: '当前会话内记住这次提权。' },
          { label: '拒绝', description: '拒绝本次请求。' },
        ],
      },
    ],
  }
}

describe('数据库确认卡片交互', () => {
  it('批量写操作与 DDL 合并为单张确认卡，隐藏通用跳过与自由输入，点击即提交单次授权', async () => {
    mockWorkspace.respondPendingInteraction.mockResolvedValue({ accepted: true })
    render(<PendingInteractionPanel interaction={buildMutationConsent(2)} />)

    expect(screen.getByLabelText('数据库变更确认')).toBeTruthy()
    const sqlPreview = screen.getByLabelText('待执行 SQL 语句').textContent ?? ''
    expect(sqlPreview).toContain('ALTER TABLE orders.audit_log')
    expect(sqlPreview).toContain("'```'")
    expect(screen.queryByRole('button', { name: '跳过此题' })).toBeNull()
    expect(screen.queryByPlaceholderText('输入你的回答')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '允许本次（全部 2 条）' }))
    await waitFor(() => {
      expect(mockWorkspace.respondPendingInteraction).toHaveBeenCalledWith({
        kind: 'question',
        sessionId: mockWorkspace.sessionId,
        key: 'q-db-1',
        answers: [
          {
            id: 'mydsh-database-consent:conn-1',
            selected: ['允许本次（全部 2 条）'],
          },
        ],
      })
    })
  })

  it('支持单次点击记住会话级变更授权，以及直接拒绝数据库操作', async () => {
    mockWorkspace.respondPendingInteraction.mockResolvedValue({ accepted: true })

    const sessionView = render(<PendingInteractionPanel interaction={buildMutationConsent(1)} />)
    fireEvent.click(screen.getByRole('button', { name: '本次会话允许该连接变更' }))
    await waitFor(() => {
      expect(mockWorkspace.respondPendingInteraction).toHaveBeenLastCalledWith({
        kind: 'question',
        sessionId: mockWorkspace.sessionId,
        key: 'q-db-1',
        answers: [
          {
            id: 'mydsh-database-consent:conn-1',
            selected: ['本次会话允许该连接变更'],
          },
        ],
      })
    })
    sessionView.unmount()

    render(<PendingInteractionPanel interaction={buildMutationConsent(1)} />)
    fireEvent.click(screen.getByRole('button', { name: '拒绝' }))
    await waitFor(() => {
      expect(mockWorkspace.respondPendingInteraction).toHaveBeenLastCalledWith({
        kind: 'question',
        sessionId: mockWorkspace.sessionId,
        key: 'q-db-1',
        answers: [
          {
            id: 'mydsh-database-consent:conn-1',
            selected: ['拒绝'],
          },
        ],
      })
    })
  })

  it('提权确认卡片展示权限升级路径，并可提交会话级提权响应', async () => {
    mockWorkspace.respondPendingInteraction.mockResolvedValue({ accepted: true })
    render(<PendingInteractionPanel interaction={buildElevationConsent()} />)

    expect(screen.getByLabelText('数据库权限提权')).toBeTruthy()
    expect(screen.getByText('权限：只读 → 数据读写')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '本次会话允许该提权' }))
    await waitFor(() => {
      expect(mockWorkspace.respondPendingInteraction).toHaveBeenLastCalledWith({
        kind: 'question',
        sessionId: mockWorkspace.sessionId,
        key: 'q-db-elevate',
        answers: [
          {
            id: 'mydsh-database-consent:conn-1',
            selected: ['本次会话允许该提权'],
          },
        ],
      })
    })
  })
})
