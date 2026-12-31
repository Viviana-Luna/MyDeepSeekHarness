/**
 * Host RPC 客户端命令、Skill、消息发送、模型切换与权限预设单元测试（运行在 Vitest Node 进程）：
 * 校验复数路径命令/Skill 目录、十分钟执行超时、有界图片与 6 MiB 大图 Base64 校验、
 * 不支持图片错误翻译、模型目录与切换以及权限预设严格参数拼装；
 * 纯内存 `fetch` 桩测试，无真实网络访问。
 */
import { describe, expect, it, vi } from 'vitest'
import { SESSION_COMMAND_EXECUTION_TIMEOUT_MS, callDshHost } from '../src/main/host/host-client.ts'
import {
  HOST_TEST_URL,
  createHostErrorFetch,
  createHostOkFetch,
  extractCapturedRequest,
} from './helpers/host-client-fixture.ts'

describe('命令、Skill、消息发送、模型切换与权限预设契约', () => {
  it('命令与 Skill 目录使用复数路径、支持未匹配 undefined 与十分钟执行超时，并拦截非法入参与响应', async () => {
    const commandsFetch = createHostOkFetch([
      { name: 'compact', description: '压缩上下文', internal: '不外发' },
    ])
    await expect(
      callDshHost(HOST_TEST_URL, 'listSessionCommands', { sessionId: '会话-1' }, commandsFetch),
    ).resolves.toEqual([{ name: 'compact', description: '压缩上下文' }])
    expect(extractCapturedRequest(commandsFetch)).toMatchObject({
      url: new URL('http://127.0.0.1:3080/api/commands/list'),
      body: { method: 'commands/list', payload: { args: { agentId: '会话-1' } } },
    })

    const skillsFetch = createHostOkFetch({
      skills: [
        { name: 'review-code', description: '审查代码', modelInvocable: true, path: '/不得外发' },
      ],
    })
    await expect(
      callDshHost(HOST_TEST_URL, 'listSessionSkills', { sessionId: '会话-1' }, skillsFetch),
    ).resolves.toEqual([{ name: 'review-code', description: '审查代码', modelInvocable: true }])
    expect(extractCapturedRequest(skillsFetch)).toMatchObject({
      url: new URL('http://127.0.0.1:3080/api/skills/list'),
      body: { method: 'skills/list', payload: { args: { request: { sessionId: '会话-1' } } } },
    })

    const executeFetch = createHostOkFetch({
      commandId: 'command-1',
      result: { kind: 'success', text: '完成', sourceEventSeq: 7, hidden: '不外发' },
    })
    await expect(
      callDshHost(
        HOST_TEST_URL,
        'executeSessionCommand',
        { sessionId: '会话-1', line: '/compact  当前会话' },
        executeFetch,
      ),
    ).resolves.toEqual({
      commandId: 'command-1',
      result: { kind: 'success', text: '完成', sourceEventSeq: 7 },
    })
    expect(extractCapturedRequest(executeFetch)).toMatchObject({
      url: new URL('http://127.0.0.1:3080/api/commands/execute'),
      body: {
        method: 'commands/execute',
        payload: {
          args: { agentId: '会话-1', line: '/compact  当前会话', submittedAttachments: [] },
        },
      },
    })

    await expect(
      callDshHost(
        HOST_TEST_URL,
        'executeSessionCommand',
        { sessionId: '会话-1', line: '/unknown' },
        createHostOkFetch(undefined),
      ),
    ).resolves.toBeUndefined()
    await expect(
      callDshHost(
        HOST_TEST_URL,
        'listSessionCommands',
        { sessionId: '会话-1' },
        createHostOkFetch([{ name: '../escape', description: '非法' }]),
      ),
    ).rejects.toThrow('无效的命令名称')
    await expect(
      callDshHost(
        HOST_TEST_URL,
        'executeSessionCommand',
        { sessionId: '会话-1', line: '/compact' },
        createHostOkFetch({ commandId: 'command-1', result: { kind: 'error' } }),
      ),
    ).rejects.toThrow('无效的命令错误文本')

    const rejectedCommandInputs = [
      {
        operation: 'listSessionCommands' as const,
        payload: { sessionId: '会话-1', endpoint: 'credentials.set' },
        expectedError: '包含未知字段 endpoint',
      },
      {
        operation: 'listSessionSkills' as const,
        payload: { sessionId: '会话-1', cwd: '/不得指定' },
        expectedError: '包含未知字段 cwd',
      },
      {
        operation: 'executeSessionCommand' as const,
        payload: { sessionId: '会话-1', line: '不是 slash command' },
        expectedError: '必须是有效',
      },
      {
        operation: 'executeSessionCommand' as const,
        payload: { sessionId: '会话-1', line: '/compact', images: ['不得外发'] },
        expectedError: '包含未知字段 images',
      },
    ]
    await Promise.all(
      rejectedCommandInputs.map(async item => {
        const fetchStub = createHostOkFetch(undefined)
        await expect(
          callDshHost(HOST_TEST_URL, item.operation, item.payload, fetchStub),
        ).rejects.toThrow(item.expectedError)
        expect(fetchStub).not.toHaveBeenCalled()
      }),
    )

    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout')
    try {
      await callDshHost(
        HOST_TEST_URL,
        'listSessionCommands',
        { sessionId: '会话-1' },
        createHostOkFetch([]),
      )
      await callDshHost(
        HOST_TEST_URL,
        'executeSessionCommand',
        { sessionId: '会话-1', line: '/compact' },
        createHostOkFetch(undefined),
      )
      expect(timeoutSpy).toHaveBeenNthCalledWith(1, 15_000)
      expect(timeoutSpy).toHaveBeenNthCalledWith(2, SESSION_COMMAND_EXECUTION_TIMEOUT_MS)
      expect(SESSION_COMMAND_EXECUTION_TIMEOUT_MS).toBe(10 * 60 * 1_000)
    } finally {
      timeoutSpy.mockRestore()
    }
  })

  it('校验消息图片、6 MiB 大图 Base64 与不支持图片翻译，并核对模型切换及权限预设白名单', async () => {
    const promptFetch = createHostOkFetch({ accepted: true })
    await expect(
      callDshHost(
        HOST_TEST_URL,
        'promptSession',
        {
          sessionId: '会话-1',
          mode: 'queue',
          content: [
            { type: 'text', text: '检查截图' },
            { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=', name: '截图.png' },
          ],
          clientTimeZone: 'Asia/Shanghai',
        },
        promptFetch,
      ),
    ).resolves.toEqual({ accepted: true })
    expect(extractCapturedRequest(promptFetch)).toMatchObject({
      url: new URL('http://127.0.0.1:3080/api/session/prompt'),
      body: {
        method: 'session/prompt',
        payload: {
          args: {
            request: {
              sessionId: '会话-1',
              mode: 'queue',
              content: [
                { type: 'text', text: '检查截图' },
                { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=', name: '截图.png' },
              ],
              clientTimeZone: 'Asia/Shanghai',
              requestId: expect.any(String),
            },
          },
        },
      },
    })

    const badImages = [
      { type: 'image', mediaType: 'image/png', data: '不是Base64', name: '截图.png' },
      {
        type: 'image',
        mediaType: 'image/png',
        data: 'iVBORw0KGgo=',
        name: '/Users/test-user/截图.png',
      },
    ]
    await Promise.all(
      badImages.map(async image => {
        const fetchStub = createHostOkFetch({ accepted: true })
        await expect(
          callDshHost(
            HOST_TEST_URL,
            'promptSession',
            { sessionId: '会话-1', mode: 'queue', content: [image] },
            fetchStub,
          ),
        ).rejects.toThrow()
        expect(fetchStub).not.toHaveBeenCalled()
      }),
    )

    await expect(
      callDshHost(
        HOST_TEST_URL,
        'promptSession',
        {
          sessionId: '会话-1',
          mode: 'queue',
          content: [{ type: 'image', mediaType: 'image/png', data: 'aW1hZ2U=', name: '界面.png' }],
        },
        createHostErrorFetch({
          code: 'attachment-error',
          message: 'Model does not support image input.',
          details: { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' },
        }),
      ),
    ).rejects.toThrow('当前模型不支持图片，请切换支持图片的模型')

    const largeImageFetch = createHostOkFetch({ accepted: true })
    const largeImageBase64 = Buffer.alloc(6 * 1024 * 1024, 0x42).toString('base64')
    await expect(
      callDshHost(
        HOST_TEST_URL,
        'promptSession',
        {
          sessionId: '会话-大图',
          mode: 'queue',
          content: [
            { type: 'text', text: '分析这张大图' },
            {
              type: 'image',
              mediaType: 'image/png',
              data: largeImageBase64,
              name: 'retina-shot.png',
            },
          ],
        },
        largeImageFetch,
      ),
    ).resolves.toEqual({ accepted: true })
    expect(largeImageFetch).toHaveBeenCalledOnce()

    const modelsFetch = createHostOkFetch({
      default: { provider: 'p', model: 'm' },
      routableProviders: ['p'],
      groups: [],
      failures: [],
    })
    await callDshHost(
      HOST_TEST_URL,
      'getSessionModels',
      { sessionId: '会话-1', ignored: '不得外发' },
      modelsFetch,
    )
    expect(extractCapturedRequest(modelsFetch)).toMatchObject({
      url: new URL('http://127.0.0.1:3080/api/models/catalog'),
      body: { method: 'models/catalog', payload: { args: {} } },
    })

    const selectModelFetch = createHostOkFetch({
      selected: { provider: 'p', model: 'm', reasoningEffort: 'max' },
    })
    await callDshHost(
      HOST_TEST_URL,
      'selectSessionModel',
      { sessionId: '会话-1', provider: 'p', model: 'm', reasoningEffort: 'max', ignored: true },
      selectModelFetch,
    )
    expect(extractCapturedRequest(selectModelFetch)).toMatchObject({
      url: new URL('http://127.0.0.1:3080/api/session/selectModel'),
      body: {
        method: 'session/selectModel',
        payload: {
          args: {
            request: { sessionId: '会话-1', provider: 'p', model: 'm', reasoningEffort: 'max' },
          },
        },
      },
    })

    const permFetch = createHostOkFetch({ commandId: '命令-1', result: { kind: 'success' } })
    await callDshHost(
      HOST_TEST_URL,
      'selectPermissionPreset',
      { sessionId: '会话-1', preset: 'danger-full-access', line: '/任意命令' },
      permFetch,
    )
    expect(extractCapturedRequest(permFetch)).toMatchObject({
      url: new URL('http://127.0.0.1:3080/api/commands/execute'),
      body: {
        method: 'commands/execute',
        payload: {
          args: {
            agentId: '会话-1',
            line: '/permission danger-full-access',
            submittedAttachments: [],
          },
        },
      },
    })

    const badPermFetch = createHostOkFetch(undefined)
    await expect(
      callDshHost(
        HOST_TEST_URL,
        'selectPermissionPreset',
        { sessionId: '会话-1', preset: 'workspace-write /任意命令' },
        badPermFetch,
      ),
    ).rejects.toThrow('包含不支持的字符')
    expect(badPermFetch).not.toHaveBeenCalled()
  })
})
