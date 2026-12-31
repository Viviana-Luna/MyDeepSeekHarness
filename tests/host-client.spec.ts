/**
 * Host RPC 客户端核心白名单单元测试（运行在 Vitest Node 进程）：
 * 覆盖目标与子智能体固定操作及错误翻译、附件读取校验、待响应交互 `$events/result` 应答、
 * 会话归档/恢复/永久删除载荷边界、下线反馈动作移除以及操作白名单集合不变式；
 * 纯内存 `fetch` 桩测试，无真实网络访问。
 */
import { describe, expect, it, vi } from 'vitest'
import {
  DSH_HOST_OPERATIONS,
  callDshHost,
  respondDshInteraction,
} from '../src/main/host/host-client.ts'
import {
  HOST_TEST_URL,
  createHostErrorFetch,
  createHostMethodFetch,
  createHostOkFetch,
  extractCapturedRequest,
} from './helpers/host-client-fixture.ts'

describe('目标与子智能体固定 RPC 操作', () => {
  const goalRef = { id: 'goal-1', revision: 2 }
  const sampleGoal = {
    ...goalRef,
    objective: '核对插件',
    phase: 'paused',
    activation: 'disarmed',
    maxGoalRounds: 4,
    roundsStarted: 1,
    createdAt: 1,
    updatedAt: 2,
  }

  it('目标携带版本引用、子智能体携带父子标识与稳定 requestId 并仅调用固定接口', async () => {
    const fetchStub = createHostMethodFetch({
      'goals/get': sampleGoal,
      'goals/create': { ref: goalRef },
      'goals/edit': sampleGoal,
      'goals/pause': sampleGoal,
      'goals/resume': sampleGoal,
      'goals/complete': sampleGoal,
      'goals/clear': goalRef,
      'subagents/list': {
        entries: [
          {
            kind: 'child',
            id: '子会话',
            mode: 'continuable',
            label: '调查',
            activity: 'inactive',
            hasChildren: false,
          },
        ],
        parentAvailable: true,
      },
      'subagents/prompt': { messageId: '消息-1' },
      'subagents/interruptByUser': { accepted: true },
    })

    await callDshHost(HOST_TEST_URL, 'getSessionGoal', { sessionId: '父会话' }, fetchStub)
    await callDshHost(
      HOST_TEST_URL,
      'createSessionGoal',
      { sessionId: '父会话', objective: '核对插件', maxGoalRounds: 4 },
      fetchStub,
    )
    await callDshHost(
      HOST_TEST_URL,
      'editSessionGoal',
      { sessionId: '父会话', ref: goalRef, objective: '更新目标' },
      fetchStub,
    )
    await Promise.all(
      ['pauseSessionGoal', 'resumeSessionGoal', 'completeSessionGoal', 'clearSessionGoal'].map(op =>
        callDshHost(HOST_TEST_URL, op, { sessionId: '父会话', ref: goalRef }, fetchStub),
      ),
    )
    await expect(
      callDshHost(HOST_TEST_URL, 'listSessionSubagents', { parentSessionId: '父会话' }, fetchStub),
    ).resolves.toMatchObject({ parentAvailable: true })
    await callDshHost(
      HOST_TEST_URL,
      'promptSessionSubagent',
      {
        parentSessionId: '父会话',
        childSessionId: '子会话',
        text: '继续调查',
        delivery: 'queue',
        requestId: 'stable-request',
      },
      fetchStub,
    )
    await callDshHost(
      HOST_TEST_URL,
      'interruptSessionSubagent',
      { parentSessionId: '父会话', childSessionId: '子会话' },
      fetchStub,
    )

    const captured = fetchStub.mock.calls.map(
      ([, init]) => JSON.parse(init!.body as string) as { method: string; payload: unknown },
    )
    expect(captured[2]).toMatchObject({
      method: 'goals/edit',
      payload: { args: { agentId: '父会话', ref: goalRef, request: { objective: '更新目标' } } },
    })
    expect(captured[8]).toMatchObject({
      method: 'subagents/prompt',
      payload: {
        args: {
          request: {
            childSessionId: '子会话',
            requestId: 'stable-request',
            delivery: 'queue',
            content: [{ type: 'text', text: '继续调查' }],
          },
        },
      },
    })
    expect(captured[9]).toMatchObject({
      method: 'subagents/interruptByUser',
      payload: { args: { childSessionId: '子会话' } },
    })
  })

  it('拦截未知字段、非法版本与同会话互发，并准确翻译 HTTP 状态、业务冲突与中止信号', async () => {
    const unusedFetch = createHostOkFetch(sampleGoal)

    await expect(
      callDshHost(
        HOST_TEST_URL,
        'getSessionGoal',
        { sessionId: '父会话', endpoint: 'credentials/set' },
        unusedFetch,
      ),
    ).rejects.toThrow('未知字段')
    await expect(
      callDshHost(
        HOST_TEST_URL,
        'pauseSessionGoal',
        { sessionId: '父会话', ref: { ...goalRef, revision: -1 } },
        unusedFetch,
      ),
    ).rejects.toThrow('数字')
    await expect(
      callDshHost(
        HOST_TEST_URL,
        'promptSessionSubagent',
        { parentSessionId: '父会话', childSessionId: '父会话' },
        unusedFetch,
      ),
    ).rejects.toThrow('相同')
    expect(unusedFetch).not.toHaveBeenCalled()

    await expect(
      callDshHost(
        HOST_TEST_URL,
        'getSessionGoal',
        { sessionId: '父会话' },
        createHostOkFetch({ ...sampleGoal, activation: '伪造' }),
      ),
    ).rejects.toThrow('激活状态')
    await expect(
      callDshHost(
        HOST_TEST_URL,
        'listSessionSubagents',
        { parentSessionId: '父会话' },
        createHostOkFetch({ entries: [{ kind: 'child' }], parentAvailable: true }),
      ),
    ).rejects.toThrow('文本字段')

    const statusCases: ReadonlyArray<readonly [number, string]> = [
      [401, '未授权请求'],
      [403, '拒绝'],
      [404, '未提供'],
    ]
    await Promise.all(
      statusCases.map(([status, expectedText]) =>
        expect(
          callDshHost(
            HOST_TEST_URL,
            'getSessionGoal',
            { sessionId: '父会话' },
            async () => new Response(null, { status }),
          ),
        ).rejects.toThrow(expectedText),
      ),
    )

    await expect(
      callDshHost(
        HOST_TEST_URL,
        'pauseSessionGoal',
        { sessionId: '父会话', ref: goalRef },
        createHostErrorFetch({ code: 'GOAL_STALE_REVISION', message: 'stale' }),
      ),
    ).rejects.toThrow('目标已在其他位置更新')
    await expect(
      callDshHost(
        HOST_TEST_URL,
        'interruptSessionSubagent',
        { parentSessionId: '父会话', childSessionId: '子会话' },
        createHostErrorFetch({ code: 'subagent/unauthorized' }),
      ),
    ).rejects.toThrow('不属于当前父会话')

    await expect(
      callDshHost(
        HOST_TEST_URL,
        'getSessionGoal',
        { sessionId: '父会话' },
        async (_input, init) => {
          init?.signal?.throwIfAborted()
          return Response.json({})
        },
        undefined,
        AbortSignal.abort(),
      ),
    ).rejects.toThrow('插件请求已取消或超时')
  })
})

