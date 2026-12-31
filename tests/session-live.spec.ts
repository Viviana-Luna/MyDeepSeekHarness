/**
 * 会话实时帧解析与插件投影缓存单元测试（运行在 Vitest Node 进程）：
 * 覆盖 `PluginProjectionCache` 水位合并与预算裁剪，以及 `parseDesktopSessionFrame`
 * 对排队消息、权限/标题/模型/自定义投影、命令生命周期事件与待响应交互的安全白名单收窄；
 * 纯内存测试，无外部副作用。
 */
import { describe, expect, it } from 'vitest'
import {
  PROJECTION_VALUE_MAX_BYTES,
  PluginProjectionCache,
  parsePluginProjectionChange,
} from '../src/shared/plugin-projections.ts'
import {
  DESKTOP_QUEUE_EDIT_MAX_BYTES,
  parseDesktopSessionFrame,
} from '../src/shared/session-live.ts'

function parseSingleQueuedFrame(content: unknown[], id = '消息-1') {
  return parseDesktopSessionFrame({
    type: 'session/queue',
    sessionId: '会话-1',
    items: [{ id, placement: 'queued', message: { content } }],
  })
}

function buildPlanReviewRequestFrame(callId: unknown) {
  return {
    type: 'question/requested',
    sessionId: '会话-1',
    questions: [
      {
        id: 'plan-review',
        question: '审阅计划',
        detail: '# 计划',
        options: [{ label: 'Approve' }],
        intent: { kind: 'plan-review', approve: 'Approve', callId, internal: '丢弃' },
      },
    ],
  }
}

describe('插件投影缓存合并与容量治理', () => {
  it('按会话和单键序号合并快照与增量，忽略乱序旧帧并支持按新快照清空与重置', () => {
    const cache = new PluginProjectionCache()
    const applyChange = (
      kind: 'snapshot' | 'patch',
      asOfSeq: number,
      values: Record<string, unknown>,
      sessionId = '甲',
    ) => {
      const parsed = parsePluginProjectionChange({ kind, asOfSeq, values })
      if (!parsed) throw new Error('预期合法投影变更')
      cache.apply(sessionId, parsed)
    }

    applyChange('snapshot', -1, { 插件: null })
    applyChange('snapshot', 2, { 插件: '旧', 已删除: true })
    applyChange('patch', 5, { 插件: '新' })
    applyChange('patch', 5, { 另一个键: 10 })
    applyChange('snapshot', 3, { 插件: '迟到基线' })
    applyChange('patch', 4, { 插件: '迟到增量' })
    applyChange('snapshot', 1, { 插件: '乙' }, '乙')

    expect(cache.read('甲')?.values).toEqual({ 插件: '新', 另一个键: 10 })
    expect(cache.read('乙')?.values).toEqual({ 插件: '乙' })

    applyChange('snapshot', 6, {})
    expect(cache.read('甲')?.values).toEqual({})

    cache.clear()
    expect(cache.read('乙')).toBeUndefined()
  })

  it('过滤超大、循环引用、非有限数值及超键数上限项，同时按总容量淘汰新增项', () => {
    const cyclicObject: Record<string, unknown> = {}
    cyclicObject.self = cyclicObject
    const manyEntries = Object.fromEntries(
      Array.from({ length: 129 }, (_, idx) => [`key-${String(idx)}`, idx]),
    )

    const parsed = parsePluginProjectionChange({
      kind: 'snapshot',
      asOfSeq: -1,
      values: {
        超大值: '中'.repeat(PROJECTION_VALUE_MAX_BYTES),
        循环: cyclicObject,
        非有限值: Number.POSITIVE_INFINITY,
        ...manyEntries,
      },
    })

    expect(parsed).not.toBeNull()
    expect(Object.keys(parsed!.values)).toHaveLength(128)
    expect(parsed!.omitted).toBe(4)

    expect(parsePluginProjectionChange({ kind: 'patch', asOfSeq: -1, values: {} })).toBeNull()
    expect(parsePluginProjectionChange({ kind: 'snapshot', asOfSeq: -2, values: {} })).toBeNull()

    const cache = new PluginProjectionCache()
    for (let seq = 0; seq < 9; seq += 1) {
      const patch = parsePluginProjectionChange({
        kind: 'patch',
        asOfSeq: seq,
        values: { [`key-${String(seq)}`]: 'x'.repeat(PROJECTION_VALUE_MAX_BYTES - 2) },
      })
      cache.apply('甲', patch!)
    }

    expect(Object.keys(cache.read('甲')!.values)).toHaveLength(7)
    expect(cache.read('甲')?.omitted).toBe(2)
  })
})

