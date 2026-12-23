// @vitest-environment jsdom

/**
 * 验证 ACP 账号额度解析器、主进程参数校验、右侧浮岛「额度」分区与底部读数条展示逻辑。
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  isAccountQuotaSupportedProfile,
  parseAntigravityUsageJson,
  parseAntigravityUsageText,
} from '../packages/acp/client/src/quota.ts'
import { checkAcpArguments } from '../src/main/runtime/acp-arguments.ts'
import { AcpComposerReadings } from '../src/renderer/src/features/acp/AcpComposerReadings.tsx'
import type { AcpAccountQuotaSnapshot } from '../src/renderer/src/features/acp/acp-types.ts'
import {
  QuotaSection,
  formatQuotaResetLabel,
} from '../src/renderer/src/pages/workspace/components/rightpanel/chat-rightpanel/QuotaSection.tsx'

afterEach(cleanup)

const SAMPLE_AGY_USAGE_JSON = JSON.stringify({
  conversation_id: '',
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      description: 'Within each group, models share a weekly limit and a 5-hour limit.',
      groups: [
        {
          name: 'Gemini Models',
          description: 'Models within this group: Gemini Neon, Gemini Carbon',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              description: 'Weekly limit remaining.',
              window: 'weekly',
              remaining_fraction: 0.9818,
              reset_time: '2026-12-28T09:18:42Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              description: 'Five hour limit remaining.',
              window: '5h',
              remaining_fraction: 0.8655,
              reset_time: '2026-12-21T13:03:02Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
          buckets: [
            {
              id: '3p-weekly',
              name: 'Weekly Limit Remaining',
              description: 'You have hit your weekly limit.',
              window: 'weekly',
              remaining_fraction: 0,
              reset_time: '2026-12-24T09:24:04Z',
            },
            {
              id: '3p-5h',
              name: 'Five Hour Limit Remaining',
              description: 'Disabled when weekly limit is hit.',
              window: '5h',
              disabled: true,
              remaining_fraction: 1,
            },
          ],
        },
      ],
    },
  },
})

describe('ACP 账号额度解析与校验', () => {
  it('正确解析 agy usage --json 中的分组比例、禁用态与重置时间', () => {
    const parsed = parseAntigravityUsageJson(SAMPLE_AGY_USAGE_JSON)
    expect(parsed).not.toBeNull()
    expect(parsed?.error).toBeNull()
    expect(parsed?.groups).toHaveLength(2)
    expect(parsed?.groups[0]).toMatchObject({
      name: 'Gemini Models',
      buckets: [
        { id: 'gemini-weekly', window: 'weekly', remainingPercent: 98, disabled: false },
        { id: 'gemini-5h', window: '5h', remainingPercent: 87, disabled: false },
      ],
    })
    expect(parsed?.groups[1]).toMatchObject({
      name: 'Claude and GPT models',
      buckets: [
        { id: '3p-weekly', window: 'weekly', remainingPercent: 0, disabled: false },
        { id: '3p-5h', window: '5h', remainingPercent: null, disabled: true },
      ],
    })
  })

  it('兼容解析纯文本制表符格式的 agy usage 输出并识别支持的引擎配置', () => {
    const groups = parseAntigravityUsageText(
      [
        'Gemini Models\tWeekly Limit Remaining\t98%\t2026-12-28T09:18:42Z',
        'Gemini Models\tFive Hour Limit Remaining\t87%\t2026-12-21T13:03:02Z',
        'Claude and GPT models\tFive Hour Limit Remaining\tdisabled\t',
      ].join('\n'),
    )
    expect(groups).toHaveLength(2)
    expect(groups[0]?.buckets[1]).toMatchObject({ window: '5h', remainingPercent: 87 })
    expect(groups[1]?.buckets[0]).toMatchObject({ disabled: true, remainingPercent: null })
    expect(isAccountQuotaSupportedProfile({ builtin: 'antigravity', command: 'agy' })).toBe(true)
    expect(isAccountQuotaSupportedProfile({ builtin: null, command: 'C:\\bin\\agy.exe' })).toBe(
      true,
    )
    expect(isAccountQuotaSupportedProfile({ builtin: null, command: 'custom-agent' })).toBe(false)
  })

  it('主进程参数校验接受合法 accountQuota 调用并拦截非法字段', () => {
    expect(() =>
      checkAcpArguments('accountQuota', { profileId: 'builtin-antigravity', force: true }),
    ).not.toThrow()
    expect(() =>
      checkAcpArguments('accountQuota', { profileId: 'builtin-antigravity', force: 'yes' }),
    ).toThrow(/额度刷新参数无效/u)
    expect(() => checkAcpArguments('accountQuota', { profileId: '../bad', force: false })).toThrow(
      /引擎配置标识无效/u,
    )
  })
})

describe('ACP 额度右侧浮岛与底部读数条展示', () => {
  it('按当前模型优先置顶对应分组、本地化窗口文案、展示已用尽/禁用态并支持手动刷新', () => {
    const onRefresh = vi.fn()
    const snapshot: AcpAccountQuotaSnapshot = {
      profileId: 'builtin-antigravity',
      supported: true,
      description: null,
      error: null,
      fetchedAt: Date.now(),
      groups: parseAntigravityUsageJson(SAMPLE_AGY_USAGE_JSON)!.groups,
    }
    const { container } = render(
      <QuotaSection
        quota={snapshot}
        supported
        currentModelName="Claude Sonnet 5.5"
        onRefresh={onRefresh}
      />,
    )

    const groups = [...container.querySelectorAll('[data-quota-current], .quotaGroup')]
    expect(groups[0]?.textContent).toContain('Claude / GPT 模型')
    expect(groups[0]?.getAttribute('data-quota-current')).toBe('true')
    expect(screen.getByText('当前')).toBeTruthy()
    expect(screen.getByText('0% · 已用尽')).toBeTruthy()
    expect(screen.getByText('暂不可用')).toBeTruthy()
    expect(screen.getByText('98%')).toBeTruthy()
    expect(screen.getByText('87%')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '刷新额度' }))
    expect(onRefresh).toHaveBeenCalledTimes(1)
  })

  it('将未来重置时间戳格式化为简洁中文倒计时，并在底部读数条附带当前模型额度', () => {
    const now = Date.parse('2026-12-21T10:24:00Z')
    expect(formatQuotaResetLabel('2026-12-21T13:03:02Z', now)?.short).toBe('2 小时 39 分钟后重置')
    expect(formatQuotaResetLabel('2026-12-28T09:18:42Z', now)?.short).toBe('6 天 22 小时后重置')

    const snapshot: AcpAccountQuotaSnapshot = {
      profileId: 'builtin-antigravity',
      supported: true,
      description: null,
      error: null,
      fetchedAt: now,
      groups: parseAntigravityUsageJson(SAMPLE_AGY_USAGE_JSON)!.groups,
    }
    render(
      <AcpComposerReadings
        usage={{
          contextUsed: 361_000,
          contextSize: 1_000_000,
          inputTokens: 1_000,
          outputTokens: 500,
          cachedReadTokens: null,
          totalTokens: 6_500_000,
          costAmount: null,
          costCurrency: null,
        }}
        quota={snapshot}
        currentModelName="Gemini Neon"
      />,
    )
    expect(screen.getByRole('button', { name: /Token 用量/u }).textContent).toContain('6.5M tok')
    expect(screen.getByRole('button', { name: '上下文占用 36%' }).textContent).toContain('36%')
    expect(screen.getByRole('button', { name: /账号额度/u }).textContent).toContain(
      '额度 周 98% · 5h 87%',
    )
  })

  it('ACP 底部读数胶囊支持逐项点开查看 Token/上下文/额度明细、手动刷新与 Escape 归还焦点', () => {
    const onRefreshQuota = vi.fn()
    const input = render(<textarea aria-label="ACP 验收输入框" />).getByRole('textbox')
    const snapshot: AcpAccountQuotaSnapshot = {
      profileId: 'builtin-antigravity',
      supported: true,
      description: null,
      error: null,
      fetchedAt: Date.parse('2026-12-21T10:24:00Z'),
      groups: parseAntigravityUsageJson(SAMPLE_AGY_USAGE_JSON)!.groups,
    }
    render(
      <AcpComposerReadings
        usage={{
          contextUsed: 20_200,
          contextSize: 1_000_000,
          inputTokens: 30_000,
          outputTokens: 8_900,
          cachedReadTokens: 12_000,
          totalTokens: 38_900,
          costAmount: 0.12,
          costCurrency: 'USD',
        }}
        quota={snapshot}
        currentModelName="Claude Sonnet 5.5"
        onRefreshQuota={onRefreshQuota}
        onRestoreFocus={() => {
          input.focus()
        }}
      />,
    )

    // 1. 点开 Token 用量胶囊，核对输入、缓存读取、输出、合计与费用明细。
    const usageButton = screen.getByRole('button', { name: /Token 用量/u })
    expect(usageButton.textContent).toContain('38.9K tok')
    expect(usageButton.textContent).toContain('$0.12')
    fireEvent.click(usageButton)
    const usageDialog = screen.getByRole('dialog', { name: 'Token 用量' })
    expect(usageDialog.textContent).toContain('缓存读取')
    expect(usageDialog.textContent).toContain('12,000 tok')
    expect(usageDialog.textContent).toContain('累计费用')
    expect(usageDialog.textContent).toContain('$0.12')

    // 2. 切换点开上下文占用胶囊，原弹窗自动收起。
    const contextButton = screen.getByRole('button', { name: '上下文占用 2%' })
    fireEvent.click(contextButton)
    expect(usageButton.getAttribute('aria-expanded')).toBe('false')
    expect(contextButton.getAttribute('aria-expanded')).toBe('true')
    const contextDialog = screen.getByRole('dialog', { name: '上下文占用' })
    expect(contextDialog.textContent).toContain('上下文已用 2%')
    expect(contextDialog.textContent).toContain('20,200 tok')
    expect(contextDialog.textContent).toContain('可用空间')

    // 3. 切换点开账号额度胶囊，当前模型分组置顶且可直接手动刷新额度。
    const quotaButton = screen.getByRole('button', { name: /账号额度/u })
    fireEvent.click(quotaButton)
    const quotaDialog = screen.getByRole('dialog', { name: '账号额度' })
    expect(quotaDialog.textContent).toContain('Claude / GPT 模型')
    expect(quotaDialog.textContent).toContain('0% · 已用尽')
    expect(quotaDialog.textContent).toContain('Gemini 模型')
    fireEvent.click(screen.getByRole('button', { name: '刷新额度' }))
    expect(onRefreshQuota).toHaveBeenCalledTimes(1)

    // 4. 按 Escape 关闭浮层并将焦点归还给输入框。
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: '账号额度' })).toBeNull()
    expect(document.activeElement).toBe(input)
  })

  it('ACP 底部读数条处理超窗警告、单模型额度回退与无数据不占位边界', () => {
    const emptyView = render(<AcpComposerReadings usage={null} quota={null} />)
    expect(document.querySelector('[data-composer-readings="true"]')).toBeNull()
    emptyView.unmount()

    render(
      <AcpComposerReadings
        usage={{
          contextUsed: 145_000,
          contextSize: 100_000,
          inputTokens: null,
          outputTokens: null,
          cachedReadTokens: null,
          totalTokens: null,
          costAmount: 0.005,
          costCurrency: 'USD',
        }}
        quota={null}
        currentModelName="Custom Model"
        models={[
          {
            id: 'custom-model',
            name: 'Custom Model',
            description: null,
            quota: { remainingPercent: 35, resetAt: null, label: null },
          },
        ]}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '上下文占用 145%' }))
    expect(screen.getByRole('dialog', { name: '上下文占用' }).textContent).toContain('超过标称窗口')

    fireEvent.click(screen.getByRole('button', { name: /模型额度/u }))
    const modelQuotaDialog = screen.getByRole('dialog', { name: '模型额度' })
    expect(modelQuotaDialog.textContent).toContain('Custom Model')
    expect(modelQuotaDialog.textContent).toContain('35%')

    fireEvent.click(screen.getByRole('button', { name: '会话费用：$0.0050' }))
    expect(screen.getByRole('dialog', { name: 'Token 用量' }).textContent).toContain('$0.0050')
  })
})
