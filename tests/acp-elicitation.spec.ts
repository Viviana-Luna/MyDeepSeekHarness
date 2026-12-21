/** 测试 ACP `elicitation/create` 握手能力声明、表单 Schema 解析、回答编码与挂起队列取消清理。 */
import { describe, expect, it } from 'vitest'
import type { AcpSessionEvent } from '../packages/acp/client/types.d.ts'
import {
  AcpElicitationQueue,
  buildElicitationResponse,
  parseElicitationRequest,
} from '../packages/acp/client/src/elicitation.ts'
import { buildInitializeParams } from '../packages/acp/client/src/probe.ts'

describe('ACP elicitation/create 协议适配', () => {
  it('initialize 握手参数显式声明 clientCapabilities.elicitation.form', () => {
    const params = buildInitializeParams()
    expect(params).toMatchObject({
      protocolVersion: 1,
      clientCapabilities: {
        elicitation: {
          form: {},
        },
      },
    })
  })

  it('解析 Antigravity ask_question 风格的单选/多选 + _other 表单并精确编码回传', () => {
    const parsed = parseElicitationRequest('elicit-1', {
      sessionId: 'remote-1',
      mode: 'form',
      message: 'The agent has 2 questions.',
      requestedSchema: {
        type: 'object',
        properties: {
          q1: {
            type: 'string',
            title: 'Java 后端目录树你想按哪种风格重编?',
            oneOf: [
              { const: '1', title: '(Recommended) 方案 A: 经典 Spring Boot 分层' },
              { const: '2', title: '方案 B: 领域内部分层' },
            ],
          },
          q1_other: {
            type: 'string',
            title: 'Other',
            description: 'Optional free-form answer to: Java 后端目录树你想按哪种风格重编?',
          },
          q2: {
            type: 'array',
            title: '确认需要清理的文件项',
            items: {
              anyOf: [
                { const: '1', title: '(Recommended) 删除 crates/' },
                { const: '2', title: '删除 target/' },
                { const: '3', title: '删除旧库备份' },
              ],
            },
          },
          q2_other: {
            type: 'string',
            title: 'Other',
            description: 'Optional free-form answer to: 确认需要清理的文件项',
          },
        },
      },
    })

    expect(parsed).not.toBeNull()
    expect(parsed!.view.source).toBe('acp-elicitation')
    expect(parsed!.view.questions).toHaveLength(2)
    expect(parsed!.view.questions[0]).toMatchObject({
      id: 'q1',
      multiSelect: false,
      allowCustomText: true,
      options: [
        { value: '1', label: '(Recommended) 方案 A: 经典 Spring Boot 分层', description: null },
        { value: '2', label: '方案 B: 领域内部分层', description: null },
      ],
    })
    expect(parsed!.view.questions[1]).toMatchObject({
      id: 'q2',
      multiSelect: true,
      allowCustomText: true,
    })

    const accepted = buildElicitationResponse(parsed!, false, [
      { id: 'q1', selected: ['1'], customText: null },
      { id: 'q2', selected: ['1', '2'], customText: '保留 myhoney.db' },
    ])
    expect(accepted).toEqual({
      action: 'accept',
      content: {
        q1: '1',
        q2: ['1', '2'],
        q2_other: '保留 myhoney.db',
      },
    })

    // 单选仅填写自定义“其他回答”时不回传选项键，仅回传 _other。
    const customOnly = buildElicitationResponse(parsed!, false, [
      { id: 'q1', selected: [], customText: '自定义模块结构' },
      { id: 'q2', selected: [], customText: null },
    ])
    expect(customOnly).toEqual({
      action: 'accept',
      content: {
        q1_other: '自定义模块结构',
      },
    })

    expect(buildElicitationResponse(parsed!, true, [])).toEqual({ action: 'cancel' })
  })

  it('兼容通用 JSON Schema（enum/enumNames、boolean、integer、number、required）并拒绝非 form 模式', () => {
    expect(
      parseElicitationRequest('url-1', {
        mode: 'url',
        message: 'Open login',
        url: 'https://example.com',
      }),
    ).toBeNull()

    const parsed = parseElicitationRequest('generic-1', {
      mode: 'form',
      message: '请配置部署参数',
      requestedSchema: {
        type: 'object',
        required: ['strategy', 'port'],
        properties: {
          strategy: {
            type: 'string',
            title: '部署策略',
            enum: ['safe', 'fast'],
            enumNames: ['稳妥发布', '快速发布'],
          },
          dryRun: {
            type: 'boolean',
            title: '是否仅试运行',
          },
          port: {
            type: 'integer',
            title: '监听端口',
          },
          ratio: {
            type: 'number',
            title: '灰度比例',
          },
        },
      },
    })

    expect(parsed).not.toBeNull()
    expect(parsed!.view.questions.map(q => ({ id: q.id, required: q.required }))).toEqual([
      { id: 'strategy', required: true },
      { id: 'dryRun', required: false },
      { id: 'port', required: true },
      { id: 'ratio', required: false },
    ])

    expect(
      buildElicitationResponse(parsed!, false, [
        { id: 'strategy', selected: ['safe'], customText: null },
        { id: 'dryRun', selected: ['true'], customText: null },
        { id: 'port', selected: [], customText: '8080' },
        { id: 'ratio', selected: [], customText: '0.25' },
      ]),
    ).toEqual({
      action: 'accept',
      content: {
        strategy: 'safe',
        dryRun: true,
        port: 8080,
        ratio: 0.25,
      },
    })
  })

  it('AcpElicitationQueue 正确处理提交、cancelAll、AbortSignal 与非表单模式降级', async () => {
    const events: AcpSessionEvent[] = []
    const queue = new AcpElicitationQueue(event => events.push(event))

    const declined = await queue.request({
      params: { mode: 'url', message: 'oauth' },
      signal: new AbortController().signal,
      closed: false,
    })
    expect(declined).toEqual({ action: 'decline' })

    const controller1 = new AbortController()
    const pending1 = queue.request({
      params: {
        mode: 'form',
        message: '确认选项',
        requestedSchema: {
          type: 'object',
          properties: {
            choice: { type: 'string', title: '选哪一个？', enum: ['a', 'b'] },
          },
        },
      },
      signal: controller1.signal,
      closed: false,
    })

    const snap = queue.snapshot()
    expect(snap).toHaveLength(1)
    const id1 = snap[0]!.interactionId
    expect(
      events.some(e => e.type === 'interaction-added' && e.interaction.interactionId === id1),
    ).toBe(true)

    expect(queue.respond(id1, false, [{ id: 'choice', selected: ['b'], customText: null }])).toBe(
      true,
    )
    await expect(pending1).resolves.toEqual({ action: 'accept', content: { choice: 'b' } })
    expect(queue.snapshot()).toEqual([])

    const controller2 = new AbortController()
    const pending2 = queue.request({
      params: {
        mode: 'form',
        message: '中断测试',
        requestedSchema: {
          type: 'object',
          properties: { note: { type: 'string', title: '备注' } },
        },
      },
      signal: controller2.signal,
      closed: false,
    })
    controller2.abort()
    await expect(pending2).resolves.toEqual({ action: 'cancel' })

    const pending3 = queue.request({
      params: {
        mode: 'form',
        message: '批量取消测试',
        requestedSchema: {
          type: 'object',
          properties: { note: { type: 'string', title: '备注' } },
        },
      },
      signal: new AbortController().signal,
      closed: false,
    })
    queue.cancelAll()
    await expect(pending3).resolves.toEqual({ action: 'cancel' })
  })
})
