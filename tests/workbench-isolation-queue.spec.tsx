// @vitest-environment jsdom

/**
 * 工作台交互与项目隔离回归测试：
 * 覆盖 Work 模式与文件模式项目隔离、权限胶囊折叠阈值、QueueDock 拖拽与键盘调序、
 * ACP 队列重排参数校验以及 macOS 单标签右侧浮岛贴顶样式契约。
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AcpPromptQueue,
  assertAcpQueueUpdateRequest,
} from '../packages/acp/client/src/prompt-queue.ts'
import { checkAcpArguments } from '../src/main/runtime/acp-arguments.ts'
import { WORK_PROJECT_ID, projectIdForCwd } from '../src/renderer/src/domain/project.ts'
import { toAcpQueueActionPayload } from '../src/renderer/src/features/acp/acp-queue-adapter.ts'
import { QueueDock } from '../src/renderer/src/features/conversation/QueueDock.tsx'
import { resolveWorkspaceProject } from '../src/renderer/src/features/project-workspace/workspace-project.ts'
import { WorkspaceStore } from '../src/renderer/src/models/workspace/store.ts'
import type { DesktopBridge } from '../src/renderer/src/platform/contracts.ts'
import type { DesktopQueueSnapshot } from '../src/shared/session-live.ts'

afterEach(() => {
  cleanup()
})

function createWorkIsolationStore(withCodeProjects: boolean) {
  const hostCall = vi.fn(async (operation: string) => {
    if (operation === 'listWorkspaces') {
      return {
        items: withCodeProjects
          ? [
              {
                workspaceId: 'ws-alpha',
                path: '/work/alpha',
                title: 'Alpha',
                createdAt: '2026-12-01T00:00:00.000Z',
                updatedAt: '2026-12-01T00:00:00.000Z',
                sessionIds: [],
              },
              {
                workspaceId: 'ws-beta',
                path: '/work/beta',
                title: 'Beta',
                createdAt: '2026-12-01T00:00:00.000Z',
                updatedAt: '2026-12-01T00:00:00.000Z',
                sessionIds: [],
              },
            ]
          : [],
        archivedSessionIds: [],
      }
    }
    if (operation === 'mydshWork.info') return { path: '/work/.mydsh-work' }
    if (operation === 'listSessions') {
      return {
        items: [
          {
            sessionId: 'work-s1',
            updatedAt: 300,
            running: false,
            blank: false,
            cwd: '/work/.mydsh-work',
          },
        ],
      }
    }
    if (operation === 'loadSessionPage') {
      return { events: [], hasMore: false, nextBeforeSeq: null }
    }
    return { accepted: true }
  })
  const bridge = {
    host: {
      status: vi.fn(async () => ({ kind: 'ready' as const })),
      onStatusChanged: vi.fn(() => () => undefined),
      call: hostCall,
    },
    settings: {
      read: vi.fn(async () => ({ theme: 'dark', reducedMotion: false, transparency: true })),
      onChanged: vi.fn(() => () => undefined),
      onOpenRequested: vi.fn(() => () => undefined),
    },
  } as unknown as DesktopBridge
  const map = new Map<string, string>()
  const storage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value)
    },
    removeItem: (key: string) => {
      map.delete(key)
    },
  } as Storage
  return { store: new WorkspaceStore(bridge, storage), hostCall }
}

describe('Work 模式与文件模式项目隔离', () => {
  it('进入 Work 后切到文件模式一律回到最近代码项目，仅在文件模式主动点选 Work 才浏览 Work 目录', async () => {
    const { store } = createWorkIsolationStore(true)
    try {
      await store.initialize()
      const betaId = projectIdForCwd('/work/beta')
      store.selectProject(betaId)
      store.enterWorkMode()

      // 未显式在文件模式点选 Work 时，后台 resolveWorkspaceProject 绝不返回 workProject。
      expect(store.getSnapshot().selectedProjectId).toBe(WORK_PROJECT_ID)
      expect(store.getSnapshot().fileModeWorkExplicit).toBe(false)
      expect(resolveWorkspaceProject(store.getSnapshot())?.id).toBe(betaId)

      // 即使不传 syncNavigation（如快捷键或文件标签进入 files），也自动回退最近代码项目。
      store.setView('files')
      expect(store.getSnapshot().selectedProjectId).toBe(betaId)
      expect(store.getSnapshot().fileModeWorkExplicit).toBe(false)

      // 切回对话自动恢复 Work。
      store.setView('conversation')
      expect(store.getSnapshot().selectedProjectId).toBe(WORK_PROJECT_ID)

      // 在文件模式下主动点选 Work：留在文件模式并显式开放 Work 目录。
      store.setView('files', { syncNavigation: true })
      store.openWorkInFilesMode()
      expect(store.getSnapshot().activeView).toBe('files')
      expect(store.getSnapshot().navigationView).toBe('files')
      expect(store.getSnapshot().selectedProjectId).toBe(WORK_PROJECT_ID)
      expect(store.getSnapshot().fileModeWorkExplicit).toBe(true)
      expect(resolveWorkspaceProject(store.getSnapshot())?.id).toBe(WORK_PROJECT_ID)

      // 离开文件模式或再从常规入口进入 Work 后重置显式标记。
      store.enterWorkMode()
      expect(store.getSnapshot().fileModeWorkExplicit).toBe(false)
      expect(resolveWorkspaceProject(store.getSnapshot())?.id).toBe(betaId)
    } finally {
      store.dispose()
    }
  })

  it('无代码项目时从 Work 切入文件模式落入空项目态而非暴露 Work 目录', async () => {
    const { store } = createWorkIsolationStore(false)
    try {
      await store.initialize()
      store.enterWorkMode()
      expect(resolveWorkspaceProject(store.getSnapshot())).toBeUndefined()

      store.setView('files', { syncNavigation: true })
      expect(store.getSnapshot().selectedProjectId).toBeNull()
      expect(resolveWorkspaceProject(store.getSnapshot())).toBeUndefined()

      // 切回对话时自动恢复原 Work 空间。
      store.setView('conversation', { syncNavigation: true })
      expect(store.getSnapshot().selectedProjectId).toBe(WORK_PROJECT_ID)
    } finally {
      store.dispose()
    }
  })
})

describe('待处理消息栏拖拽与键盘调序', () => {
  const sampleQueue: DesktopQueueSnapshot = {
    totalCount: 4,
    omittedCount: 0,
    truncated: false,
    items: [
      {
        id: 'steer-1',
        placement: 'steering',
        preview: '正在插队的消息',
        previewTruncated: false,
        edit: { kind: 'editable-text', text: '正在插队的消息' },
      },
      {
        id: 'q-1',
        placement: 'queued',
        preview: '第一条排队消息',
        previewTruncated: false,
        edit: { kind: 'editable-text', text: '第一条排队消息' },
      },
      {
        id: 'q-2',
        placement: 'queued',
        preview: '第二条排队消息',
        previewTruncated: false,
        edit: { kind: 'editable-text', text: '第二条排队消息' },
      },
      {
        id: 'q-3',
        placement: 'queued',
        preview: '第三条排队消息',
        previewTruncated: false,
        edit: { kind: 'editable-text', text: '第三条排队消息' },
      },
    ],
  }

  it('仅对 queued 条目开放拖拽握把与 Alt+方向键调序，steering 条目置顶不参与重排', () => {
    const onUpdate = vi.fn(async () => true)
    render(<QueueDock queue={sampleQueue} running={true} updatingIds={[]} onUpdate={onUpdate} />)

    fireEvent.click(screen.getByRole('button', { name: '展开待处理消息' }))
    const steeringRow = document.querySelector<HTMLLIElement>('[data-queue-item-id="steer-1"]')
    const secondGrip = screen.getByRole('button', { name: '拖拽调整第 2 条待处理消息顺序' })
    expect(steeringRow?.draggable).toBe(false)

    // Alt + ArrowUp 将第 2 条 queued（下标 1）移动到下标 0。
    fireEvent.keyDown(secondGrip, { key: 'ArrowUp', altKey: true })
    expect(onUpdate).toHaveBeenCalledWith('q-2', { kind: 'reorder', targetIndex: 0 })

    // 模拟 HTML5 拖放将第 1 条拖到第 3 条下方。
    const firstRow = document.querySelector<HTMLLIElement>('[data-queue-item-id="q-1"]')!
    const thirdRow = document.querySelector<HTMLLIElement>('[data-queue-item-id="q-3"]')!
    vi.spyOn(thirdRow, 'getBoundingClientRect').mockReturnValue({
      top: 100,
      bottom: 140,
      height: 40,
      left: 0,
      right: 300,
      width: 300,
      x: 0,
      y: 100,
      toJSON: () => ({}),
    })
    const dataTransfer = {
      effectAllowed: '',
      dropEffect: '',
      setData: vi.fn(),
    }
    const createDragEvent = (type: string, clientY: number) => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientY })
      Object.defineProperty(event, 'dataTransfer', { value: dataTransfer })
      return event
    }
    fireEvent(firstRow, createDragEvent('dragstart', 20))
    fireEvent(thirdRow, createDragEvent('dragover', 135))
    fireEvent(thirdRow, createDragEvent('drop', 135))
    expect(onUpdate).toHaveBeenLastCalledWith('q-1', { kind: 'reorder', targetIndex: 2 })
  })

  it('ACP 队列与主进程参数校验完整支持 reorder 动作并原地重排', () => {
    const sessionId = '11111111-1111-4111-8111-111111111111'
    const itemId = '22222222-2222-4222-8222-222222222222'
    expect(toAcpQueueActionPayload({ kind: 'reorder', targetIndex: 1 })).toEqual({
      action: 'reorder',
      targetIndex: 1,
    })
    expect(() => {
      checkAcpArguments('updateQueue', {
        request: { sessionId, itemId, action: 'reorder', targetIndex: 1 },
      })
    }).not.toThrow()
    expect(() => {
      checkAcpArguments('updateQueue', {
        request: { sessionId, itemId, action: 'reorder', targetIndex: -1 },
      })
    }).toThrow()
    expect(
      assertAcpQueueUpdateRequest({ sessionId, itemId, action: 'reorder', targetIndex: 2 }),
    ).toMatchObject({ action: 'reorder', targetIndex: 2 })

    const events: string[][] = []
    let releaseFirst: (() => void) | undefined
    const queue = new AcpPromptQueue({
      isClosed: () => false,
      runSingleTurn: () =>
        new Promise<void>(done => {
          releaseFirst = done
        }),
      cancelActiveTurn: () => undefined,
      emit: event => {
        if (event.type === 'queue-updated') {
          events.push(event.queue.map(item => item.text))
        }
      },
    })
    void queue.submit('运行中消息')
    void queue.submit('排队 A')
    void queue.submit('排队 B')
    void queue.submit('排队 C')
    const snapshotBefore = queue.snapshot()
    expect(snapshotBefore.map(item => item.text)).toEqual(['排队 A', '排队 B', '排队 C'])
    expect(queue.update('reorder', snapshotBefore[2]!.id, null, 0)).toBe(true)
    expect(queue.snapshot().map(item => item.text)).toEqual(['排队 C', '排队 A', '排队 B'])
    expect(events.at(-1)).toEqual(['排队 C', '排队 A', '排队 B'])
    releaseFirst?.()
    queue.dispose()
  })
})

describe('权限胶囊断点与 macOS 右侧浮岛贴顶样式契约', () => {
  it('权限胶囊折叠阈值下调至 430px 且 .composer-tools 允许弹性收缩', () => {
    const controlsCss = readFileSync(
      resolve(process.cwd(), 'src/renderer/src/features/composer/ComposerControls.module.css'),
      'utf8',
    )
    const componentsCss = readFileSync(
      resolve(process.cwd(), 'src/renderer/src/styles/components.css'),
      'utf8',
    )
    expect(controlsCss).toContain('@container composer (max-width: 430px)')
    expect(controlsCss).not.toContain('@container composer (max-width: 680px)')
    expect(componentsCss).toMatch(/\.composer-tools\s*\{[^}]*flex:\s*0 1 auto;/)
    expect(componentsCss).not.toContain('.right-island-collapse')
  })

  it('macOS 单标签无顶栏态右侧浮岛贴顶并收束 .session-chrome 拖拽区至中栏', () => {
    const layoutCss = readFileSync(
      resolve(process.cwd(), 'src/renderer/src/styles/layout.css'),
      'utf8',
    )
    expect(layoutCss).toContain(
      ":root[data-platform='darwin'] .app-shell[data-session-tabs-visible='false'] > .info-island",
    )
    expect(layoutCss).toContain('grid-column: 2 / 3;')
    expect(layoutCss).toContain('grid-column: 1 / 3;')
  })
})