describe('桌面会话排队消息安全投影', () => {
  it('按 UTF-8 字节上限判定可编辑文本，精确保留前后空白与多字节表情', () => {
    const exactBoundary = `  ${'😀'.repeat((DESKTOP_QUEUE_EDIT_MAX_BYTES - 4) / 4)}  `
    const editableFrame = parseSingleQueuedFrame([{ type: 'text', text: exactBoundary }])
    const editableItem =
      editableFrame?.type === 'session/queue' ? editableFrame.queue.items[0] : undefined
    expect(editableItem?.edit).toEqual({ kind: 'editable-text', text: exactBoundary })

    const oversizedFrame = parseSingleQueuedFrame([{ type: 'text', text: `${exactBoundary}a` }])
    const oversizedItem =
      oversizedFrame?.type === 'session/queue' ? oversizedFrame.queue.items[0] : undefined
    expect(oversizedItem?.edit).toEqual({ kind: 'read-only', reason: 'text-too-large' })
    expect(oversizedItem?.previewTruncated).toBe(true)
  })

  it('多文本块仅生成只读预览，不暴露拼接文本作为可回写正文', () => {
    const frame = parseSingleQueuedFrame([
      { type: 'text', text: '第一块' },
      { type: 'text', text: '第二块' },
    ])
    const item = frame?.type === 'session/queue' ? frame.queue.items[0] : undefined

    expect(item).toMatchObject({
      preview: '第一块\n第二块',
      previewTruncated: false,
      edit: { kind: 'read-only', reason: 'multiple-blocks' },
    })
  })

  it('队列超出可见容量时保留队首 200 条并准确标注截断数量', () => {
    const frame = parseDesktopSessionFrame({
      type: 'session/queue',
      sessionId: '会话-1',
      items: Array.from({ length: 201 }, (_, idx) => ({
        id: `消息-${String(idx)}`,
        placement: 'queued',
        message: { content: [{ type: 'text', text: `内容-${String(idx)}` }] },
      })),
    })

    expect(frame).toMatchObject({
      type: 'session/queue',
      queue: { totalCount: 201, omittedCount: 1, truncated: true },
    })
    if (frame?.type !== 'session/queue') {
      throw new Error('未生成队列快照')
    }
    expect(frame.queue.items).toHaveLength(200)
    expect(frame.queue.items[0]?.id).toBe('消息-0')
    expect(frame.queue.items.at(-1)?.id).toBe('消息-199')
  })

  it('图文混排排队消息生成图片计数预览并保留可撤回回填元数据', () => {
    const attachment = {
      attachmentId: 'att-img-1',
      name: '报错截图.png',
      mediaType: 'image/png',
      width: 800,
      height: 600,
      bytes: 4096,
    }
    const frame = parseSingleQueuedFrame(
      [
        { type: 'image', attachment },
        { type: 'text', text: '帮忙看下这个报错' },
      ],
      '带图消息-1',
    )
    const item = frame?.type === 'session/queue' ? frame.queue.items[0] : undefined

    expect(item).toMatchObject({
      preview: '[1 张图片] 帮忙看下这个报错',
      edit: { kind: 'read-only', reason: 'non-text' },
      recallable: true,
      recallText: '帮忙看下这个报错',
      recallImages: [attachment],
    })
  })
})

