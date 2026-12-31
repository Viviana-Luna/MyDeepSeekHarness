// @vitest-environment jsdom
/**
 * 会话标签与多文件工作区未保存保护单元测试（运行在 Vitest jsdom 环境）：
 * 覆盖编辑文件时关闭后台/最后会话标签与切换 Work 空间的未保存拦截保护，
 * 以及达到 12 固定标签上限时的脏预览保护、刷新读盘与切换文件不打断重载语义。
 * 每次用例结束后回收 DOM 与 `window.dshDesktop`。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Provider } from '@umijs/max'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WORK_PROJECT_ID } from '../src/renderer/src/domain/project.ts'
import {
  ProjectWorkspaceProvider,
  useProjectWorkspace,
} from '../src/renderer/src/features/project-workspace/ProjectWorkspaceProvider.tsx'
import { useWorkspaceSnapshot } from '../src/renderer/src/hooks/useWorkspace.ts'
import useWorkspaceModel from '../src/renderer/src/models/workspace.ts'
import type { DesktopBridge } from '../src/renderer/src/platform/contracts.ts'
import { buildSessionDesktopBridge } from './renderer-session-views-fixtures.ts'

function UnsavedGuardProbe() {
  const snapshot = useWorkspaceSnapshot()
  const workspace = useProjectWorkspace()
  return (
    <>
      <output aria-label="当前会话">{snapshot.selectedSessionId ?? '无会话'}</output>
      <output aria-label="当前视图">{snapshot.activeView}</output>
      <output aria-label="打开标签">{snapshot.openedSessionIds.join(',')}</output>
      <output aria-label="文件索引">{workspace.fileIndexStatus.phase}</output>
      <output aria-label="文件草稿">{workspace.fileDraft ?? '无草稿'}</output>
      <output aria-label="未保存提示">{workspace.unsavedChangesReason ?? '无提示'}</output>
      <button type="button" onClick={() => void workspace.openFile('src/main.ts')}>
        打开文件
      </button>
      <button type="button" onClick={() => workspace.updateFileDraft('本地修改')}>
        修改文件
      </button>
      <button type="button" onClick={() => workspace.closeSessionTab('会话-1')}>
        关闭会话标签
      </button>
      <button type="button" onClick={() => workspace.selectSessionTab('会话-1')}>
        返回会话标签
      </button>
      <button type="button" onClick={() => workspace.selectProject(WORK_PROJECT_ID)}>
        切换到工作
      </button>
      <button type="button" onClick={() => void workspace.resolveUnsavedChanges('cancel')}>
        取消关闭
      </button>
    </>
  )
}

function createTextFileResponse(relativePath: string, content: string) {
  return {
    kind: 'text' as const,
    relativePath,
    content,
    revision: `sha256:${'0'.repeat(64)}`,
    byteLength: content.length,
    lineCount: 1,
    language: relativePath.endsWith('.ts') ? 'typescript' : 'json',
  }
}

function createSingleSessionHostCall() {
  return vi.fn<DesktopBridge['host']['call']>(async (operation, payload) => {
    if (operation === 'listSessions') {
      return {
        items: [
          {
            sessionId: '会话-1',
            updatedAt: 100,
            running: false,
            blank: false,
            cwd: '/work/项目',
          },
        ],
      }
    }
    if (operation === 'loadSessionPage') return { records: [], sessionId: payload.sessionId }
    throw new Error(`测试未处理 Host 操作：${operation}`)
  })
}

afterEach(() => {
  cleanup()
  delete window.dshDesktop
})

describe('会话标签与多文件工作区未保存保护', () => {
  it.each([
    { label: '编辑文件时关闭后台会话标签不弹窗且保留草稿', returnToChat: false },
    {
      label: '切换至 Work 空间触发未保存拦截，取消后保留现场，关最后会话标签仍留同项目',
      returnToChat: true,
    },
  ])('$label', async ({ returnToChat }) => {
    const bridge = buildSessionDesktopBridge(createSingleSessionHostCall())
    bridge.projects = {
      list: async () => [
        {
          id: '项目访问-1',
          name: '项目',
          cwd: '/work/项目',
          displayPath: '/work/项目',
          sessionCount: 1,
          lastActivity: 100,
        },
      ],
      call: async (operation, payload) => {
        if (operation === 'buildFileIndex') return { phase: 'ready', fileCount: 2 }
        if (operation === 'listDirectory') {
          return {
            relativePath: '',
            entries: [
              { name: 'package.json', relativePath: 'package.json', kind: 'file' },
              { name: 'main.ts', relativePath: 'src/main.ts', kind: 'file' },
            ],
            truncated: false,
          }
        }
        if (operation === 'gitSummary') return { available: true, files: [] }
        if (operation === 'gitGraph') return []
        if (operation === 'readFile') {
          const relativePath = String(payload.relativePath)
          const content = relativePath === 'package.json' ? '{"scripts":{}}' : '原内容'
          return createTextFileResponse(relativePath, content)
        }
        if (operation === 'cancelContentSearch') return { cancelled: true }
        throw new Error(`测试未处理项目操作：${operation}`)
      },
    }
    window.dshDesktop = bridge

    render(
      <Provider models={{ workspace: useWorkspaceModel }}>
        <ProjectWorkspaceProvider>
          <UnsavedGuardProbe />
        </ProjectWorkspaceProvider>
      </Provider>,
    )

    await waitFor(() => expect(screen.getByLabelText('文件索引').textContent).toBe('ready'))
    fireEvent.click(screen.getByRole('button', { name: '打开文件' }))
    await waitFor(() => expect(screen.getByLabelText('文件草稿').textContent).toBe('原内容'))
    fireEvent.click(screen.getByRole('button', { name: '修改文件' }))
    await waitFor(() => expect(screen.getByLabelText('文件草稿').textContent).toBe('本地修改'))

    if (!returnToChat) {
      fireEvent.click(screen.getByRole('button', { name: '关闭会话标签' }))
      expect(screen.getByLabelText('未保存提示').textContent).toBe('无提示')
      expect(screen.getByLabelText('打开标签').textContent).toBe('')
      expect(screen.getByLabelText('当前视图').textContent).toBe('files')
      expect(screen.getByLabelText('文件草稿').textContent).toBe('本地修改')
      return
    }

    fireEvent.click(screen.getByRole('button', { name: '返回会话标签' }))
    fireEvent.click(screen.getByRole('button', { name: '切换到工作' }))
    expect(screen.getByLabelText('未保存提示').textContent).toBe('切换项目')
    expect(screen.getByLabelText('当前会话').textContent).toBe('会话-1')
    expect(screen.getByLabelText('打开标签').textContent).toBe('会话-1')

    fireEvent.click(screen.getByRole('button', { name: '取消关闭' }))
    await waitFor(() => expect(screen.getByLabelText('未保存提示').textContent).toBe('无提示'))
    expect(screen.getByLabelText('当前会话').textContent).toBe('会话-1')
    expect(screen.getByLabelText('打开标签').textContent).toBe('会话-1')
    expect(screen.getByLabelText('文件草稿').textContent).toBe('本地修改')

    fireEvent.click(screen.getByRole('button', { name: '关闭会话标签' }))
    expect(screen.getByLabelText('未保存提示').textContent).toBe('无提示')
    expect(screen.getByLabelText('打开标签').textContent).toBe('')
    expect(screen.getByLabelText('文件草稿').textContent).toBe('本地修改')
  })

  it('达到 12 固定标签上限时保护未保存预览文件，支持显式刷新读盘且切文件不打断重载', async () => {
    const pinnedPaths = Array.from({ length: 12 }, (_, idx) => `固定-${String(idx)}.ts`)
    const diskContents = Object.fromEntries(
      [...pinnedPaths, '预览.ts', '其他.ts'].map(filePath => [filePath, '磁盘原文']),
    )
    const deferredReload = Promise.withResolvers<ReturnType<typeof createTextFileResponse>>()
    let delayFirstPinned = false

    const bridge = buildSessionDesktopBridge(createSingleSessionHostCall())
    bridge.projects = {
      list: async () => [
        {
          id: '项目访问-1',
          name: '项目',
          cwd: '/work/项目',
          displayPath: '/work/项目',
          sessionCount: 1,
          lastActivity: 100,
        },
      ],
      call: async (operation, payload) => {
        if (operation === 'buildFileIndex') return { phase: 'ready', fileCount: 14 }
        if (operation === 'listDirectory') {
          return {
            relativePath: '',
            truncated: false,
            entries: Object.keys(diskContents).map(relativePath => ({
              name: relativePath,
              relativePath,
              kind: 'file',
            })),
          }
        }
        if (operation === 'cancelContentSearch') return { cancelled: true }
        if (operation === 'readFile') {
          const targetPath = String(payload.relativePath)
          if (delayFirstPinned && targetPath === '固定-0.ts') return deferredReload.promise
          return createTextFileResponse(targetPath, diskContents[targetPath]!)
        }
        throw new Error(`测试未处理项目操作：${operation}`)
      },
    }
    window.dshDesktop = bridge

    let workspace!: ReturnType<typeof useProjectWorkspace>
    function WorkspaceRefCapture() {
      workspace = useProjectWorkspace()
      return null
    }

    render(
      <Provider models={{ workspace: useWorkspaceModel }}>
        <ProjectWorkspaceProvider>
          <WorkspaceRefCapture />
        </ProjectWorkspaceProvider>
      </Provider>,
    )

    await waitFor(() => expect(workspace.fileIndexStatus.phase).toBe('ready'))

    // 按序打开 12 个固定标签以触及固定上限，再检验脏预览切换拦截。
    await pinnedPaths.reduce(async (previous, filePath) => {
      await previous
      await act(async () => {
        await workspace.openPinnedFile(filePath)
      })
    }, Promise.resolve())

    await act(async () => {
      await workspace.openFile('预览.ts')
    })
    act(() => {
      workspace.updateFileDraft('不能丢失的草稿')
    })

    await act(async () => {
      await workspace.openFile('其他.ts')
    })
    expect(workspace.unsavedChangesPaths).toEqual(['预览.ts'])

    await act(async () => {
      await workspace.resolveUnsavedChanges('cancel')
    })
    expect(workspace.documents['预览.ts']?.fileDraft).toBe('不能丢失的草稿')
    expect(workspace.selectedFile?.relativePath).toBe('预览.ts')

    await act(async () => {
      await workspace.openFile('其他.ts')
      await workspace.resolveUnsavedChanges('discard')
    })
    expect(workspace.selectedFile?.relativePath).toBe('其他.ts')
    expect(workspace.documents['预览.ts']).toBeUndefined()

    await act(async () => {
      await workspace.openFile('固定-0.ts')
    })
    diskContents['固定-0.ts'] = '外部修改后的磁盘内容'
    await act(async () => {
      await workspace.refresh()
    })
    expect(workspace.fileDraft).toBe('外部修改后的磁盘内容')

    delayFirstPinned = true
    let reloadTask!: Promise<void>
    act(() => {
      reloadTask = workspace.reloadSelectedFile()
    })
    expect(workspace.documents['固定-0.ts']?.fileSaving).toBe(true)

    await act(async () => {
      await workspace.openFile('固定-1.ts')
    })
    await act(async () => {
      deferredReload.resolve(createTextFileResponse('固定-0.ts', '重载完成'))
      await reloadTask
    })
    expect(workspace.selectedFile?.relativePath).toBe('固定-1.ts')
    expect(workspace.documents['固定-0.ts']).toMatchObject({
      fileSaving: false,
      fileDraft: '重载完成',
    })

    await act(async () => {
      await workspace.openFile('固定-0.ts')
    })
    expect(workspace.fileSaving).toBe(false)
    expect(workspace.fileDraft).toBe('重载完成')
  })
})
