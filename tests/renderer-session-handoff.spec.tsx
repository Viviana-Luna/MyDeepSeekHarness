// @vitest-environment jsdom
/**
 * 「在新会话中继续」Orca 风格多选交接弹窗与 ACP 会话提及展开回归测试：
 * - 验证 `SessionHandoffDialog` 预扫描源会话 Plan 状态、支持多选交接上下文要素与多选目标执行器并行启动；
 * - 验证 `expandSessionReferencesForAcpPrompt` 自动展开原生 `dsh-session:` 与 ACP `acp:...` 提及并前置只读快照。
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { formatDesktopSessionMention } from '../src/shared/session-handoff.ts'
import { SessionHandoffDialog } from '../src/renderer/src/features/session-handoff/SessionHandoffDialog.tsx'
import { expandSessionReferencesForAcpPrompt } from '../src/renderer/src/features/session-handoff/useSessionReferenceSuggestions.ts'

afterEach(() => {
  cleanup()
  delete (window as { dshDesktop?: unknown }).dshDesktop
  vi.restoreAllMocks()
})

describe('SessionHandoffDialog 多选交接交互', () => {
  it('支持勾选交接要素、多选原生与 ACP 目标并上抛完整并行启动参数', async () => {
    const readSnapshot = vi.fn(async () => ({
      refId: 'sess-source-1',
      kind: 'native' as const,
      title: '支付模块重构',
      cwd: 'E:/Projects/Pay',
      updatedAt: 2000,
      totalTurns: 6,
      includedTurns: 4,
      omittedTurns: 2,
      omittedBytes: 120,
      summary: '已完成第一步',
      turns: [],
      planMarkdown: '1. 拆服务\n2. 补测试',
    }))
    ;(window as { dshDesktop?: unknown }).dshDesktop = {
      sessionHandoff: {
        listCandidates: vi.fn(async () => []),
        readSnapshot,
        buildHandoff: vi.fn(),
      },
    }

    const onLaunch = vi.fn(async () => undefined)
    const onCancel = vi.fn()

    render(
      <SessionHandoffDialog
        open
        source={{
          refId: 'sess-source-1',
          kind: 'native',
          title: '支付模块重构',
          projectId: 'proj-pay',
          cwd: 'E:/Projects/Pay',
        }}
        targets={[
          { id: 'native:default', kind: 'native', label: 'MyDSH 原生智能体', badge: '原生' },
          {
            id: 'acp:antigravity',
            kind: 'acp',
            label: 'Antigravity',
            badge: 'ACP 代理',
            profileId: 'antigravity',
          },
        ]}
        nativeModels={[
          {
            key: 'deepseek::reasoner',
            provider: 'deepseek',
            model: 'reasoner',
            label: 'DeepSeek R1',
          },
        ]}
        defaultModelKey="deepseek::reasoner"
        onCancel={onCancel}
        onLaunch={onLaunch}
      />,
    )

    await waitFor(() => {
      expect(readSnapshot).toHaveBeenCalledWith('sess-source-1', { maxTurns: 4, includePlan: true })
      expect(screen.getByText('源会话共 6 条对话')).toBeTruthy()
    })

    // 勾选未提交 Git Diff，并额外勾选第二个 ACP 目标执行器实现多选并行启动。
    fireEvent.click(screen.getByText('当前未提交 Git Diff'))
    fireEvent.click(screen.getByText('Antigravity'))
    fireEvent.change(screen.getByLabelText('补充交接指令（可选）'), {
      target: { value: '请接着完成第 2 步并跑测试' },
    })

    const submitButton = screen.getByRole('button', { name: '并行启动 2 个新会话' })
    fireEvent.click(submitButton)

    await waitFor(() => {
      expect(onLaunch).toHaveBeenCalledTimes(1)
    })
    expect(onLaunch).toHaveBeenCalledWith(
      expect.objectContaining({
        instructions: '请接着完成第 2 步并跑测试',
        elements: expect.objectContaining({
          includeSummary: true,
          includeRecentTurns: true,
          includePlan: true,
          includeGitDiff: true,
          includeSourceRef: true,
        }),
        targets: [
          expect.objectContaining({
            id: 'native:default',
            modelSelection: { provider: 'deepseek', model: 'reasoner' },
          }),
          expect.objectContaining({ id: 'acp:antigravity', profileId: 'antigravity' }),
        ],
      }),
    )
    expect(onCancel).toHaveBeenCalledTimes(1)
  })
})

describe('expandSessionReferencesForAcpPrompt 跨引擎提及展开', () => {
  it('自动解析原生提及与裸贴 ACP ID 并前置受限只读快照上下文', async () => {
    const readSnapshot = vi.fn(async (refId: string) => ({
      refId,
      kind: refId.startsWith('acp:') ? ('acp' as const) : ('native' as const),
      title: refId === 'sess-1' ? '旧后端讨论' : '前端评审',
      updatedAt: 1000,
      totalTurns: 2,
      includedTurns: 2,
      omittedTurns: 0,
      omittedBytes: 0,
      summary: `摘要:${refId}`,
      turns: [{ role: 'user' as const, text: '你好' }],
    }))
    ;(window as { dshDesktop?: unknown }).dshDesktop = {
      sessionHandoff: {
        listCandidates: vi.fn(async () => []),
        readSnapshot,
        buildHandoff: vi.fn(),
      },
    }

    const mention = formatDesktopSessionMention({
      refId: 'sess-1',
      kind: 'native',
      label: '旧后端讨论',
    })
    const expanded = await expandSessionReferencesForAcpPrompt(
      `请参考 ${mention} 和 acp:claude:r2 继续实现`,
    )
    expect(readSnapshot).toHaveBeenCalledTimes(2)
    expect(expanded).toContain('<referenced-sessions>')
    expect(expanded).toContain('摘要:sess-1')
    expect(expanded).toContain('摘要:acp:claude:r2')
    expect(expanded).toContain('请参考 @旧后端讨论 和 acp:claude:r2 继续实现')
  })
})