describe('会话附件、交互应答、归档与公开白名单边界', () => {
  it('读取会话图片附件返回 data URL，并拒绝内容与声明不符的伪造图片', async () => {
    const payload = { sessionId: '会话-1', attachmentId: '图片-1' }
    const validAttachment = {
      attachment: { attachmentId: '图片-1', mediaType: 'image/png' },
      data: 'iVBORw0KGgo=',
    }
    const okFetch = createHostOkFetch(validAttachment)

    await expect(
      callDshHost(HOST_TEST_URL, 'getSessionAttachment', payload, okFetch),
    ).resolves.toBe('data:image/png;base64,iVBORw0KGgo=')
    expect(extractCapturedRequest(okFetch).body.method).toBe('session/attachment')

    await expect(
      callDshHost(
        HOST_TEST_URL,
        'getSessionAttachment',
        payload,
        createHostOkFetch({ ...validAttachment, data: 'PHNjcmlwdD4=' }),
      ),
    ).rejects.toThrow()
  })

  it('待用户响应将审批与问答结果精准投递至固定 $events/result 并透传鉴权 Cookie', async () => {
    const recorded: Array<{ url: string; body: unknown; cookie: string | null }> = []
    const fetchStub = vi.fn<typeof fetch>(async (input, init) => {
      if (!(input instanceof URL) || typeof init?.body !== 'string') {
        throw new Error('缺少交互应答请求')
      }
      const parsed = JSON.parse(init.body) as { rpcId: string }
      recorded.push({
        url: input.href,
        body: parsed,
        cookie: new Headers(init.headers).get('cookie'),
      })
      return Response.json({ type: 'server-response', rpcId: parsed.rpcId, result: { ok: true } })
    })

    await expect(
      respondDshInteraction({
        targetUrl: HOST_TEST_URL,
        clientId: 'client-1',
        eventId: 'event-approval',
        outcome: { kind: 'result', value: 'allowed-once' },
        fetchImpl: fetchStub,
        cookie: 'dsh-auth=secret',
      }),
    ).resolves.toEqual({ accepted: true })

    await expect(
      respondDshInteraction({
        targetUrl: HOST_TEST_URL,
        clientId: 'client-1',
        eventId: 'event-question',
        outcome: { kind: 'result', value: { answers: [{ id: 'city', selected: ['北京'] }] } },
        fetchImpl: fetchStub,
        cookie: 'dsh-auth=secret',
      }),
    ).resolves.toEqual({ accepted: true })

    expect(recorded).toEqual([
      {
        url: 'http://127.0.0.1:3080/api/$events/result',
        cookie: 'dsh-auth=secret',
        body: expect.objectContaining({
          type: 'client-request',
          method: '$events/result',
          payload: {
            args: {
              clientId: 'client-1',
              eventId: 'event-approval',
              outcome: { kind: 'result', value: 'allowed-once' },
            },
          },
        }),
      },
      {
        url: 'http://127.0.0.1:3080/api/$events/result',
        cookie: 'dsh-auth=secret',
        body: expect.objectContaining({
          type: 'client-request',
          method: '$events/result',
          payload: {
            args: {
              clientId: 'client-1',
              eventId: 'event-question',
              outcome: {
                kind: 'result',
                value: { answers: [{ id: 'city', selected: ['北京'] }] },
              },
            },
          },
        }),
      },
    ])
  })

  it('会话归档、恢复与永久删除映射到各自固定接口并拦截所有未知字段', async () => {
    const archiveFetch = createHostOkFetch({ archivedSessionIds: ['旧会话', '会话-1'] })
    await expect(
      callDshHost(HOST_TEST_URL, 'archiveSession', { sessionId: '会话-1' }, archiveFetch),
    ).resolves.toEqual({ archivedSessionIds: ['旧会话', '会话-1'] })
    expect(extractCapturedRequest(archiveFetch)).toMatchObject({
      url: new URL('http://127.0.0.1:3080/api/mydshSessions/archiveSession'),
      body: {
        method: 'mydshSessions/archiveSession',
        payload: { args: { sessionId: '会话-1' } },
      },
    })

    const unarchiveFetch = createHostOkFetch({ archivedSessionIds: ['旧会话'] })
    await expect(
      callDshHost(HOST_TEST_URL, 'unarchiveSession', { sessionId: '会话-1' }, unarchiveFetch),
    ).resolves.toEqual({ archivedSessionIds: ['旧会话'] })
    expect(extractCapturedRequest(unarchiveFetch)).toMatchObject({
      body: {
        method: 'workspace/unarchiveSession',
        payload: { args: { request: { sessionId: '会话-1' } } },
      },
    })

    const deleteFetch = createHostOkFetch({ archivedSessionIds: [] })
    await expect(
      callDshHost(HOST_TEST_URL, 'deleteArchivedSession', { sessionId: '会话-1' }, deleteFetch),
    ).resolves.toEqual({ archivedSessionIds: [] })
    expect(extractCapturedRequest(deleteFetch)).toMatchObject({
      body: {
        method: 'mydshSessions/deleteArchivedSession',
        payload: { args: { sessionId: '会话-1' } },
      },
    })

    const rejectedFetch = createHostOkFetch({ archivedSessionIds: [] })
    await expect(
      callDshHost(
        HOST_TEST_URL,
        'archiveSession',
        { sessionId: '会话-1', endpoint: 'workspace.delete' },
        rejectedFetch,
      ),
    ).rejects.toThrow('会话归档请求包含未知字段 endpoint')
    await expect(
      callDshHost(
        HOST_TEST_URL,
        'unarchiveSession',
        { sessionId: '会话-1', path: '/不可访问' },
        rejectedFetch,
      ),
    ).rejects.toThrow('会话归档请求包含未知字段 path')
    await expect(
      callDshHost(
        HOST_TEST_URL,
        'deleteArchivedSession',
        { sessionId: '会话-1', path: '/不可访问' },
        rejectedFetch,
      ),
    ).rejects.toThrow('会话归档请求包含未知字段 path')
    expect(rejectedFetch).not.toHaveBeenCalled()
  })

  it('只暴露固定产品动作，屏蔽已下线的消息反馈和底层原始 RPC 路径', async () => {
    expect(DSH_HOST_OPERATIONS).toEqual(
      expect.arrayContaining([
        'getSessionModels',
        'selectSessionModel',
        'selectPermissionPreset',
        'listSessionCommands',
        'listFileReferences',
        'listSessionSkills',
        'executeSessionCommand',
        'describeSettings',
        'mutateSettings',
        'setCredential',
        'listModelProviders',
        'listHostModels',
        'listAgentPresets',
        'listHostPlugins',
        'archiveSession',
        'listWorkspaces',
        'pickWorkspaceDirectory',
        'createWorkspace',
        'renameWorkspace',
        'removeWorkspace',
        'reorderWorkspace',
        'createSessionForWorkspace',
      ]),
    )

    const forbiddenNames = [
      'commands/execute',
      'command.list',
      'command.execute',
      'settings.replace',
      'credentials.set',
      'listMessageFeedback',
      'putMessageFeedback',
      'deleteMessageFeedback',
    ]
    for (const forbidden of forbiddenNames) {
      expect(DSH_HOST_OPERATIONS).not.toContain(forbidden)
    }

    const rejectedFetch = createHostOkFetch({ ok: true, value: { items: [] } })
    await Promise.all(
      ['listMessageFeedback', 'putMessageFeedback', 'deleteMessageFeedback'].map(op =>
        expect(
          callDshHost(HOST_TEST_URL, op, { sessionId: '会话-1' }, rejectedFetch),
        ).rejects.toThrow(),
      ),
    )
    expect(rejectedFetch).not.toHaveBeenCalled()
  })
})
