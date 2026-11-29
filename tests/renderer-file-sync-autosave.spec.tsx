// @vitest-environment jsdom
/**
 * 渲染进程文件工作区自动保存、外部变更热同步、冲突解除与搜索稳定性单元测试。
 */
import { Provider } from '@umijs/max'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import useWorkspaceModel from '../src/renderer/src/models/workspace.ts'
import {
  ProjectWorkspaceProvider,
  useProjectWorkspace,
} from '../src/renderer/src/features/project-workspace/ProjectWorkspaceProvider.tsx'
import { isDocumentDirty } from '../src/renderer/src/features/project-workspace/workspace-project.ts'
import { ProjectSearchDialog } from '../src/renderer/src/features/files/ProjectSearchDialog.tsx'
import type { DesktopProjectEvent } from '../src/shared/project-events.ts'
import type { DesktopBridge, DesktopSettings } from '../src/renderer/src/platform/contracts.ts'

interface HarnessDiskEntry {
  content: string
  revision: string
}

interface WorkspaceTestHarness {
  readonly disk: Map<string, HarnessDiskEntry>
  readonly bridge: DesktopBridge
  readonly writeCalls: Array<{ relativePath: string; content: string; expectedRevision?: string }>
  readonly searchCalls: string[]
  readonly cancelSearch: ReturnType<typeof vi.fn>
  readonly setDocumentEdited: ReturnType<typeof vi.fn>
  readonly resolveClose: ReturnType<typeof vi.fn>
  emitProjectEvent: (event: DesktopProjectEvent) => void
  emitCloseRequested: () => void
  emitSettingsChanged: (settings: DesktopSettings) => void
  setWriteInterceptor: (
    interceptor:
      | ((payload: {
          relativePath: string
          content: string
          expectedRevision?: string
        }) => Promise<unknown>)
      | null,
  ) => void
  setDirectoryEntries: (
    entries: Array<{ name: string; relativePath: string; kind: 'file' | 'directory' }>,
  ) => void
}

function makeSettings(overrides: Partial<DesktopSettings> = {}): DesktopSettings {
  return {
    version: 7,
    revision: 0,
    colorScheme: 'system',
    canvasColorScheme: 'follow-interface',
    fontFamily: 'system',
    fontSize: 13,
    editorFontSize: 13,
    editorLineHeight: 'standard',
    editorLigatures: false,
    editorAutoSave: true,
    islandGap: 10,
    accentColor: '#5b6cff',
    canvasTransparency: 0,
    contentScrimOpacity: 0,
    backgrounds: { canvas: null, sidebar: null, content: null },
    ...overrides,
  }
}

function makeRevision(seed: number): string {
  return `sha256:${String(seed).padStart(64, '0')}`
}

const defaultHostCall: DesktopBridge['host']['call'] = async (operation, payload) => {
  if (operation === 'listSessions') {
    return {
      items: [
        {
          sessionId: '会话-1',
          updatedAt: 100,
          running: false,
          blank: false,
          cwd: '/work/测试项目',
        },
      ],
    }
  }
  if (operation === 'loadSessionPage') return { records: [], sessionId: payload.sessionId }
  throw new Error(`测试未处理 Host 操作：${operation}`)
}

