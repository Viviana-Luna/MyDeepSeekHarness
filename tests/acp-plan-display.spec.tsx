// @vitest-environment jsdom

/**
 * 验证反重力（Antigravity）与标准 ACP 执行计划的完整展示链路：
 * - `normalizeSessionUpdate` 与 `AcpTimelineStore` 正确提取 Antigravity `write_file`/`edit_file`
 *   生成的 `implementation_plan.md` 长文档（不受 4000 字符输入预览截断）与 `update_steps` / 标准 `plan`；
 * - 多轮修订按轮次生成独立计划卡片，不覆盖早期轮次，同一 `toolCallId` 的增量编辑不重复应用；
 * - 历史快照序列化与恢复保留计划正文与元数据；
 * - 前端轮次分组在轮次结束后保留 Plan 卡片直接可见，不被折叠进「执行过程」，且支持收起/展开交互。
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { AcpTimelineStore } from '../packages/acp/client/src/timeline-store.ts'
import {
  applyPlanTextEdits,
  extractPlanFromToolUpdate,
  extractPlanFromUpdate,
} from '../packages/acp/client/src/plan-extractor.ts'
import { buildCachedSessionSnapshot } from '../packages/acp/client/src/session-snapshots.ts'
import { normalizeSessionUpdate } from '../packages/acp/client/src/update-normalizer.ts'
import type { AcpSessionSummary, AcpTimelineItem } from '../packages/acp/client/types.d.ts'
import { AcpMessageList } from '../src/renderer/src/features/acp/AcpMessageList.tsx'
import { buildAcpDisplayEntries } from '../src/renderer/src/features/acp/acp-turn-grouping.ts'

afterEach(() => {
  cleanup()
})

const ANTIGRAVITY_PLAN_PATH =
  'C:\\Users\\demo\\.gemini\\antigravity-cli\\brain\\9a3e6c57\\implementation_plan.md'

function createSessionSummary(): AcpSessionSummary {
  return {
    id: 'acp-session-1',
    remoteSessionId: 'remote-plan-1',
    profileId: 'builtin-antigravity',
    profileName: 'Antigravity',
    projectId: 'ws-1',
    workspaceId: 'ws-1',
    cwd: 'E:\\Projects\\MyDeepSeekHarness',
    title: '规划实现方案',
    status: 'idle',
    enabledDomains: [],
    currentModelId: 'gemini-4-neon',
    availableModels: [],
    currentModeId: 'plan',
    availableModes: [],
    turbo: false,
    usage: null,
    error: null,
    updatedAt: 1_000,
  }
}

describe('反重力（Antigravity）与标准 ACP Plan 展示链路', () => {
  it('从 Antigravity write_file/edit_file 完整提取长计划文档，按轮次隔离且不误判普通文件', () => {
    const store = new AcpTimelineStore(() => undefined)
    const longDetail = '详细设计说明。'.repeat(700)
    const initialMarkdown = [
      '# Implementation Plan: Add Hello',
      '',
      '## Step 1',
      longDetail,
      '',
      '## Step 2',
      '验证 `hello.txt` 内容。',
    ].join('\n')

    store.append({ kind: 'user', id: 'u-1', text: '帮我制定计划', createdAt: 1 })
    store.appendThoughtChunk('正在分析需求')

    // 模拟真实 Antigravity `write_file` 的 in_progress 与 completed 两次推送。
    for (const status of ['in_progress', 'completed']) {
      const normalized = normalizeSessionUpdate({
        sessionId: 'remote-plan-1',
        update: {
          sessionUpdate: status === 'in_progress' ? 'tool_call' : 'tool_call_update',
          toolCallId: 'call-plan-1',
          name: 'write_file',
          status,
          kind: 'edit',
          title: `File ${ANTIGRAVITY_PLAN_PATH}`,
          locations: [{ path: ANTIGRAVITY_PLAN_PATH }],
          args: {
            ArtifactMetadata: {
              RequestFeedback: true,
              UserFacing: true,
              Summary: '新增 hello.txt 并执行两步验证。',
            },
            Content: initialMarkdown,
            Overwrite: true,
            Path: ANTIGRAVITY_PLAN_PATH,
          },
        },
      })
      expect(normalized.kind).toBe('tool')
      if (normalized.kind === 'tool') store.upsertToolCall(normalized)
    }

    // 写入普通项目文件不应触发 Plan 卡片更新。
    const normalWrite = normalizeSessionUpdate({
      sessionId: 'remote-plan-1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-readme',
        name: 'write_file',
        status: 'completed',
        kind: 'edit',
        args: {
          Path: 'E:\\Projects\\MyDeepSeekHarness\\README.md',
          Content: '# Ordinary Readme',
        },
      },
    })
    if (normalWrite.kind === 'tool') store.upsertToolCall(normalWrite)

    store.appendAssistantChunk('计划已经写好了，请确认。')
    store.finishStreaming()

    const firstTurnPlans = store.snapshot().filter(item => item.kind === 'plan')
    expect(firstTurnPlans).toHaveLength(1)
    const firstPlan = firstTurnPlans[0]!
    expect(firstPlan.kind).toBe('plan')
    if (firstPlan.kind === 'plan') {
      expect(firstPlan.title).toBe('Implementation Plan: Add Hello')
      expect(firstPlan.summary).toBe('新增 hello.txt 并执行两步验证。')
      expect(firstPlan.filePath).toBe(ANTIGRAVITY_PLAN_PATH)
      expect(firstPlan.markdown).toContain(longDetail)
      expect(firstPlan.markdown!.length).toBeGreaterThan(4_500)
    }

    // 第 2 轮使用 edit_file 修改同一计划文档时，应在当前新轮次生成更新后的计划且同一 toolCallId 不重复替换。
    store.append({ kind: 'user', id: 'u-2', text: '把第二步改成运行 vitest', createdAt: 2 })
    for (const status of ['in_progress', 'completed']) {
      const editUpdate = normalizeSessionUpdate({
        sessionId: 'remote-plan-1',
        update: {
          sessionUpdate: status === 'in_progress' ? 'tool_call' : 'tool_call_update',
          toolCallId: 'call-plan-edit-2',
          name: 'edit_file',
          status,
          kind: 'edit',
          args: {
            Path: ANTIGRAVITY_PLAN_PATH,
            Target: '验证 `hello.txt` 内容。',
            Replacement: '运行 `pnpm run test` 验证 `hello.txt`。',
          },
        },
      })
      if (editUpdate.kind === 'tool') store.upsertToolCall(editUpdate)
    }

    const allPlans = store.snapshot().filter(item => item.kind === 'plan')
    expect(allPlans).toHaveLength(2)
    const secondPlan = allPlans[1]!
    if (secondPlan.kind === 'plan') {
      expect(secondPlan.id).not.toBe(firstPlan.id)
      expect(secondPlan.markdown).toContain('运行 `pnpm run test` 验证 `hello.txt`。')
      expect(secondPlan.markdown).not.toContain('验证 `hello.txt` 内容。')
    }

    // 快照落盘与重新水合后，计划正文与摘要完整保留。
    const cached = buildCachedSessionSnapshot(createSessionSummary(), store.snapshot())
    expect(cached).not.toBeNull()
    const restored = new AcpTimelineStore(() => undefined)
    restored.hydrate(cached!.timeline)
    const restoredPlans = restored.snapshot().filter(item => item.kind === 'plan')
    expect(restoredPlans).toHaveLength(2)
    expect(restoredPlans[1]?.kind === 'plan' ? restoredPlans[1].markdown : '').toContain(
      'pnpm run test',
    )
  })

  it('兼容标准 ACP plan 通知（含 resource 内容块）与 update_steps 合并，不丢弃已有正文', () => {
    const store = new AcpTimelineStore(() => undefined)
    store.append({ kind: 'user', id: 'u-1', text: '整理步骤', createdAt: 1 })

    const planUpdate = normalizeSessionUpdate({
      sessionId: 'remote-plan-2',
      update: {
        sessionUpdate: 'plan',
        title: '发布前检查清单',
        content: {
          type: 'resource',
          resource: { uri: 'file:///plan.md', text: '先完成静态校验，再运行真实 Electron 验收。' },
        },
        steps: [
          { title: '运行 typecheck', status: 'completed' },
          { title: '运行 verify', status: 'in_progress' },
        ],
      },
    })
    expect(planUpdate.kind).toBe('plan')
    if (planUpdate.kind === 'plan') store.upsertPlan(planUpdate)

    const stepsTool = normalizeSessionUpdate({
      sessionId: 'remote-plan-2',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-steps-1',
        name: 'update_steps',
        status: 'completed',
        args: {
          steps: [
            { title: '运行 typecheck', status: 'done' },
            { title: '运行 verify', status: 'done' },
          ],
        },
      },
    })
    if (stepsTool.kind === 'tool') store.upsertToolCall(stepsTool)

    const plans = store.snapshot().filter(item => item.kind === 'plan')
    expect(plans).toHaveLength(1)
    const merged = plans[0]!
    if (merged.kind === 'plan') {
      expect(merged.title).toBe('发布前检查清单')
      expect(merged.markdown).toContain('真实 Electron 验收')
      expect(merged.entries).toEqual([
        { content: '运行 typecheck', status: 'done', priority: null },
        { content: '运行 verify', status: 'done', priority: null },
      ])
    }
  })

  it('轮次结束后将思考与工具折入执行过程，同时直接展开呈现 Plan 卡片并支持手动收起', () => {
    const timeline: AcpTimelineItem[] = [
      { kind: 'user', id: 'u-1', text: '给我一个两步计划', createdAt: 1 },
      { kind: 'thought', id: 't-1', text: '先检查目录', streaming: false, createdAt: 2 },
      {
        kind: 'tool',
        id: 'tool:c1',
        toolCallId: 'c1',
        toolName: 'write_file',
        title: 'implementation_plan.md',
        toolKind: 'edit',
        status: 'completed',
        inputPreview: '{}',
        outputText: null,
        diffs: [],
        updatedAt: 3,
      },
      {
        kind: 'plan',
        id: 'plan:1',
        title: '两步实现计划',
        summary: '先读 README，再补单测。',
        markdown: '## 阶段一\n阅读项目说明。\n\n## 阶段二\n编写单元测试。',
        filePath: ANTIGRAVITY_PLAN_PATH,
        entries: [
          { content: '阅读 README', status: 'completed', priority: null },
          { content: '编写测试', status: 'in_progress', priority: null },
        ],
        updatedAt: 4,
      },
      {
        kind: 'assistant',
        id: 'a-1',
        text: '计划已经写好了，请确认后我再开始修改代码。',
        streaming: false,
        createdAt: 5,
      },
    ]

    const grouped = buildAcpDisplayEntries(timeline, false)
    expect(grouped.map(entry => entry.kind)).toEqual(['item', 'turn-process', 'item', 'item'])
    expect(grouped[2]?.kind === 'item' ? grouped[2].item.kind : null).toBe('plan')

    render(
      <AcpMessageList
        sessionKey="acp-plan-view"
        items={timeline}
        projectCwd="E:\\Projects\\MyDeepSeekHarness"
        running={false}
      />,
    )

    // 轮次结束后，计划卡片默认完整可见，不被折叠在执行过程内。
    expect(screen.getByText('两步实现计划')).toBeTruthy()
    expect(screen.getByText('先读 README，再补单测。')).toBeTruthy()
    expect(screen.getByText('阅读项目说明。')).toBeTruthy()
    expect(screen.getByText('implementation_plan.md')).toBeTruthy()
    expect(screen.getByText('1 / 2')).toBeTruthy()
    expect(screen.getByText('阅读 README')).toBeTruthy()
    expect(screen.getByText('计划已经写好了，请确认后我再开始修改代码。')).toBeTruthy()

    // 点击卡片右上角收起按钮可折叠正文，再次点击恢复展开。
    fireEvent.click(screen.getByRole('button', { name: '收起执行计划' }))
    expect(screen.queryByText('阅读项目说明。')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '展开执行计划' }))
    expect(screen.getByText('阅读项目说明。')).toBeTruthy()
  })

  it('拒绝/待审批工具不写入计划，跨轮新计划不串味旧摘要，且水合后不重复应用编辑补丁', () => {
    const store = new AcpTimelineStore(() => undefined)
    store.append({ kind: 'user', id: 'u-1', text: '写第一版计划', createdAt: 1 })

    // pending（待审批）或 failed/cancelled 工具均不得提前写入计划。
    for (const status of ['pending', 'failed', 'cancelled']) {
      const blocked = normalizeSessionUpdate({
        sessionId: 'remote-plan-3',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: `call-blocked-${status}`,
          name: 'write_file',
          status,
          args: { Path: ANTIGRAVITY_PLAN_PATH, Content: '# 不应生效的计划' },
        },
      })
      if (blocked.kind === 'tool') store.upsertToolCall(blocked)
    }
    expect(store.snapshot().filter(item => item.kind === 'plan')).toHaveLength(0)

    // 首包通过 ArtifactMetadata 建立计划上下文，后续仅返回 diff 时仍可合并正文。
    const initialCall = normalizeSessionUpdate({
      sessionId: 'remote-plan-3',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call-diff-only',
        name: 'write_file',
        status: 'in_progress',
        args: {
          Path: 'C:\\Users\\demo\\.gemini\\antigravity-cli\\brain\\abc\\custom-spec.md',
          ArtifactMetadata: { RequestFeedback: true, Summary: '第一轮摘要' },
          Content: '# 第一轮计划\n\n第一段\n第一段',
        },
      },
    })
    if (initialCall.kind === 'tool') store.upsertToolCall(initialCall)

    const diffOnlyFollowUp = normalizeSessionUpdate({
      sessionId: 'remote-plan-3',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-diff-only',
        status: 'completed',
        content: [
          {
            type: 'diff',
            path: 'file:///C:/Users/demo/.gemini/antigravity-cli/brain/abc/custom-spec.md',
            newText: '# 第一轮计划（终稿）\n\n第一段\n第一段',
          },
        ],
      },
    })
    if (diffOnlyFollowUp.kind === 'tool') store.upsertToolCall(diffOnlyFollowUp)

    // 标题回退识别 update_steps（toolName 缺失但 title 为 update_steps）。
    const stepByTitle = normalizeSessionUpdate({
      sessionId: 'remote-plan-3',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-steps-title',
        title: 'update_steps',
        status: 'completed',
        args: { steps: [{ title: '步骤 A', status: 'done' }] },
      },
    })
    if (stepByTitle.kind === 'tool') store.upsertToolCall(stepByTitle)

    // 第 2 轮写入一份全新计划时，不得继承第 1 轮的旧摘要与旧步骤。
    store.append({ kind: 'user', id: 'u-2', text: '写全新第二轮计划', createdAt: 2 })
    const secondPlanWrite = normalizeSessionUpdate({
      sessionId: 'remote-plan-3',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-second-plan',
        name: 'write_file',
        status: 'completed',
        args: {
          Path: ANTIGRAVITY_PLAN_PATH,
          Content: '# 第二轮全新计划\n\n正文内容',
        },
      },
    })
    if (secondPlanWrite.kind === 'tool') store.upsertToolCall(secondPlanWrite)

    // 第 3 轮对另一不存在路径发起增量编辑，禁止兜底篡改前一份不同路径的计划。
    store.append({ kind: 'user', id: 'u-3', text: '改别的文件', createdAt: 3 })
    const mismatchedEdit = normalizeSessionUpdate({
      sessionId: 'remote-plan-3',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-other-edit',
        name: 'edit_file',
        status: 'completed',
        args: {
          Path: 'C:\\Users\\demo\\.gemini\\antigravity-cli\\brain\\xyz\\implementation_plan.md',
          Target: '正文内容',
          Replacement: '误改内容',
        },
      },
    })
    if (mismatchedEdit.kind === 'tool') store.upsertToolCall(mismatchedEdit)

    const plans = store.snapshot().filter(item => item.kind === 'plan')
    expect(plans).toHaveLength(2)
    expect(plans[0]?.kind === 'plan' ? plans[0].title : '').toBe('第一轮计划（终稿）')
    expect(plans[0]?.kind === 'plan' ? plans[0].entries : []).toHaveLength(1)
    expect(plans[1]?.kind === 'plan' ? plans[1].summary : undefined).toBeUndefined()
    expect(plans[1]?.kind === 'plan' ? plans[1].entries : []).toEqual([])

    // 水合恢复后重复投递已完成编辑工具调用，不重复应用。
    const restored = new AcpTimelineStore(() => undefined)
    restored.hydrate(store.snapshot())
    const replayEdit = normalizeSessionUpdate({
      sessionId: 'remote-plan-3',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-second-plan',
        name: 'edit_file',
        status: 'completed',
        args: {
          Path: ANTIGRAVITY_PLAN_PATH,
          Target: '正文内容',
          Replacement: '不该重复应用',
        },
      },
    })
    if (replayEdit.kind === 'tool') restored.upsertToolCall(replayEdit)
    const afterReplay = restored.snapshot().filter(item => item.kind === 'plan')
    expect(afterReplay).toHaveLength(2)
    expect(afterReplay[1]?.kind === 'plan' ? afterReplay[1].markdown : '').toContain('正文内容')
  })

  it('补丁替换支持 CRLF、顺序依赖、默认单次替换与多 diff 精准筛选，且空通知不生成空卡片', () => {
    // 默认只替换首次命中，allowMultiple 才全量替换，同时兼容 CRLF 与链式依赖编辑。
    const single = applyPlanTextEdits('第一行\r\nfoo\r\nfoo', [
      { target: 'foo', replacement: 'bar' },
      { target: 'bar\nfoo', replacement: 'done' },
    ])
    expect(single).toBe('第一行\ndone')

    const multi = applyPlanTextEdits('a\nb\na', [
      { target: 'a', replacement: 'x', allowMultiple: true },
    ])
    expect(multi).toBe('x\nb\nx')

    // 空 entries 且无正文的标准 plan 通知返回 null。
    expect(extractPlanFromUpdate({ sessionUpdate: 'plan', entries: [] })).toBeNull()

    // 多 diff 数组无显式 Path 时只挑选真正的计划 Markdown diff。
    const fromMultiDiff = extractPlanFromToolUpdate({
      toolCallId: 'c-diff',
      toolName: 'write_file',
      title: 'write_file',
      rawInput: {},
      locations: [],
      rawContent: [
        { type: 'diff', path: 'src/index.ts', newText: 'export const x = 1' },
        {
          type: 'diff',
          path: 'C:\\Users\\demo\\.gemini\\antigravity-cli\\brain\\1\\implementation_plan.md',
          newText: '# 正确命中的计划\n\n步骤说明',
        },
      ],
    })
    expect(fromMultiDiff?.title).toBe('正确命中的计划')
  })

  it('AcpMessageList 重渲染时保留计划卡片手动折叠态，无正文卡片隐藏折叠按钮', () => {
    const planItem: AcpTimelineItem = {
      kind: 'plan',
      id: 'plan:persist-1',
      title: '可折叠计划',
      markdown: '详细方案正文',
      entries: [],
      updatedAt: 1,
    }
    const emptyPlan: AcpTimelineItem = {
      kind: 'plan',
      id: 'plan:empty-1',
      title: '仅标题计划',
      entries: [],
      updatedAt: 2,
    }
    const { rerender } = render(
      <AcpMessageList
        sessionKey="acp-plan-persist"
        items={[planItem, emptyPlan]}
        projectCwd="E:\\Projects\\MyDeepSeekHarness"
        running={false}
      />,
    )

    expect(screen.getAllByRole('button', { name: /执行计划/u })).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: '收起执行计划' }))
    expect(screen.queryByText('详细方案正文')).toBeNull()

    rerender(
      <AcpMessageList
        sessionKey="acp-plan-persist"
        items={[{ ...planItem, markdown: '更新后的详细方案正文', updatedAt: 3 }, emptyPlan]}
        projectCwd="E:\\Projects\\MyDeepSeekHarness"
        running={false}
      />,
    )
    expect(screen.queryByText('更新后的详细方案正文')).toBeNull()
  })
})