describe('会话投影帧白名单收窄', () => {
  it('裁切权限、标题与模型选择投影的内部字段，仅保留前端展示所需结构', () => {
    expect(
      parseDesktopSessionFrame({
        type: 'session/projection',
        sessionId: '会话-1',
        key: 'permissions',
        seq: 8,
        value: {
          currentValue: 'workspace-write',
          options: [
            {
              value: 'workspace-write',
              name: 'Workspace Write',
              description: '工作区内可写',
              internal: '丢弃',
            },
            { value: 'danger-full-access', name: 'Full Access' },
          ],
          internal: '丢弃',
        },
      }),
    ).toEqual({
      type: 'session/permissions',
      sessionId: '会话-1',
      seq: 8,
      value: {
        currentValue: 'workspace-write',
        options: [
          { value: 'workspace-write', name: 'Workspace Write', description: '工作区内可写' },
          { value: 'danger-full-access', name: 'Full Access' },
        ],
      },
    })

    expect(
      parseDesktopSessionFrame({
        type: 'session/projection',
        sessionId: '会话-1',
        key: 'title',
        seq: 11,
        value: '固定标题',
        internal: '不外发',
      }),
    ).toEqual({
      type: 'session/title',
      sessionId: '会话-1',
      seq: 11,
      title: '固定标题',
    })

    expect(
      parseDesktopSessionFrame({
        type: 'session/projection',
        sessionId: '会话-1',
        key: 'modelSelection',
        seq: 12,
        value: {
          lastUsed: { provider: '旧提供方', model: '旧模型', internal: '丢弃' },
          next: {
            provider: '新提供方',
            model: '新模型',
            reasoningEffort: 'high',
            internal: '丢弃',
          },
          internal: '丢弃',
        },
      }),
    ).toEqual({
      type: 'session/model-selection',
      sessionId: '会话-1',
      seq: 12,
      value: {
        next: { provider: '新提供方', model: '新模型', reasoningEffort: 'high' },
      },
    })
  })

  it('有界转发插件自定义投影，允许缺省选项的权限帧并拦截非法模型或权限载荷', () => {
    expect(
      parseDesktopSessionFrame({
        type: 'session/projection',
        sessionId: '会话-1',
        key: '任意投影',
        seq: 9,
        value: { progress: '正在执行' },
      }),
    ).toEqual({
      type: 'session/plugin-projections',
      sessionId: '会话-1',
      change: {
        kind: 'patch',
        asOfSeq: 9,
        values: { 任意投影: { progress: '正在执行' } },
        omitted: 0,
      },
    })

    // 核心权限投影仅发布当前值时无 options 字段，属于合法增量形态。
    expect(
      parseDesktopSessionFrame({
        type: 'session/projection',
        sessionId: '会话-1',
        key: 'permissions',
        seq: 9,
        value: { currentValue: 'workspace-write' },
      }),
    ).toEqual({
      type: 'session/permissions',
      sessionId: '会话-1',
      seq: 9,
      value: { currentValue: 'workspace-write' },
    })

    const rejectedProjections = [
      { key: 'modelSelection', value: { next: { provider: '', model: '伪造模型' } } },
      { key: 'permissions', value: { currentValue: '' } },
      {
        key: 'permissions',
        value: { currentValue: 'workspace-write', options: [{ value: 'workspace-write' }] },
      },
    ]
    for (const candidate of rejectedProjections) {
      expect(
        parseDesktopSessionFrame({
          type: 'session/projection',
          sessionId: '会话-1',
          seq: 9,
          ...candidate,
        }),
      ).toBeNull()
    }
  })
})

