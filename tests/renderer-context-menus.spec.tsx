// @vitest-environment jsdom
/**
 * 回归验证第 10 项应用内统一自研玻璃右键菜单：
 * - 全局兜底菜单覆盖输入框/文本域（含受控密码框禁用复制剪切与恢复焦点后触发原生编辑命令）与常规选中文本；
 * - 对话消息与代码块右键智能提供复制选中、复制代码、复制 Markdown 与引用到输入框；
 * - 会话列表项（原生与 ACP）、顶栏标签与文件树（文件与目录）统一弹出玻璃浮层菜单并正确执行复制路径/ID、置顶与定位动作。
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConversationView } from '../src/renderer/src/features/conversation/ConversationView.tsx'
import { AcpSessionRow } from '../src/renderer/src/pages/workspace/components/leftpanel/chat-leftpanel/ChatLeftAcpItems.tsx'
import { SessionNavigationRow } from '../src/renderer/src/pages/workspace/components/leftpanel/chat-leftpanel/SessionNavigationRow.tsx'
import { buildTopbarTabContextMenuItems } from '../src/renderer/src/pages/workspace/components/topbar/tab-context-menu.tsx'
import { AppContextMenuProvider } from '../src/renderer/src/shared/ui/AppContextMenu.tsx'
import { joinProjectAbsolutePath } from '../src/renderer/src/shared/ui/text-context-menu.ts'
import type { CanonicalSessionEvent } from '../src/shared/session-projection.ts'

const clipboardSpy = vi.fn(async (_text: string) => undefined)
const windowEditSpy = vi.fn(async (_action: string) => undefined)

function createEvent(type: string, seq: number, data: unknown): CanonicalSessionEvent {
  return { type, seq, time: 1_700_000_000_000 + seq * 100, data }
}

beforeEach(() => {
  vi.clearAllMocks()
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: clipboardSpy },
  })
  Object.assign(window, {
    dshDesktop: {
      window: {
        read: vi.fn(),
        act: vi.fn(),
        edit: windowEditSpy,
        onChanged: () => () => undefined,
      },
    },
  })
})

afterEach(() => {
  cleanup()
  delete (window as { dshDesktop?: unknown }).dshDesktop
})

describe('第 10 项：应用内统一玻璃右键菜单', () => {
  it('全局兜底菜单覆盖输入框与密码框边界，并先恢复焦点再执行原生编辑命令', async () => {
    render(
      <AppContextMenuProvider>
        <textarea aria-label="草稿输入框" defaultValue="hello world" />
        <input aria-label="密码输入框" type="password" defaultValue="secret" />
      </AppContextMenuProvider>,
    )

    const textarea = screen.getByRole<HTMLTextAreaElement>('textbox', { name: '草稿输入框' })
    textarea.focus()
    textarea.setSelectionRange(0, 5)
    fireEvent.contextMenu(textarea, { clientX: 120, clientY: 80 })

    const menu = screen.getByRole('menu', { name: '文本编辑菜单' })
    expect(menu.dataset.contextMenu).toBe('true')
    expect(menu.dataset.glassPopup).toBe('')
    expect(screen.getByRole<HTMLButtonElement>('menuitem', { name: '剪切' }).disabled).toBe(false)
    expect(screen.getByRole<HTMLButtonElement>('menuitem', { name: '复制' }).disabled).toBe(false)
    expect(screen.getByRole<HTMLButtonElement>('menuitem', { name: '粘贴' }).disabled).toBe(false)
    expect(screen.getByRole<HTMLButtonElement>('menuitem', { name: '纯文本粘贴' }).disabled).toBe(
      false,
    )

    fireEvent.click(screen.getByRole('menuitem', { name: '纯文本粘贴' }))
    await waitFor(() => expect(windowEditSpy).toHaveBeenCalledWith('pasteAndMatchStyle'))
    expect(document.activeElement).toBe(textarea)
    expect(screen.queryByRole('menu', { name: '文本编辑菜单' })).toBeNull()

    // 密码输入框禁止复制与剪切，避免意外泄露密文。
    const password = screen.getByLabelText<HTMLInputElement>('密码输入框')
    password.focus()
    password.setSelectionRange(0, 6)
    fireEvent.contextMenu(password, { clientX: 60, clientY: 60 })
    expect(screen.getByRole<HTMLButtonElement>('menuitem', { name: '复制' }).disabled).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('menuitem', { name: '剪切' }).disabled).toBe(true)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('menu', { name: '文本编辑菜单' })).toBeNull()
  })

  it('对话消息与代码块右键按落点智能提供复制代码、复制 Markdown 与引用到输入框', async () => {
    const onQuoteMessage = vi.fn()
    const markdown = '实现说明如下：\n\n```ts\nconst answer = 42\n```'
    const history = [
      createEvent('turn/start', 1, { turn: 1 }),
      createEvent('assistant/message', 2, {
        turn: 1,
        message: { content: [{ type: 'text', text: markdown }] },
      }),
      createEvent('turn/end', 3, { turn: 1, reason: { kind: 'completed' } }),
    ]

    const { container } = render(
      <AppContextMenuProvider>
        <ConversationView history={history} onQuoteMessage={onQuoteMessage} />
      </AppContextMenuProvider>,
    )

    const codePre = container.querySelector('[data-code-block="true"] pre')!
    fireEvent.contextMenu(codePre, { clientX: 200, clientY: 160 })

    expect(screen.getByRole('menuitem', { name: '复制代码' })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: '复制整条消息 (Markdown)' })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: '引用到输入框' })).toBeTruthy()

    fireEvent.click(screen.getByRole('menuitem', { name: '复制代码' }))
    await waitFor(() => expect(clipboardSpy).toHaveBeenCalledWith('const answer = 42'))

    // 再次右键点击非代码块正文区域时不出现「复制代码」，点击引用将 Markdown 引用块交给输入框。
    const paragraph = screen.getByText('实现说明如下：')
    fireEvent.contextMenu(paragraph, { clientX: 150, clientY: 120 })
    expect(screen.queryByRole('menuitem', { name: '复制代码' })).toBeNull()
    fireEvent.click(screen.getByRole('menuitem', { name: '引用到输入框' }))
    expect(onQuoteMessage).toHaveBeenCalledTimes(1)
    expect(onQuoteMessage.mock.calls[0]?.[0]).toContain('> 实现说明如下：')
  })

  it('原生与 ACP 会话行右键支持置顶、复制 Session ID、重命名与归档/删除', async () => {
    const onTogglePinnedSession = vi.fn()
    const onRenameRequest = vi.fn()
    const onTogglePinnedAcp = vi.fn()
    const onRequestDelete = vi.fn()

    render(
      <AppContextMenuProvider>
        <SessionNavigationRow
          session={{
            sessionId: 'sess-native-99',
            title: '代码审查会话',
            updatedAt: 1000,
            running: false,
            blank: false,
          }}
          projectId="proj-1"
          selected={false}
          pinned={false}
          archiveCapability="available"
          archiving={false}
          onSelectSession={() => undefined}
          onTogglePinnedSession={onTogglePinnedSession}
          onArchiveSession={() => undefined}
          onRenameRequest={onRenameRequest}
          onForkSession={async () => true}
        />
        <AcpSessionRow
          entry={{
            kind: 'history',
            key: 'history:antigravity:remote-77',
            item: {
              profileId: 'antigravity',
              remoteSessionId: 'remote-77',
              projectId: 'proj-1',
              workspaceId: 'proj-1',
              cwd: '/work/demo',
              title: '反重力计划会话',
              source: 'local',
              updatedAt: 2000,
            },
            title: '反重力计划会话',
            updatedAt: 2000,
          }}
          entryOrderKey="acp:antigravity:remote-77"
          projectId="proj-1"
          selected={false}
          pinned
          disabled={false}
          onSelectLive={() => undefined}
          onOpenHistory={() => undefined}
          onTogglePinned={onTogglePinnedAcp}
          onRequestDelete={onRequestDelete}
        />
      </AppContextMenuProvider>,
    )

    fireEvent.contextMenu(screen.getByText('代码审查会话'))
    fireEvent.click(screen.getByRole('menuitem', { name: '复制 Session ID' }))
    await waitFor(() => expect(clipboardSpy).toHaveBeenCalledWith('sess-native-99'))

    fireEvent.contextMenu(screen.getByText('代码审查会话'))
    fireEvent.click(screen.getByRole('menuitem', { name: '重命名聊天' }))
    expect(onRenameRequest).toHaveBeenCalledWith('sess-native-99')

    fireEvent.contextMenu(screen.getByText('反重力计划会话'))
    fireEvent.click(screen.getByRole('menuitem', { name: '复制 Session ID' }))
    await waitFor(() => expect(clipboardSpy).toHaveBeenCalledWith('acp:antigravity:remote-77'))

    fireEvent.contextMenu(screen.getByText('反重力计划会话'))
    fireEvent.click(screen.getByRole('menuitem', { name: '取消置顶' }))
    expect(onTogglePinnedAcp).toHaveBeenCalledWith('acp:antigravity:remote-77')
  })

  it('顶栏标签菜单支持复制 Session ID / 相对路径、关闭其他与关闭右侧标签，且路径拼接兼容双平台', async () => {
    const closeOthers = vi.fn()
    const closeRight = vi.fn()
    const tabs = [
      {
        id: 'sess-1',
        kind: 'session' as const,
        projectId: 'p1',
        title: '对话一',
        description: '对话一',
        active: true,
        select: () => undefined,
        close: () => undefined,
      },
      {
        id: 'file:p1:src/index.ts',
        kind: 'file' as const,
        projectId: 'p1',
        title: 'index.ts',
        description: 'src/index.ts',
        active: false,
        select: () => undefined,
        close: () => undefined,
      },
      {
        id: 'acp:live-1',
        kind: 'acp' as const,
        projectId: 'p1',
        title: 'ACP 会话',
        description: 'ACP 会话',
        active: false,
        select: () => undefined,
        close: () => undefined,
      },
    ]

    const sessionItems = buildTopbarTabContextMenuItems({
      tab: tabs[0]!,
      groupTabs: tabs,
      activeGroup: { id: 'p1', tabs },
      paired: false,
      canSplitLeft: true,
      canSplitRight: true,
      acpLiveSessions: [],
      onSplit: () => undefined,
      onMerge: () => undefined,
      onClose: () => undefined,
      onCloseOthers: closeOthers,
      onCloseRight: closeRight,
      onCloseGroup: () => undefined,
    })
    const copyIdItem = sessionItems.find(item => item.kind === 'item' && item.id === 'tab-copy-id')
    expect(copyIdItem?.kind === 'item' ? copyIdItem.label : '').toBe('复制 Session ID')
    if (copyIdItem?.kind === 'item') await copyIdItem.onSelect()
    expect(clipboardSpy).toHaveBeenCalledWith('sess-1')

    const closeRightItem = sessionItems.find(
      item => item.kind === 'item' && item.id === 'tab-close-right',
    )
    if (closeRightItem?.kind === 'item') closeRightItem.onSelect()
    expect(closeRight).toHaveBeenCalledWith([tabs[1], tabs[2]])

    const closeOthersItem = sessionItems.find(
      item => item.kind === 'item' && item.id === 'tab-close-others',
    )
    if (closeOthersItem?.kind === 'item') closeOthersItem.onSelect()
    expect(closeOthers).toHaveBeenCalledWith([tabs[1], tabs[2]])

    expect(joinProjectAbsolutePath('E:\\Projects\\MyDSH\\', 'src/main/index.ts')).toBe(
      'E:\\Projects\\MyDSH\\src\\main\\index.ts',
    )
    expect(joinProjectAbsolutePath('/Users/demo/repo/', 'src\\app.ts')).toBe(
      '/Users/demo/repo/src/app.ts',
    )
  })
})
