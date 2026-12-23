// @vitest-environment jsdom

/**
 * 验证界面交互修复：
 * - 图片灯箱预览（待发图片缩略图、原生 SessionImage、ACP 已发消息图片）；
 * - 贴底紧凑预设/ACP 合并下拉触发器；
 * - 队列带图编辑回填交互（QueueDock `onRecallToComposer` 与 ACP 快照适配）。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useRef, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useAcpQueueRecall } from '../src/renderer/src/features/acp/AcpComposerDockParts.tsx'
import { AcpComposerAttachmentsList } from '../src/renderer/src/features/acp/AcpComposerParts.tsx'
import { renderFlatAcpRow } from '../src/renderer/src/features/acp/AcpMessageRows.tsx'
import { AcpTurnActivity } from '../src/renderer/src/features/acp/AcpTurnActivity.tsx'
import { buildAcpDesktopQueueSnapshot } from '../src/renderer/src/features/acp/acp-queue-adapter.ts'
import type {
  AcpImageAttachment,
  AcpQueuedPromptItem,
} from '../src/renderer/src/features/acp/acp-types.ts'
import { QueueDock } from '../src/renderer/src/features/conversation/QueueDock.tsx'
import { SessionImage } from '../src/renderer/src/features/conversation/SessionImage.tsx'
import { WorkspaceStore } from '../src/renderer/src/models/workspace/store.ts'
import { SessionPresetCompactTrigger } from '../src/renderer/src/pages/workspace/components/rightpanel/chat-rightpanel/SessionPresetCompactTrigger.tsx'
import type {
  DesktopBridge,
  DesktopSettings,
  HostStatus,
} from '../src/renderer/src/platform/contracts.ts'
import { ImagePreviewLightbox } from '../src/renderer/src/shared/ui/ImagePreviewLightbox.tsx'
import type { DesktopSessionFrame } from '../src/shared/session-live.ts'

const desktopMock = vi.hoisted(() => ({
  getAttachment: vi.fn(async () => 'data:image/png;base64,iVBORw0KGgo='),
  acpContext: null as Record<string, unknown> | null,
}))

vi.mock('../src/renderer/src/services/desktop.ts', () => ({
  getDesktopBridge: () => ({
    host: {
      call: (operation: string) => {
        if (operation === 'getSessionAttachment') return desktopMock.getAttachment()
        return Promise.resolve(null)
      },
    },
  }),
}))

vi.mock('../src/renderer/src/features/acp/AcpProvider.tsx', () => ({
  useOptionalAcp: () => desktopMock.acpContext,
  useAcp: () => desktopMock.acpContext,
}))

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  desktopMock.acpContext = null
})

describe('图片点击灯箱预览', () => {
  it('待发送图片缩略图支持点击放大查看与左右翻页，点击移除按钮不误开预览', () => {
    const onRemove = vi.fn()
    render(
      <AcpComposerAttachmentsList
        items={[
          { name: '图一.png', mediaType: 'image/png', base64: 'AAAA', bytes: 2048 },
          { name: '图二.png', mediaType: 'image/png', base64: 'BBBB', bytes: 4096 },
        ]}
        onRemove={onRemove}
      />,
    )

    fireEvent.click(screen.getByRole('img', { name: '图一.png' }))
    const dialog = screen.getByRole('dialog', { name: '图片预览：图一.png' })
    expect(dialog.textContent).toContain('1 / 2')

    fireEvent.click(screen.getByRole('button', { name: '下一张图片' }))
    expect(screen.getByRole('dialog', { name: '图片预览：图二.png' }).textContent).toContain(
      '2 / 2',
    )

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '移除附件 图一.png' }))
    expect(onRemove).toHaveBeenCalledWith(0)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('原生已发送 SessionImage 与 ACP 已发送图片均支持点击打开高清灯箱预览', async () => {
    const nativeView = render(
      <SessionImage
        sessionId="会话-1"
        attachmentId="att-1"
        name="运行截图.png"
        mediaType="image/png"
        width={1280}
        height={720}
        bytes={10_240}
      />,
    )
    const nativeTrigger = await screen.findByRole('img', { name: '运行截图.png' })
    fireEvent.click(nativeTrigger)
    const nativeDialog = screen.getByRole('dialog', { name: '图片预览：运行截图.png' })
    expect(nativeDialog.textContent).toContain('1280 × 720')
    fireEvent.click(screen.getByRole('button', { name: '关闭图片预览' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    nativeView.unmount()

    render(
      <ol>
        {renderFlatAcpRow({
          row: {
            kind: 'item',
            key: 'u-1',
            item: {
              kind: 'user',
              id: 'u-1',
              text: '帮我看一下',
              images: [{ name: 'acp图.png', mediaType: 'image/png', base64: 'CCCC', bytes: 2048 }],
              createdAt: 1,
            },
          },
          projectCwd: '/repo',
          running: false,
          onToggleTurn: () => undefined,
          onToggleExplore: () => undefined,
        })}
      </ol>,
    )
    fireEvent.click(screen.getByRole('img', { name: 'acp图.png' }))
    expect(screen.getByRole('dialog', { name: '图片预览：acp图.png' })).toBeTruthy()
  })

  it('ImagePreviewLightbox 支持缩放切换并在点击遮罩时关闭', () => {
    const onClose = vi.fn()
    render(
      <ImagePreviewLightbox
        items={[{ src: 'data:image/png;base64,AAAA', name: '演示.png' }]}
        index={0}
        onClose={onClose}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: '查看原始尺寸' }))
    expect(screen.getByRole('button', { name: '适应窗口' })).toBeTruthy()
    fireEvent.click(screen.getByRole('dialog', { name: '图片预览：演示.png' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

describe('贴底紧凑预设下拉与带图队列回填', () => {
  it('贴底紧凑触发器以单胶囊向上展开分组菜单，支持切换原生预设与 ACP 智能体', async () => {
    const onSelectPreset = vi.fn()
    const selectProfile = vi.fn()
    const openNewDraft = vi.fn()
    desktopMock.acpContext = {
      enabled: true,
      busy: false,
      selectedProfileId: 'builtin-antigravity',
      profiles: [
        {
          id: 'builtin-antigravity',
          revision: 1,
          name: 'Antigravity',
          builtin: 'antigravity',
          command: 'agy',
          args: [],
          sandbox: false,
          defaultDomains: [],
          disabled: false,
        },
      ],
      probes: {
        'builtin-antigravity': {
          profileId: 'builtin-antigravity',
          available: true,
          executablePath: 'agy',
          agentName: 'Antigravity',
          agentVersion: '1.0',
          protocolVersion: 1,
          supportsLoad: true,
          supportsList: true,
          authMethods: [],
          error: null,
          checkedAt: 1,
        },
      },
      probeProfile: vi.fn(async () => null),
      selectProfile,
      openNewDraft,
    }

    render(
      <SessionPresetCompactTrigger
        roster={{
          authorable: true,
          hasDocument: true,
          presets: [
            { id: 'standard', name: '标准模式', trust: 'system', isDefault: true },
            { id: 'minimal', name: '极简模式', trust: 'system', isDefault: false },
          ],
        }}
        selectedPresetId="standard"
        acpDraft={false}
        projectId="proj-1"
        disabled={false}
        acpDisabled={false}
        saving={false}
        error={null}
        onSelectPreset={onSelectPreset}
      />,
    )

    const trigger = screen.getByRole('button', { name: '会话预设：标准模式' })
    expect(screen.queryByRole('button', { name: '极简模式' })).toBeNull()
    fireEvent.click(trigger)
    expect(screen.getByRole('menu', { name: '选择会话预设' })).toBeTruthy()
    fireEvent.click(screen.getByRole('menuitemradio', { name: /极简模式/u }))
    expect(onSelectPreset).toHaveBeenCalledWith('minimal')

    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('menuitemradio', { name: /Antigravity/u }))
    await waitFor(() => {
      expect(selectProfile).toHaveBeenCalledWith('builtin-antigravity')
      expect(openNewDraft).toHaveBeenCalledWith('proj-1')
    })
  })

  it('带图片的排队消息在提供回填回调时可点击编辑，将条目拉回输入框重新编辑', () => {
    const onRecall = vi.fn(async () => true)
    const snapshot = buildAcpDesktopQueueSnapshot([
      {
        id: 'q-img-1',
        text: '请看这张截图',
        imageCount: 1,
        editable: false,
        createdAt: 1,
      },
    ])
    render(
      <QueueDock
        queue={snapshot}
        running
        updatingIds={[]}
        onUpdate={vi.fn(async () => true)}
        onRecallToComposer={onRecall}
      />,
    )
    const editButton = screen.getByRole<HTMLButtonElement>('button', { name: '编辑' })
    expect(editButton.disabled).toBe(false)
    expect(editButton.title).toBe('拉回输入框重新编辑')
    fireEvent.click(editButton)
    expect(onRecall).toHaveBeenCalledWith('q-img-1')
  })

  it('ImagePreviewLightbox 在不稳定 onClose 重渲染时不抢焦点、支持 Tab 循环并避免首帧错图', () => {
    const items = [
      { src: 'data:image/png;base64,AAAA', name: '图一.png' },
      { src: 'data:image/png;base64,BBBB', name: '图二.png' },
    ]
    function LightboxHost({ tick }: { readonly tick: number }) {
      const [index, setIndex] = useState<number | null>(null)
      return (
        <div>
          <button type="button" onClick={() => setIndex(1)}>
            打开第二张（{tick}）
          </button>
          <ImagePreviewLightbox items={items} index={index} onClose={() => setIndex(null)} />
        </div>
      )
    }

    const view = render(<LightboxHost tick={0} />)
    const trigger = screen.getByRole('button', { name: /打开第二张/u })
    trigger.focus()
    fireEvent.click(trigger)

    // 首帧即展示第二张（2 / 2），不闪第一张。
    const dialog = screen.getByRole('dialog', { name: '图片预览：图二.png' })
    expect(dialog.textContent).toContain('2 / 2')

    // 焦点移至缩放按钮后，父组件因流式消息高频重渲染传入新 onClose 闭包，不得把焦点抢回关闭按钮。
    const zoomButton = screen.getByRole('button', { name: '查看原始尺寸' })
    zoomButton.focus()
    view.rerender(<LightboxHost tick={1} />)
    view.rerender(<LightboxHost tick={2} />)
    expect(document.activeElement).toBe(zoomButton)

    // Tab 焦点围栏：在首尾按钮之间循环而不逃逸到遮罩后的触发按钮。
    const nextButton = screen.getByRole('button', { name: '下一张图片' })
    nextButton.focus()
    fireEvent.keyDown(document, { key: 'Tab' })
    expect(document.activeElement).toBe(zoomButton)
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(nextButton)

    // 关闭后焦点正确归还原触发按钮。
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('待发图片预览按钮具备 button 语义，附件清空后再贴新图不会残留弹出灯箱', () => {
    const firstBatch: readonly AcpImageAttachment[] = [
      { name: '图一.png', mediaType: 'image/png', base64: 'AAAA', bytes: 1024 },
    ]
    const view = render(<AcpComposerAttachmentsList items={firstBatch} onRemove={vi.fn()} />)
    const previewButton = screen.getByRole('button', { name: '放大查看图片 图一.png' })
    fireEvent.click(previewButton)
    expect(screen.getByRole('dialog', { name: '图片预览：图一.png' })).toBeTruthy()

    // 模拟外部清空附件（如切换会话或已发出），随后重新贴入新图，灯箱应保持关闭。
    view.rerender(<AcpComposerAttachmentsList items={[]} onRemove={vi.fn()} />)
    expect(screen.queryByRole('dialog')).toBeNull()
    view.rerender(
      <AcpComposerAttachmentsList
        items={[{ name: '图二.png', mediaType: 'image/png', base64: 'BBBB', bytes: 2048 }]}
        onRemove={vi.fn()}
      />,
    )
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('useAcpQueueRecall 按需拉取图片、合并等待期间新输入并在切会话时安全放弃', async () => {
    const readDeferred = Promise.withResolvers<{
      readonly id: string
      readonly text: string
      readonly images: readonly AcpImageAttachment[]
    } | null>()
    const updateQueue = vi.fn(async () => true)
    const readQueueItem = vi.fn(() => readDeferred.promise)
    const restore = vi.fn(() => true)
    const validateRestore = vi.fn(() => null)
    const acpMock = {
      readQueueItem,
      updateQueue,
    }
    const attachmentsMock = {
      items: [],
      busy: false,
      dragging: false,
      error: null,
      onPaste: vi.fn(),
      chooseImages: vi.fn(),
      validateRestore,
      restore,
      removeAt: vi.fn(),
      clear: vi.fn(),
      clearError: vi.fn(),
    }

    let triggerRecall!: (item: AcpQueuedPromptItem) => Promise<boolean>
    function RecallHarness({ sessionId }: { readonly sessionId: string | null }) {
      const [draft, setDraft] = useState('初始草稿')
      const textareaRef = useRef<HTMLTextAreaElement>(null)
      triggerRecall = useAcpQueueRecall({
        sessionId,
        acp: acpMock as never,
        attachments: attachmentsMock as never,
        setDraft,
        textareaRef,
      })
      return (
        <textarea
          ref={textareaRef}
          aria-label="ACP 草稿"
          value={draft}
          onChange={event => setDraft(event.target.value)}
        />
      )
    }

    const view = render(<RecallHarness sessionId="session-a" />)
    const queuedItem: AcpQueuedPromptItem = {
      id: 'q-1',
      text: '撤回的消息',
      imageCount: 1,
      editable: false,
      createdAt: 1,
    }
    let recallPromise!: Promise<boolean>
    await act(async () => {
      recallPromise = triggerRecall(queuedItem)
      // 等待拉取图片期间用户继续打字，回填时必须保留最新输入。
      fireEvent.change(screen.getByLabelText('ACP 草稿'), { target: { value: '最新输入' } })
      readDeferred.resolve({
        id: 'q-1',
        text: '撤回的消息',
        images: [{ name: 'pic.png', mediaType: 'image/png', base64: 'AAAA', bytes: 128 }],
      })
      await expect(recallPromise).resolves.toBe(true)
    })
    expect(readQueueItem).toHaveBeenCalledWith({ sessionId: 'session-a', itemId: 'q-1' })
    expect(updateQueue).toHaveBeenCalledWith({
      sessionId: 'session-a',
      itemId: 'q-1',
      action: 'remove',
    })
    expect(restore).toHaveBeenCalledTimes(1)
    expect((screen.getByLabelText('ACP 草稿') as HTMLTextAreaElement).value).toBe(
      '撤回的消息\n最新输入',
    )

    // 切会话场景：在途 readQueueItem 返回时会话已切换，不调用 remove 也不串写草稿。
    updateQueue.mockClear()
    restore.mockClear()
    const staleDeferred = Promise.withResolvers<{
      readonly id: string
      readonly text: string
      readonly images: readonly AcpImageAttachment[]
    } | null>()
    readQueueItem.mockReturnValueOnce(staleDeferred.promise)
    const stalePromise = triggerRecall(queuedItem)
    view.rerender(<RecallHarness sessionId="session-b" />)
    await act(async () => {
      staleDeferred.resolve({
        id: 'q-1',
        text: '不该串写',
        images: [{ name: 'pic.png', mediaType: 'image/png', base64: 'AAAA', bytes: 128 }],
      })
      await expect(stalePromise).resolves.toBe(false)
    })
    expect(updateQueue).not.toHaveBeenCalled()
    expect(restore).not.toHaveBeenCalled()
  })

  it('WorkspaceStore.recallSessionQueueItem 在跨会话、容量竞态和后台失败时保持数据与错误隔离', async () => {
    const settings: DesktopSettings = {
      version: 7,
      revision: 0,
      colorScheme: 'system',
      canvasColorScheme: 'follow-interface',
      fontFamily: 'system',
      fontSize: 13,
      editorFontSize: 13,
      editorLineHeight: 'standard',
      editorLigatures: false,
      islandGap: 10,
      accentColor: '#5b6cff',
      canvasTransparency: 0,
      contentScrimOpacity: 0,
      backgrounds: { canvas: null, sidebar: null, content: null },
    }
    const ready: HostStatus = {
      kind: 'ready',
      ownership: 'external',
      identity: { reportedVersion: '测试版本' },
    }
    let emitFrame: ((frame: DesktopSessionFrame) => void) | undefined
    const attachmentDeferred = Promise.withResolvers<string>()
    const hostCall = vi.fn<DesktopBridge['host']['call']>(async operation => {
      if (operation === 'listSessions') {
        return {
          items: [
            { sessionId: 's-1', cwd: '/proj', updatedAt: 200, running: true, blank: false },
            { sessionId: 's-2', cwd: '/proj', updatedAt: 100, running: false, blank: false },
          ],
        }
      }
      if (operation === 'loadSessionPage') return { events: [], hasMore: false }
      if (operation === 'getSessionAttachment') return attachmentDeferred.promise
      if (operation === 'updateSessionQueue') return { accepted: true }
      return {}
    })
    const bridge: DesktopBridge = {
      remote: {
        call: async () => null,
        cancelCall: async () => {},
        follow: () => () => {},
      },
      setPluginBusyReasons: async () => {},
      getFrontendPlugins: async () => [],
      onFrontendPluginsChanged: () => () => undefined,
      version: 11,
      host: {
        status: async () => ready,
        call: hostCall,
        onStatusChanged: () => () => undefined,
        onSessionFrame: listener => {
          emitFrame = listener
          return () => {
            if (emitFrame === listener) emitFrame = undefined
          }
        },
        onHostFrame: () => () => undefined,
      },
      settings: {
        read: async () => settings,
        update: async patch => ({ ...settings, ...patch }),
        chooseBackground: async () => null,
        applyBackground: async () => settings,
        cancelBackground: async () => undefined,
        clearBackground: async () => settings,
        onChanged: () => () => undefined,
        onOpenRequested: () => () => undefined,
      },
    }
    const store = new WorkspaceStore(bridge, { getItem: () => null, setItem: () => {} })
    await store.initialize()

    emitFrame?.({
      type: 'session/queue',
      sessionId: 's-1',
      queue: {
        totalCount: 1,
        omittedCount: 0,
        truncated: false,
        items: [
          {
            id: 'q-native-1',
            placement: 'queued',
            preview: '[1 张图片] 原生排队',
            previewTruncated: false,
            edit: { kind: 'read-only', reason: 'non-text' },
            recallable: true,
            recallText: '原生排队',
            recallImages: [
              { attachmentId: 'att-1', name: 'shot.png', mediaType: 'image/png', bytes: 1024 },
            ],
          },
        ],
      },
    })

    // 未缓存的 s-2 不得误读 s-1 的队列项。
    await expect(store.recallSessionQueueItem('q-native-1', 's-2')).resolves.toBe(false)

    // 发起 s-1 撤回后立刻切到 s-2 并让附件读取失败：不得污染 s-2 的错误条，也不得删除队列项。
    const recallWork = store.recallSessionQueueItem('q-native-1', 's-1')
    store.selectSession('s-2')
    attachmentDeferred.reject(new Error('附件损坏'))
    await expect(recallWork).resolves.toBe(false)
    expect(store.getSnapshot().selectedSessionId).toBe('s-2')
    expect(store.getSnapshot().error).toBeNull()
    expect(hostCall.mock.calls.some(args => args[0] === 'updateSessionQueue')).toBe(false)
    store.dispose()
  })

  it('AcpTurnActivity 切走工作标签再切回时保持耗时连续累计不归零', () => {
    vi.useFakeTimers()
    try {
      const view = render(<AcpTurnActivity running waitingPermission={false} visible />)
      act(() => {
        vi.advanceTimersByTime(5_000)
      })
      expect(screen.getByText(/已工作 5 秒/u)).toBeTruthy()

      view.rerender(<AcpTurnActivity running waitingPermission={false} visible={false} />)
      act(() => {
        vi.advanceTimersByTime(4_000)
      })
      view.rerender(<AcpTurnActivity running waitingPermission={false} visible />)
      expect(screen.getByText(/已工作 9 秒/u)).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })
})