function createWorkspaceHarness(
  options: { readonly editorAutoSave?: boolean } = {},
): WorkspaceTestHarness {
  let revisionSeed = 1
  const disk = new Map<string, HarnessDiskEntry>([
    ['a.ts', { content: 'const a = 1\n', revision: makeRevision(revisionSeed++) }],
    ['b.ts', { content: 'const b = 2\n', revision: makeRevision(revisionSeed++) }],
  ])
  let rootEntries: Array<{ name: string; relativePath: string; kind: 'file' | 'directory' }> = [
    { name: 'a.ts', relativePath: 'a.ts', kind: 'file' },
    { name: 'b.ts', relativePath: 'b.ts', kind: 'file' },
  ]
  const writeCalls: WorkspaceTestHarness['writeCalls'] = []
  const searchCalls: string[] = []
  const cancelSearch = vi.fn()
  const setDocumentEdited = vi.fn(async () => {})
  const resolveClose = vi.fn(async () => {})
  let currentSettings = makeSettings({ editorAutoSave: options.editorAutoSave ?? true })
  const projectListeners = new Set<(event: DesktopProjectEvent) => void>()
  const closeListeners = new Set<() => void>()
  const settingsListeners = new Set<(settings: DesktopSettings) => void>()
  let writeInterceptor:
    | ((payload: {
        relativePath: string
        content: string
        expectedRevision?: string
      }) => Promise<unknown>)
    | null = null

  const readFileEntry = (relativePath: string) => {
    const entry = disk.get(relativePath)
    if (entry === undefined) throw new Error(`文件不存在：${relativePath}`)
    return {
      kind: 'text' as const,
      relativePath,
      content: entry.content,
      revision: entry.revision,
      byteLength: entry.content.length,
      lineCount: entry.content.split('\n').length,
      language: 'typescript',
    }
  }

  const handleWriteFile = async (payload: Record<string, unknown>) => {
    const relativePath = String(payload.relativePath)
    const content = String(payload.content)
    const call =
      typeof payload.expectedRevision === 'string'
        ? { relativePath, content, expectedRevision: payload.expectedRevision }
        : { relativePath, content }
    writeCalls.push(call)
    if (writeInterceptor !== null) return writeInterceptor(call)
    const existing = disk.get(relativePath)
    if (existing === undefined) throw new Error('目标文件已从磁盘删除，无法直接保存')
    if (call.expectedRevision !== undefined && existing.revision !== call.expectedRevision) {
      return {
        status: 'conflict',
        relativePath,
        currentRevision: existing.revision,
        currentByteLength: existing.content.length,
      }
    }
    const nextRevision = makeRevision(revisionSeed++)
    disk.set(relativePath, { content, revision: nextRevision })
    return {
      status: 'saved',
      file: readFileEntry(relativePath),
    }
  }

  const bridge: DesktopBridge = {
    version: 24,
    remote: {
      call: async () => {
        throw new Error('测试未声明扩展 Remote')
      },
      cancelCall: async () => {},
      follow: () => () => {},
    },
    setPluginBusyReasons: async () => {},
    getFrontendPlugins: async () => [],
    onFrontendPluginsChanged: () => () => {},
    host: {
      status: async () => ({
        kind: 'ready',
        ownership: 'external',
        identity: { reportedVersion: '测试版本' },
      }),
      call: defaultHostCall,
      onStatusChanged: () => () => {},
      onSessionFrame: () => () => {},
    },
    settings: {
      read: async () => currentSettings,
      update: async patch => {
        currentSettings = { ...currentSettings, ...patch }
        return currentSettings
      },
      chooseBackground: async () => null,
      applyBackground: async () => currentSettings,
      cancelBackground: async () => undefined,
      clearBackground: async () => currentSettings,
      onChanged: listener => {
        settingsListeners.add(listener)
        return () => {
          settingsListeners.delete(listener)
        }
      },
      onOpenRequested: () => () => {},
    },
    lifecycle: {
      setDocumentEdited,
      onCloseRequested: listener => {
        closeListeners.add(listener)
        return () => {
          closeListeners.delete(listener)
        }
      },
      resolveClose,
    },
    projects: {
      list: async () => [
        {
          id: '项目-1',
          name: '测试项目',
          cwd: '/work/测试项目',
          displayPath: '/work/测试项目',
          sessionCount: 1,
          lastActivity: 100,
        },
      ],
      onEvent: listener => {
        projectListeners.add(listener)
        return () => {
          projectListeners.delete(listener)
        }
      },
      call: async (operation, payload) => {
        if (operation === 'buildFileIndex') return { phase: 'ready', fileCount: rootEntries.length }
        if (operation === 'listDirectory') {
          return {
            relativePath: String(payload.relativePath ?? ''),
            truncated: false,
            entries: rootEntries,
          }
        }
        if (operation === 'readFile') return readFileEntry(String(payload.relativePath))
        if (operation === 'writeFile') return handleWriteFile(payload)
        if (operation === 'searchContent') {
          const query = String(payload.query ?? '')
          searchCalls.push(query)
          return {
            items: [{ relativePath: 'a.ts', line: 1, column: 1, preview: `命中 ${query}` }],
            hasMore: false,
          }
        }
        if (operation === 'cancelContentSearch') {
          cancelSearch()
          return { cancelled: true }
        }
        throw new Error(`测试未处理项目操作：${operation}`)
      },
    },
  }

  return {
    disk,
    bridge,
    writeCalls,
    searchCalls,
    cancelSearch,
    setDocumentEdited,
    resolveClose,
    emitProjectEvent: event => {
      for (const listener of projectListeners) listener(event)
    },
    emitCloseRequested: () => {
      for (const listener of closeListeners) listener()
    },
    emitSettingsChanged: settings => {
      currentSettings = settings
      for (const listener of settingsListeners) listener(settings)
    },
    setWriteInterceptor: interceptor => {
      writeInterceptor = interceptor
    },
    setDirectoryEntries: entries => {
      rootEntries = entries
    },
  }
}