describe('命令生命周期事件与待响应交互白名单', () => {
  it('收窄 command/run 与 command/done 载荷并拒绝伪造来源或越界源事件序号', () => {
    expect(
      parseDesktopSessionFrame({
        type: 'session/event',
        sessionId: '会话-1',
        event: {
          type: 'command/run',
          seq: 10,
          time: 1_700_000_000_000,
          data: {
            commandId: 'command-1',
            name: 'compact',
            args: '  当前会话',
            source: { kind: 'user', account: '不外发' },
            attachments: [{ data: '不外发' }],
          },
          transport: '不外发',
        },
      }),
    ).toEqual({
      type: 'session/event',
      sessionId: '会话-1',
      event: {
        type: 'command/run',
        seq: 10,
        time: 1_700_000_000_000,
        data: {
          commandId: 'command-1',
          name: 'compact',
          args: '  当前会话',
          source: { kind: 'user' },
        },
      },
    })

    expect(
      parseDesktopSessionFrame({
        type: 'session/event',
        sessionId: '会话-1',
        event: {
          type: 'command/done',
          seq: 12,
          time: 1_700_000_000_100,
          data: {
            commandId: 'command-1',
            kind: 'success',
            text: '完成',
            sourceEventSeq: 11,
            internal: '不外发',
          },
        },
      }),
    ).toEqual({
      type: 'session/event',
      sessionId: '会话-1',
      event: {
        type: 'command/done',
        seq: 12,
        time: 1_700_000_000_100,
        data: {
          commandId: 'command-1',
          kind: 'success',
          text: '完成',
          sourceEventSeq: 11,
        },
      },
    })

    const rejectedEvents = [
      {
        type: 'command/run',
        seq: 10,
        data: { commandId: 'command-1', name: '../escape', source: { kind: 'user' } },
      },
      {
        type: 'command/run',
        seq: 10,
        data: { commandId: 'command-1', name: 'compact', source: { kind: 'model' } },
      },
      {
        type: 'command/done',
        seq: 12,
        data: { commandId: 'command-1', kind: 'success', sourceEventSeq: 12 },
      },
      {
        type: 'command/done',
        seq: 12,
        data: { commandId: 'command-1', kind: 'error', sourceEventSeq: 1 },
      },
    ]
    for (const badEvent of rejectedEvents) {
      expect(
        parseDesktopSessionFrame({
          type: 'session/event',
          sessionId: '会话-1',
          event: { ...badEvent, time: 1_700_000_000_000 },
        }),
      ).toBeNull()
    }
  })

  it('校验计划审阅 callId 边界，收窄提问/审批请求并解析权威结束帧', () => {
    expect(
      parseDesktopSessionFrame(buildPlanReviewRequestFrame('调用-1'), 'rpc-plan'),
    ).toMatchObject({
      interaction: {
        questions: [{ intent: { kind: 'plan-review', approve: 'Approve', callId: '调用-1' } }],
      },
    })
    expect(
      parseDesktopSessionFrame(buildPlanReviewRequestFrame('x'.repeat(513)), 'rpc-plan'),
    ).toBeNull()
    expect(parseDesktopSessionFrame(buildPlanReviewRequestFrame(42), 'rpc-plan')).toBeNull()

    expect(
      parseDesktopSessionFrame(
        {
          type: 'question/requested',
          sessionId: '会话-1',
          questions: [
            {
              id: 'school_choice',
              header: '学校归属',
              question: '请选择学校',
              detail: '仅用于本次导入。',
              options: [
                {
                  label: '红明小学 (Recommended)',
                  description: '使用新学校代码',
                  internal: '丢弃',
                },
              ],
              multiSelect: false,
              internal: '丢弃',
            },
          ],
          internal: '丢弃',
        },
        'rpc-question-1',
      ),
    ).toEqual({
      type: 'session/interaction-requested',
      sessionId: '会话-1',
      interaction: {
        kind: 'question',
        key: 'question:rpc-question-1',
        questions: [
          {
            id: 'school_choice',
            header: '学校归属',
            question: '请选择学校',
            detail: '仅用于本次导入。',
            options: [{ label: '红明小学 (Recommended)', description: '使用新学校代码' }],
            multiSelect: false,
          },
        ],
      },
    })

    expect(
      parseDesktopSessionFrame(
        {
          type: 'approval/requested',
          sessionId: '会话-1',
          approvalId: '审批-1',
          toolName: 'Bash',
          callId: '调用-1',
          reason: '复制交付文件到 Downloads',
          command: '不得从审批帧外发',
        },
        'rpc-approval-1',
      ),
    ).toEqual({
      type: 'session/interaction-requested',
      sessionId: '会话-1',
      interaction: {
        kind: 'approval',
        key: 'approval:rpc-approval-1',
        approvalId: '审批-1',
        toolName: 'Bash',
        callId: '调用-1',
        reason: '复制交付文件到 Downloads',
      },
    })

    expect(
      parseDesktopSessionFrame({
        type: 'question/resolved',
        sessionId: '会话-1',
        questionRpcId: 'rpc-question-1',
        outcome: 'answered',
      }),
    ).toMatchObject({
      resolution: { kind: 'question', key: 'question:rpc-question-1', outcome: 'answered' },
    })

    expect(
      parseDesktopSessionFrame({
        type: 'approval/resolved',
        sessionId: '会话-1',
        approvalId: '审批-1',
        outcome: 'allowed-once',
      }),
    ).toMatchObject({
      resolution: { kind: 'approval', approvalId: '审批-1', outcome: 'allowed-once' },
    })

    expect(
      parseDesktopSessionFrame({
        type: 'question/requested',
        sessionId: '会话-1',
        questions: [{ id: '问题-1', question: '缺少 rpcId' }],
      }),
    ).toBeNull()
  })
})
