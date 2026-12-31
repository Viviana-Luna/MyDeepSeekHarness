/**
 * Host RPC 客户端 Durable Workspace 与会话管理单元测试（运行在 Vitest Node 进程）：
 * 校验 Workspace 增删改排、选目录、建会话、重命名、分叉（含附加失败部分成功）、搜索、
 * 文件引用以及未知字段与直调 `listWorkspaces` 拦截；纯内存 `fetch` 桩测试，无真实网络访问。
 */
import { describe, expect, it } from 'vitest'
import { callDshHost } from '../src/main/host/host-client.ts'
import {
  HOST_TEST_URL,
  createHostErrorFetch,
  createHostOkFetch,
  extractCapturedRequest,
} from './helpers/host-client-fixture.ts'

const SAMPLE_WORKSPACE = {
  workspaceId: '工作区-1',
  path: '/Users/test-user/项目一',
  title: '项目一',
  sessionIds: ['会话-1'],
  createdAt: '2026-08-29T16:00:00.000Z',
  updatedAt: '2026-08-30T01:00:00.000Z',
}

describe('Durable Workspace 与会话操作 RPC 契约', () => {
  it('Workspace 增删改排、选目录、建会话、重命名、分叉、搜索与文件引用均收窄返回值并核对固定路径', async () => {
    const createFetch = createHostOkFetch({
      workspace: { ...SAMPLE_WORKSPACE, internal: '不外发' },
      created: true,
      internal: '不外发',
    })
    await expect(
      callDshHost(
        HOST_TEST_URL,
        'createWorkspace',
        { path: '/Users/test-user/项目一' },
        createFetch,
      ),
    ).resolves.toEqual({ workspace: SAMPLE_WORKSPACE, created: true })
    expect(extractCapturedRequest(createFetch)).toMatchObject({
      url: new URL('http://127.0.0.1:3080/api/workspace/create'),
      body: {
        method: 'workspace/create',
        payload: { args: { request: { path: '/Users/test-user/项目一' } } },
      },
    })

    const pickFetch = createHostOkFetch({ path: '/Users/test-user/项目一' })
    await expect(callDshHost(HOST_TEST_URL, 'pickWorkspaceDirectory', {}, pickFetch)).resolves.toBe(
      '/Users/test-user/项目一',
    )
    expect(extractCapturedRequest(pickFetch)).toMatchObject({
      url: new URL('http://127.0.0.1:3080/api/directoryPicker/pick'),
      body: { method: 'directoryPicker/pick', payload: { args: {} } },
    })
    await expect(
      callDshHost(HOST_TEST_URL, 'pickWorkspaceDirectory', {}, createHostOkFetch({ path: null })),
    ).resolves.toBeNull()

    const renamedWorkspace = { ...SAMPLE_WORKSPACE, title: '重命名项目' }
    const renameFetch = createHostOkFetch({ workspace: renamedWorkspace })
    await expect(
      callDshHost(
        HOST_TEST_URL,
        'renameWorkspace',
        { workspaceId: '工作区-1', title: '  重命名项目  ' },
        renameFetch,
      ),
    ).resolves.toEqual({ workspace: renamedWorkspace })
    expect(extractCapturedRequest(renameFetch)).toMatchObject({
      url: new URL('http://127.0.0.1:3080/api/workspace/rename'),
      body: {
        method: 'workspace/rename',
        payload: { args: { request: { workspaceId: '工作区-1', title: '重命名项目' } } },
      },
    })

    const removeFetch = createHostOkFetch({ deleted: true })
    await expect(
      callDshHost(HOST_TEST_URL, 'removeWorkspace', { workspaceId: '工作区-1' }, removeFetch),
    ).resolves.toEqual({ deleted: true })
    expect(extractCapturedRequest(removeFetch)).toMatchObject({
      url: new URL('http://127.0.0.1:3080/api/workspace/delete'),
      body: {
        method: 'workspace/delete',
        payload: { args: { request: { workspaceId: '工作区-1' } } },
      },
    })

    const reorderFetch = createHostOkFetch({ workspaceIds: ['工作区-1', '工作区-2'] })
    await expect(
      callDshHost(
        HOST_TEST_URL,
        'reorderWorkspace',
        { workspaceId: '工作区-1', beforeWorkspaceId: '工作区-2' },
        reorderFetch,
      ),
    ).resolves.toEqual({ workspaceIds: ['工作区-1', '工作区-2'] })
    expect(extractCapturedRequest(reorderFetch)).toMatchObject({
      url: new URL('http://127.0.0.1:3080/api/workspace/insertBefore'),
      body: {
        method: 'workspace/insertBefore',
        payload: {
          args: { request: { workspaceId: '工作区-1', beforeWorkspaceId: '工作区-2' } },
        },
      },
    })

    const appendFetch = createHostOkFetch({ workspaceIds: ['工作区-2', '工作区-1'] })
    await callDshHost(HOST_TEST_URL, 'reorderWorkspace', { workspaceId: '工作区-1' }, appendFetch)
    expect(extractCapturedRequest(appendFetch)).toMatchObject({
      body: { payload: { args: { request: { workspaceId: '工作区-1' } } } },
    })

    const createSessionFetch = createHostOkFetch({
      sessionId: '会话-2',
      agentPreset: 'standard',
      cwd: '/不得外发',
    })
    await expect(
      callDshHost(
        HOST_TEST_URL,
        'createSessionForWorkspace',
        { workspaceId: '工作区-1' },
        createSessionFetch,
      ),
    ).resolves.toEqual({ sessionId: '会话-2', agentPreset: 'standard' })
    expect(extractCapturedRequest(createSessionFetch)).toMatchObject({
      url: new URL('http://127.0.0.1:3080/api/session/create'),
      body: {
        method: 'session/create',
        payload: { args: { request: { workspaceId: '工作区-1' } } },
      },
    })

    const renameSessionFetch = createHostOkFetch({ title: '规范标题', seq: 17, internal: '不外发' })
    await expect(
      callDshHost(
        HOST_TEST_URL,
        'renameSession',
        { sessionId: '会话-1', title: '  规范标题  ' },
        renameSessionFetch,
      ),
    ).resolves.toEqual({ title: '规范标题', seq: 17 })
    expect(extractCapturedRequest(renameSessionFetch)).toMatchObject({
      url: new URL('http://127.0.0.1:3080/api/session/rename'),
      body: {
        method: 'session/rename',
        payload: { args: { request: { sessionId: '会话-1', title: '  规范标题  ' } } },
      },
    })

    const forkFetch = createHostOkFetch({ sessionId: '会话-分叉', internal: '不外发' })
    await expect(
      callDshHost(HOST_TEST_URL, 'forkSession', { sessionId: '会话-1', atSeq: 16 }, forkFetch),
    ).resolves.toEqual({ sessionId: '会话-分叉', workspaceAttachFailed: false })
    expect(extractCapturedRequest(forkFetch)).toMatchObject({
      url: new URL('http://127.0.0.1:3080/api/session/fork'),
      body: {
        method: 'session/fork',
        payload: { args: { request: { sessionId: '会话-1', atSeq: 16 } } },
      },
    })

    const partialForkFetch = createHostErrorFetch({
      code: 'workspace-attach-failed',
      message: '子会话已创建，但附加项目失败',
      details: { sessionId: '会话-已创建', workspaceId: '工作区-1' },
    })
    await expect(
      callDshHost(HOST_TEST_URL, 'forkSession', { sessionId: '会话-1' }, partialForkFetch),
    ).resolves.toEqual({ sessionId: '会话-已创建', workspaceAttachFailed: true })

    const reorderedSessionWorkspace = { ...SAMPLE_WORKSPACE, sessionIds: ['会话-2', '会话-1'] }
    const reorderSessionFetch = createHostOkFetch({ workspace: reorderedSessionWorkspace })
    await expect(
      callDshHost(
        HOST_TEST_URL,
        'reorderWorkspaceSession',
        { workspaceId: '工作区-1', sessionId: '会话-2', beforeSessionId: '会话-1' },
        reorderSessionFetch,
      ),
    ).resolves.toEqual({ workspace: reorderedSessionWorkspace })
    expect(extractCapturedRequest(reorderSessionFetch)).toMatchObject({
      url: new URL('http://127.0.0.1:3080/api/workspace/insertSessionBefore'),
      body: {
        method: 'workspace/insertSessionBefore',
        payload: {
          args: {
            request: {
              workspaceId: '工作区-1',
              sessionId: '会话-2',
              beforeSessionId: '会话-1',
            },
          },
        },
      },
    })

    const searchFetch = createHostOkFetch({
      items: [{ sessionId: '会话-1', snippet: '命中的聊天内容', internal: '不外发' }],
      hasMore: true,
      internal: '不外发',
    })
    await expect(
      callDshHost(HOST_TEST_URL, 'searchSessions', { query: '聊天内容' }, searchFetch),
    ).resolves.toEqual({
      items: [{ sessionId: '会话-1', snippet: '命中的聊天内容' }],
      hasMore: true,
    })
    expect(extractCapturedRequest(searchFetch)).toMatchObject({
      url: new URL('http://127.0.0.1:3080/api/session/search'),
      body: { method: 'session/search', payload: { args: { request: { query: '聊天内容' } } } },
    })

    const fileRefFetch = createHostOkFetch([
      { path: 'src/主程序.ts', kind: 'file' },
      { path: 'docs', kind: 'directory' },
    ])
    await expect(
      callDshHost(
        HOST_TEST_URL,
        'listFileReferences',
        { sessionId: '会话-1', query: 'src/' },
        fileRefFetch,
      ),
    ).resolves.toEqual([
      { path: 'src/主程序.ts', kind: 'file' },
      { path: 'docs', kind: 'directory' },
    ])
    expect(extractCapturedRequest(fileRefFetch)).toMatchObject({
      url: new URL('http://127.0.0.1:3080/api/fileReferences/list'),
      body: {
        method: 'fileReferences/list',
        payload: { args: { agentId: '会话-1', query: 'src/' } },
      },
    })
  })

  it('拦截 Workspace 非法载荷与直调 listWorkspaces 请求', async () => {
    const rejectedCases = [
      {
        operation: 'createWorkspace' as const,
        payload: { path: '/Users/test-user/项目一', title: '越权标题' },
        expectedError: '包含未知字段 title',
      },
      {
        operation: 'pickWorkspaceDirectory' as const,
        payload: { path: '/不得指定' },
        expectedError: '包含未知字段 path',
      },
      {
        operation: 'renameWorkspace' as const,
        payload: { workspaceId: '工作区-1', title: '   ' },
        expectedError: '标题不能为空',
      },
      {
        operation: 'removeWorkspace' as const,
        payload: { workspaceId: '工作区-1', deleteFiles: true },
        expectedError: '包含未知字段 deleteFiles',
      },
      {
        operation: 'createWorkspace' as const,
        payload: { path: '../项目一' },
        expectedError: '必须包含绝对目录路径',
      },
      {
        operation: 'reorderWorkspace' as const,
        payload: { workspaceId: '工作区-1', index: 3 },
        expectedError: '包含未知字段 index',
      },
      {
        operation: 'createSessionForWorkspace' as const,
        payload: { workspaceId: '工作区-1', cwd: '/不得指定' },
        expectedError: '包含未知字段 cwd',
      },
      {
        operation: 'createSessionForWorkspace' as const,
        payload: { workspaceId: '工作区-1', sessionId: '不得指定' },
        expectedError: '包含未知字段 sessionId',
      },
      {
        operation: 'searchSessions' as const,
        payload: { query: '   ' },
        expectedError: '搜索词不能为空',
      },
      {
        operation: 'listWorkspaces' as const,
        payload: {},
        expectedError: 'Workspace 列表必须从公开 workspace/follow 基线读取',
      },
    ]

    await Promise.all(
      rejectedCases.map(async item => {
        const fetchStub = createHostOkFetch(undefined)
        await expect(
          callDshHost(HOST_TEST_URL, item.operation, item.payload, fetchStub),
        ).rejects.toThrow(item.expectedError)
        expect(fetchStub).not.toHaveBeenCalled()
      }),
    )
  })
})
