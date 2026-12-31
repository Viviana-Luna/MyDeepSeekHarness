// @vitest-environment jsdom
/**
 * 待处理消息队列与 Composer 交互单元测试（运行在 Vitest jsdom 环境）：
 * 覆盖运行中队列的折叠/插话/编辑/移除与超长只读截断、单条紧凑队列呈现、
 * 运行态停止按钮与 Enter 入队，以及图片/普通文件拖放粘贴与回执发送。
 * 每次用例结束后回收 DOM 与 `window.dshDesktop`。
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Provider } from '@umijs/max'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../src/renderer/src/features/composer/Composer.tsx'
import { ConversationView } from '../src/renderer/src/features/conversation/ConversationView.tsx'
import useWorkspaceModel from '../src/renderer/src/models/workspace.ts'
import type { DesktopBridge, DesktopDroppedImage } from '../src/renderer/src/platform/contracts.ts'
import { buildSessionDesktopBridge, buildSessionEvent } from './renderer-session-views-fixtures.ts'

afterEach(() => {
  cleanup()
  delete window.dshDesktop
})

describe('消息队列与 Composer 交互', () => {
  it('运行中多条队列支持折叠展开、插入当前轮、内联编辑与移除操作', async () => {
    const onUpdateQueue = vi.fn(async () => true)
    render(
      <ConversationView
        history={[
          buildSessionEvent('assistant/message', 1, 1_700_000_000_000, {
            turn: 1,
            message: { content: [{ type: 'text', text: '正在处理' }] },
          }),
        ]}
        sessionId="运行会话"
        running
        queue={{
          items: [
            {
              id: '排队项',
              placement: 'queued',
              preview: '继续检查',
              previewTruncated: false,
              edit: { kind: 'editable-text', text: '继续检查' },
            },
            {
              id: '插入项',
              placement: 'steering',
              preview: '补充说明',
              previewTruncated: false,
              edit: { kind: 'editable-text', text: '补充说明' },
            },
          ],
          totalCount: 2,
          omittedCount: 0,
          truncated: false,
        }}
        onUpdateQueue={onUpdateQueue}
      />,
    )

    expect(screen.getByRole('region', { name: '消息队列' })).toBeTruthy()
    const toggle = screen.getByRole('button', { name: '展开待处理消息' })
    const queueList = document.getElementById(
      toggle.getAttribute('aria-controls') ?? '',
    ) as HTMLOListElement | null
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(queueList?.hidden).toBe(true)

    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(queueList?.hidden).toBe(false)
    expect(screen.getByLabelText('正在插入当前轮')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '插入当前轮' }))
    fireEvent.click(screen.getByRole('button', { name: '编辑' }))
    fireEvent.change(screen.getByRole('textbox', { name: '编辑排队消息' }), {
      target: { value: '修改后的消息' },
    })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => {
      expect(onUpdateQueue).toHaveBeenCalledWith('排队项', {
        kind: 'edit',
        content: [{ type: 'text', text: '修改后的消息' }],
      })
      expect(screen.queryByRole('textbox', { name: '编辑排队消息' })).toBeNull()
    })

    fireEvent.click(screen.getByRole('button', { name: '移除' }))
    expect(onUpdateQueue).toHaveBeenCalledWith('排队项', { kind: 'steer' })
    expect(onUpdateQueue).toHaveBeenCalledWith('排队项', { kind: 'remove' })
  })

  it('仅有一条队列项时直接呈现紧凑列表而不渲染折叠按钮', () => {
    render(
      <ConversationView
        history={[
          buildSessionEvent('assistant/message', 1, 100, {
            message: { content: [{ type: 'text', text: '处理中' }] },
          }),
        ]}
        running
        queue={{
          items: [
            {
              id: '单条项',
              placement: 'queued',
              preview: '继续检查当前改动',
              previewTruncated: false,
              edit: { kind: 'editable-text', text: '继续检查当前改动' },
            },
          ],
          totalCount: 1,
          omittedCount: 0,
          truncated: false,
        }}
      />,
    )

    expect(screen.queryByRole('button', { name: '展开待处理消息' })).toBeNull()
    expect(screen.getByRole<HTMLOListElement>('list', { name: '待处理消息列表' }).hidden).toBe(
      false,
    )
    expect(screen.getByText('继续检查当前改动')).toBeTruthy()
  })

  it('超长队列消息显示省略预览并禁用编辑按钮，同时提示未展开的剩余条数', () => {
    const onUpdateQueue = vi.fn(async () => true)
    render(
      <ConversationView
        history={[
          buildSessionEvent('assistant/message', 1, 100, {
            message: { content: [{ type: 'text', text: '处理中' }] },
          }),
        ]}
        running
        queue={{
          items: [
            {
              id: '超长项',
              placement: 'queued',
              preview: '超长内容预览',
              previewTruncated: true,
              edit: { kind: 'read-only', reason: 'text-too-large' },
            },
          ],
          totalCount: 201,
          omittedCount: 200,
          truncated: true,
        }}
        onUpdateQueue={onUpdateQueue}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '展开待处理消息' }))
    expect(screen.getByText('超长内容预览…')).toBeTruthy()

    const editButton = screen.getByRole<HTMLButtonElement>('button', { name: '编辑' })
    expect(editButton.disabled).toBe(true)
    expect(editButton.getAttribute('title')).toBe('消息过长，只能移除或插入，不能在桌面端编辑')
    expect(screen.getByText('另有 200 条未显示；前面的消息处理后会自动出现。')).toBeTruthy()

    fireEvent.click(editButton)
    expect(onUpdateQueue).not.toHaveBeenCalled()
  })

  it('运行中会话输入区仅保留停止运行按钮，同时允许按 Enter 将新任务加入队列', async () => {
    const hostCall = vi.fn<DesktopBridge['host']['call']>(async (operation, payload) => {
      if (operation === 'listSessions') {
        return {
          items: [
            {
              sessionId: '运行会话',
              updatedAt: 100,
              running: true,
              blank: false,
              cwd: '/work/运行项目',
            },
          ],
        }
      }
      if (operation === 'loadSessionPage') return { records: [], sessionId: payload.sessionId }
      if (operation === 'cancelSession' || operation === 'promptSession') return { accepted: true }
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    window.dshDesktop = buildSessionDesktopBridge(hostCall)

    render(
      <Provider models={{ workspace: useWorkspaceModel }}>
        <Composer />
      </Provider>,
    )

    const input = await screen.findByPlaceholderText('Enter 加入队列，Cmd/Ctrl + Enter 插话发送…')
    expect(screen.getByRole('button', { name: '停止运行' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '加入队列' })).toBeNull()
    expect(screen.queryByRole('button', { name: '发送' })).toBeNull()

    fireEvent.change(input, { target: { value: '下一条任务' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.click(screen.getByRole('button', { name: '停止运行' }))

    await waitFor(() => {
      expect(hostCall).toHaveBeenCalledWith('cancelSession', { sessionId: '运行会话' })
      expect(hostCall).toHaveBeenCalledWith(
        'promptSession',
        expect.objectContaining({
          sessionId: '运行会话',
          mode: 'queue',
          content: [{ type: 'text', text: '下一条任务' }],
        }),
      )
    })
  })

  it('区分拖入/粘贴图片与普通文件上传回执，保留原有 @引用文本并携带文件回执发送', async () => {
    const hostCall = vi.fn<DesktopBridge['host']['call']>(async (operation, payload) => {
      if (operation === 'listSessions') {
        return {
          items: [
            {
              sessionId: '拖放会话',
              updatedAt: 100,
              running: false,
              blank: false,
              cwd: '/work/拖放项目',
            },
          ],
        }
      }
      if (operation === 'promptSession') return {}
      if (operation === 'loadSessionPage') return { records: [], sessionId: payload.sessionId }
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })

    const importImages = vi.fn(async (_images: readonly DesktopDroppedImage[]) => [
      {
        name: '拖入.png',
        mediaType: 'image/png' as const,
        base64: 'iVBORw0KGgo=',
        bytes: 8,
      },
    ])
    const resolveDroppedFiles = vi.fn(async () => [{ path: '说明.txt', kind: 'file' as const }])
    const uploadRemote = vi.fn(async () => ({
      receiptId: '附件回执',
      file: { attachmentId: 'sha256:测试附件', name: '说明.txt', bytes: 6 },
    }))

    const bridge = buildSessionDesktopBridge(hostCall)
    bridge.attachments = { chooseImages: async () => [], importImages, resolveDroppedFiles }
    bridge.projects = {
      list: async () => [
        {
          id: '拖放项目访问',
          name: '拖放项目',
          cwd: '/work/拖放项目',
          displayPath: '/work/拖放项目',
          sessionCount: 1,
          lastActivity: 100,
        },
      ],
      call: async () => ({}),
    }
    bridge.remote.call = uploadRemote
    window.dshDesktop = bridge

    render(
      <Provider models={{ workspace: useWorkspaceModel }}>
        <Composer />
      </Provider>,
    )

    const composer = await screen.findByLabelText('消息输入')
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    const pngFile = new File([pngBytes], '拖入.png', { type: 'image/png' })
    Object.defineProperty(pngFile, 'arrayBuffer', { value: async () => pngBytes.buffer })
    const imageTransfer = { types: ['Files'], files: [pngFile], dropEffect: 'none' }

    fireEvent.dragEnter(composer, { dataTransfer: imageTransfer })
    expect(screen.getByText('松开以附加文件、图片或文件夹')).toBeTruthy()
    fireEvent.drop(composer, { dataTransfer: imageTransfer })

    await waitFor(() => expect(importImages).toHaveBeenCalledOnce())
    expect(screen.getByRole('img', { name: '拖入.png' })).toBeTruthy()
    expect(importImages.mock.calls[0]?.[0]).toEqual([{ name: '拖入.png', bytes: pngBytes }])

    const textFile = new File(['正文'], '说明.txt', { type: 'text/plain' })
    Object.defineProperty(textFile, 'arrayBuffer', {
      value: async () => new TextEncoder().encode('正文').buffer,
    })
    const input = screen.getByRole('combobox') as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: '保留 @原文件.ts' } })
    fireEvent.drop(composer, {
      dataTransfer: { types: ['Files'], files: [textFile], dropEffect: 'none' },
    })

    await waitFor(() => {
      expect(screen.getByRole('list', { name: '待发送文件' }).textContent).toContain('已就绪')
    })
    expect(resolveDroppedFiles).not.toHaveBeenCalled()
    expect(uploadRemote).toHaveBeenCalledWith('fileUploads/upload', {
      agentId: '拖放会话',
      request: { data: Buffer.from('正文', 'utf8').toString('base64'), name: '说明.txt' },
    })
    expect(importImages).toHaveBeenCalledOnce()

    fireEvent.paste(input, { clipboardData: { files: [pngFile], getData: () => '' } })
    await waitFor(() => expect(screen.getAllByRole('img', { name: '拖入.png' })).toHaveLength(2))
    expect(importImages).toHaveBeenCalledTimes(2)
    expect(input.value).toBe('保留 @原文件.ts')

    fireEvent.click(screen.getAllByRole('button', { name: '移除附件 拖入.png' })[1]!)
    expect(screen.getAllByRole('img', { name: '拖入.png' })).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => {
      expect(hostCall).toHaveBeenCalledWith(
        'promptSession',
        expect.objectContaining({
          sessionId: '拖放会话',
          content: expect.arrayContaining([{ type: 'file', receiptId: '附件回执' }]),
        }),
      )
    })
  })
})