afterEach(() => {
  vi.useRealTimers()
  cleanup()
  delete window.dshDesktop
})

describe('文件工作区自动保存、外部同步与搜索稳定性', () => {
  it('默认停顿 1 秒后自动保存，切标签与窗口失焦时立即 flush，关闭开关后不自动落盘', async () => {
    const harness = createWorkspaceHarness({ editorAutoSave: true })
    window.dshDesktop = harness.bridge
    let workspace!: ReturnType<typeof useProjectWorkspace>
    function Probe() {
      workspace = useProjectWorkspace()
      return null
    }
    render(
      <Provider models={{ workspace: useWorkspaceModel }}>
        <ProjectWorkspaceProvider>
          <Probe />
        </ProjectWorkspaceProvider>
      </Provider>,
    )

    await waitFor(() => expect(workspace.fileIndexStatus.phase).toBe('ready'))
    await act(async () => {
      await workspace.openPinnedFile('a.ts')
      await workspace.openPinnedFile('b.ts')
      workspace.selectFileTab('a.ts')
    })

    vi.useFakeTimers()
    act(() => {
      workspace.updateFileDraft('const a = 10\n')
    })
    expect(harness.writeCalls).toHaveLength(0)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_050)
    })
    expect(harness.writeCalls).toHaveLength(1)
    expect(harness.disk.get('a.ts')?.content).toBe('const a = 10\n')
    expect(isDocumentDirty(workspace.documents['a.ts'])).toBe(false)

    // 切换标签时立即 flush，无需等待 1 秒防抖。
    act(() => {
      workspace.updateFileDraft('const a = 20\n')
    })
    await act(async () => {
      workspace.selectFileTab('b.ts')
      await Promise.resolve()
    })
    expect(harness.writeCalls).toHaveLength(2)
    expect(harness.disk.get('a.ts')?.content).toBe('const a = 20\n')

    // 窗口失焦时立即 flush 当前修改。
    act(() => {
      workspace.updateFileDraft('const b = 30\n')
    })
    await act(async () => {
      window.dispatchEvent(new Event('blur'))
      await Promise.resolve()
    })
    expect(harness.writeCalls).toHaveLength(3)
    expect(harness.disk.get('b.ts')?.content).toBe('const b = 30\n')

    // 关闭自动保存开关后，停顿与失焦均不再自动写入。
    act(() => {
      harness.emitSettingsChanged(makeSettings({ editorAutoSave: false }))
    })
    act(() => {
      workspace.updateFileDraft('const b = 40\n')
    })
    await act(async () => {
      window.dispatchEvent(new Event('blur'))
      await vi.advanceTimersByTimeAsync(2_000)
    })
    expect(harness.writeCalls).toHaveLength(3)
    expect(isDocumentDirty(workspace.documents['b.ts'])).toBe(true)
  })

  it('保存进行中继续输入不会覆盖较新草稿，并在完成后补存最新版本', async () => {
    const harness = createWorkspaceHarness({ editorAutoSave: true })
    window.dshDesktop = harness.bridge
    const firstWrite = Promise.withResolvers<unknown>()
    let writeCount = 0
    harness.setWriteInterceptor(async payload => {
      writeCount += 1
      if (writeCount === 1) {
        await firstWrite.promise
      }
      const nextRevision = makeRevision(100 + writeCount)
      harness.disk.set(payload.relativePath, {
        content: payload.content,
        revision: nextRevision,
      })
      return {
        status: 'saved',
        file: {
          kind: 'text',
          relativePath: payload.relativePath,
          content: payload.content,
          revision: nextRevision,
          byteLength: payload.content.length,
          lineCount: payload.content.split('\n').length,
          language: 'typescript',
        },
      }
    })

    let workspace!: ReturnType<typeof useProjectWorkspace>
    function Probe() {
      workspace = useProjectWorkspace()
      return null
    }
    render(
      <Provider models={{ workspace: useWorkspaceModel }}>
        <ProjectWorkspaceProvider>
          <Probe />
        </ProjectWorkspaceProvider>
      </Provider>,
    )

    await waitFor(() => expect(workspace.fileIndexStatus.phase).toBe('ready'))
    await act(async () => {
      await workspace.openPinnedFile('a.ts')
    })

    act(() => {
      workspace.updateFileDraft('第一版草稿\n')
    })
    let pendingSave!: Promise<boolean>
    act(() => {
      pendingSave = workspace.saveFile()
    })
    act(() => {
      workspace.updateFileDraft('第一版草稿\n继续输入的新内容\n')
    })
    await act(async () => {
      firstWrite.resolve(undefined)
      await pendingSave
    })

    expect(workspace.documents['a.ts']?.fileDraft).toBe('第一版草稿\n继续输入的新内容\n')
    expect(isDocumentDirty(workspace.documents['a.ts'])).toBe(true)
    expect(workspace.documents['a.ts']?.selectedFile?.kind).toBe('text')
    if (workspace.documents['a.ts']?.selectedFile?.kind === 'text') {
      expect(workspace.documents['a.ts'].selectedFile.content).toBe('第一版草稿\n')
    }
  })

  it('外部文件变更事件会静默热重载干净文件、给脏文件标冲突、标记删除并刷新目录', async () => {
    const harness = createWorkspaceHarness({ editorAutoSave: false })
    window.dshDesktop = harness.bridge
    let workspace!: ReturnType<typeof useProjectWorkspace>
    function Probe() {
      workspace = useProjectWorkspace()
      return null
    }
    render(
      <Provider models={{ workspace: useWorkspaceModel }}>
        <ProjectWorkspaceProvider>
          <Probe />
        </ProjectWorkspaceProvider>
      </Provider>,
    )

    await waitFor(() => expect(workspace.fileIndexStatus.phase).toBe('ready'))
    await act(async () => {
      await workspace.openPinnedFile('a.ts')
      await workspace.openPinnedFile('b.ts')
    })
    act(() => {
      workspace.updateFileDraft('本地未保存修改\n', 'b.ts')
    })
    const initialToken = workspace.documents['a.ts']?.externalSyncToken ?? 0

    // 外部改写 a.ts（干净）和 b.ts（脏），并新增 c.ts。
    harness.disk.set('a.ts', { content: 'const a = 999\n', revision: makeRevision(50) })
    harness.disk.set('b.ts', { content: 'const b = 888\n', revision: makeRevision(51) })
    harness.setDirectoryEntries([
      { name: 'a.ts', relativePath: 'a.ts', kind: 'file' },
      { name: 'b.ts', relativePath: 'b.ts', kind: 'file' },
      { name: 'c.ts', relativePath: 'c.ts', kind: 'file' },
    ])

    act(() => {
      harness.emitProjectEvent({
        type: 'files-changed',
        projectId: '项目-1',
        paths: ['a.ts', 'b.ts', 'c.ts'],
        overflow: false,
        reason: 'watcher',
        timestamp: Date.now(),
      })
    })

    await waitFor(() => {
      expect(workspace.documents['a.ts']?.fileDraft).toBe('const a = 999\n')
      expect(workspace.documents['a.ts']?.externalSyncToken).toBe(initialToken + 1)
      expect(workspace.documents['b.ts']?.fileConflict?.currentRevision).toBe(makeRevision(51))
      expect(workspace.directories['']?.entries.some(entry => entry.relativePath === 'c.ts')).toBe(
        true,
      )
    })
    expect(workspace.documents['b.ts']?.fileDraft).toBe('本地未保存修改\n')

    // 外部删除 a.ts 时标记 deleted 状态。
    harness.disk.delete('a.ts')
    act(() => {
      harness.emitProjectEvent({
        type: 'files-changed',
        projectId: '项目-1',
        paths: ['a.ts'],
        overflow: false,
        reason: 'watcher',
        timestamp: Date.now(),
      })
    })
    await waitFor(() => {
      expect(workspace.documents['a.ts']?.externalStatus).toBe('deleted')
    })
  })

  it('保存后继续遇到磁盘冲突时解除关闭弹窗死锁，并去重 documentEdited 通知', async () => {
    const harness = createWorkspaceHarness({ editorAutoSave: false })
    window.dshDesktop = harness.bridge
    let workspace!: ReturnType<typeof useProjectWorkspace>
    function Probe() {
      workspace = useProjectWorkspace()
      return null
    }
    render(
      <Provider models={{ workspace: useWorkspaceModel }}>
        <ProjectWorkspaceProvider>
          <Probe />
        </ProjectWorkspaceProvider>
      </Provider>,
    )

    await waitFor(() => expect(workspace.fileIndexStatus.phase).toBe('ready'))
    await act(async () => {
      await workspace.openPinnedFile('a.ts')
      await workspace.openPinnedFile('b.ts')
    })

    harness.setDocumentEdited.mockClear()
    act(() => {
      workspace.updateFileDraft('修改-1\n', 'a.ts')
    })
    await waitFor(() => expect(harness.setDocumentEdited).toHaveBeenCalledWith(true))
    expect(harness.setDocumentEdited).toHaveBeenCalledTimes(1)

    // 继续编辑同一文件不应重复触发 setDocumentEdited IPC。
    act(() => {
      workspace.updateFileDraft('修改-2\n', 'a.ts')
      workspace.updateFileDraft('修改-3\n', 'a.ts')
    })
    expect(harness.setDocumentEdited).toHaveBeenCalledTimes(1)

    // 模拟外部修改了 a.ts，当前停留在 b.ts，然后请求关闭窗口。
    harness.disk.set('a.ts', { content: '外部磁盘新版\n', revision: makeRevision(99) })
    act(() => {
      harness.emitCloseRequested()
    })
    expect(workspace.unsavedChangesReason).toBe('关闭 MyDSH')
    expect(workspace.unsavedChangesPaths).toEqual(['a.ts'])

    await act(async () => {
      await workspace.resolveUnsavedChanges('save')
    })

    // 冲突发生后必须关闭未保存弹窗、取消窗口关闭并切换到冲突文件 a.ts。
    expect(workspace.unsavedChangesReason).toBeNull()
    expect(harness.resolveClose).toHaveBeenCalledWith('cancel')
    expect(workspace.selectedFile?.relativePath).toBe('a.ts')
    expect(workspace.documents['a.ts']?.fileConflict?.currentRevision).toBe(makeRevision(99))
  })

  it('ProjectSearchDialog 在工作区无关草稿更新时不会取消或重复触发搜索', async () => {
    const harness = createWorkspaceHarness({ editorAutoSave: false })
    window.dshDesktop = harness.bridge
    let workspace!: ReturnType<typeof useProjectWorkspace>
    function Probe() {
      workspace = useProjectWorkspace()
      return <ProjectSearchDialog open onClose={() => {}} />
    }
    render(
      <Provider models={{ workspace: useWorkspaceModel }}>
        <ProjectWorkspaceProvider>
          <Probe />
        </ProjectWorkspaceProvider>
      </Provider>,
    )

    await waitFor(() => expect(workspace.fileIndexStatus.phase).toBe('ready'))
    await act(async () => {
      await workspace.openPinnedFile('a.ts')
    })

    const input = screen.getByRole('searchbox')
    fireEvent.change(input, { target: { value: 'hello' } })
    await waitFor(() => expect(harness.searchCalls).toEqual(['hello']))
    expect(await screen.findByText('命中 hello')).toBeTruthy()
    const cancelCountAfterSearch = harness.cancelSearch.mock.calls.length

    act(() => {
      workspace.updateFileDraft('不相关编辑\n', 'a.ts')
    })

    expect(harness.searchCalls).toEqual(['hello'])
    expect(harness.cancelSearch.mock.calls.length).toBe(cancelCountAfterSearch)
    expect(screen.getByText('命中 hello')).toBeTruthy()
  })
})
