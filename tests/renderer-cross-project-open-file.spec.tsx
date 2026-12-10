// @vitest-environment jsdom

/**
 * 跨项目文件打开单元测试：验证从其他项目 ACP 会话点击文件链接时，
 * 首次即可完成项目切换并打开目标文件与行号，且全部项目模式下切入文件视图不回落到原生会话项目。
 */
import { Provider } from '@umijs/max'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { projectIdForCwd } from '../src/renderer/src/domain/project.ts'
import {
  ProjectWorkspaceProvider,
  useProjectWorkspace,
} from '../src/renderer/src/features/project-workspace/ProjectWorkspaceProvider.tsx'
import { useWorkspaceStore } from '../src/renderer/src/hooks/useWorkspace.ts'
import useWorkspaceModel from '../src/renderer/src/models/workspace.ts'
import type { DesktopBridge, DesktopSettings } from '../src/renderer/src/platform/contracts.ts'

const PROJECT_A_PATH = '/tmp/mydsh-cross-open-a'
const PROJECT_B_PATH = '/tmp/mydsh-cross-open-b'

const DEFAULT_SETTINGS: DesktopSettings = {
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
}

function createTwoProjectBridge() {
  const readFileCalls: Array<{ projectAccessId: string; relativePath: string }> = []
  const filesByProject: Record<string, Record<string, string>> = {
    'access-a': { 'a.ts': 'export const a = 1\n' },
    'access-b': { 'b.ts': 'line1\nline2\nexport const b = 2\n' },
  }

  const bridge = {
    version: 24,
    platform: 'darwin',
    remote: {
      call: vi.fn(async () => undefined),
      cancelCall: vi.fn(async () => undefined),
      follow: vi.fn(() => () => undefined),
    },
    setPluginBusyReasons: vi.fn(async () => undefined),
    getFrontendPlugins: vi.fn(async () => []),
    onFrontendPluginsChanged: vi.fn(() => () => undefined),
    settings: {
      read: vi.fn(async () => DEFAULT_SETTINGS),
      update: vi.fn(async () => DEFAULT_SETTINGS),
      onChanged: vi.fn(() => () => undefined),
      onOpenRequested: vi.fn(() => () => undefined),
    },
    lifecycle: {
      setDocumentEdited: vi.fn(async () => undefined),
      onCloseRequested: vi.fn(() => () => undefined),
      resolveClose: vi.fn(async () => undefined),
    },
    fileWorkspace: {
      read: vi.fn(async () => null),
      write: vi.fn(async () => undefined),
    },
    host: {
      status: vi.fn(async () => ({
        kind: 'ready' as const,
        ownership: 'external' as const,
        identity: { reportedVersion: '测试版本' },
      })),
      onStatusChanged: vi.fn(() => () => undefined),
      onSessionFrame: vi.fn(() => () => undefined),
      call: vi.fn(async (operation: string) => {
        if (operation === 'listWorkspaces') {
          return {
            items: [
              {
                workspaceId: 'ws-a',
                path: PROJECT_A_PATH,
                title: 'ProjectA',
                createdAt: '2026-12-01T00:00:00.000Z',
                updatedAt: '2026-12-01T00:00:00.000Z',
                sessionIds: ['native-a'],
              },
              {
                workspaceId: 'ws-b',
                path: PROJECT_B_PATH,
                title: 'ProjectB',
                createdAt: '2026-12-01T00:00:00.000Z',
                updatedAt: '2026-12-01T00:00:00.000Z',
                sessionIds: [],
              },
            ],
            archivedSessionIds: [],
          }
        }
        if (operation === 'listSessions') {
          return {
            items: [
              {
                sessionId: 'native-a',
                updatedAt: 200,
                running: false,
                blank: false,
                cwd: PROJECT_A_PATH,
              },
            ],
          }
        }
        if (operation === 'loadSessionPage') {
          return { events: [], hasMore: false, nextBeforeSeq: null }
        }
        return {}
      }),
    },
    projects: {
      list: vi.fn(async () => [
        {
          id: 'access-a',
          name: 'ProjectA',
          cwd: PROJECT_A_PATH,
          displayPath: PROJECT_A_PATH,
          sessionCount: 1,
          lastActivity: 200,
        },
        {
          id: 'access-b',
          name: 'ProjectB',
          cwd: PROJECT_B_PATH,
          displayPath: PROJECT_B_PATH,
          sessionCount: 0,
          lastActivity: 100,
        },
      ]),
      onEvent: vi.fn(() => () => undefined),
      call: vi.fn(async (operation: string, payload: Record<string, unknown>) => {
        const projectAccessId = String(payload.projectId ?? 'access-a')
        const files = filesByProject[projectAccessId] ?? {}
        if (operation === 'listDirectory') {
          return {
            relativePath: String(payload.relativePath ?? ''),
            truncated: false,
            entries: Object.keys(files).map(name => ({
              name,
              relativePath: name,
              kind: 'file',
            })),
          }
        }
        if (operation === 'readFile') {
          const relativePath = String(payload.relativePath ?? '')
          readFileCalls.push({ projectAccessId, relativePath })
          const content = files[relativePath]
          if (content === undefined) throw new Error(`文件不存在：${relativePath}`)
          return {
            kind: 'text',
            relativePath,
            content,
            revision: `sha256:${'1'.repeat(64)}`,
            byteLength: content.length,
            lineCount: content.split('\n').length,
            language: 'typescript',
          }
        }
        if (operation === 'buildFileIndex') {
          return { phase: 'ready', fileCount: Object.keys(files).length }
        }
        return {}
      }),
    },
  } as unknown as DesktopBridge

  return { bridge, readFileCalls }
}

afterEach(() => {
  cleanup()
  localStorage.clear()
  delete window.dshDesktop
})

describe('跨项目打开文件与全部项目 ACP 归属保持', () => {
  it('当前专注项目 A 时，从项目 B 的 ACP 会话首次点击文件即可切项目并打开目标文件与行号', async () => {
    const { bridge, readFileCalls } = createTwoProjectBridge()
    window.dshDesktop = bridge
    const projectAId = projectIdForCwd(PROJECT_A_PATH)
    const projectBId = projectIdForCwd(PROJECT_B_PATH)

    let workspace!: ReturnType<typeof useProjectWorkspace>
    let store!: ReturnType<typeof useWorkspaceStore>
    function Probe() {
      workspace = useProjectWorkspace()
      store = useWorkspaceStore()
      return null
    }
    render(
      <Provider models={{ workspace: useWorkspaceModel }}>
        <ProjectWorkspaceProvider>
          <Probe />
        </ProjectWorkspaceProvider>
      </Provider>,
    )

    await waitFor(() => expect(store.selectedProject()?.id).toBe(projectAId))
    await waitFor(() => expect(workspace.directories['']?.entries[0]?.relativePath).toBe('a.ts'))

    act(() => {
      store.selectProject(projectAId)
      store.setView('acp')
    })

    await act(async () => {
      await workspace.openFile('b.ts', 3, { projectId: projectBId })
    })

    await waitFor(() => {
      expect(store.selectedProject()?.id).toBe(projectBId)
      expect(workspace.selectedFile?.relativePath).toBe('b.ts')
      expect(workspace.selectedLine).toBe(3)
      expect(store.getSnapshot().activeView).toBe('files')
    })
    expect(readFileCalls).toContainEqual({ projectAccessId: 'access-b', relativePath: 'b.ts' })
  })

  it('全部项目模式下处于项目 B 的 ACP 会话时，点击文件切入 files 视图后仍锁定在项目 B 不回落到项目 A', async () => {
    const { bridge } = createTwoProjectBridge()
    window.dshDesktop = bridge
    const projectBId = projectIdForCwd(PROJECT_B_PATH)

    let workspace!: ReturnType<typeof useProjectWorkspace>
    let store!: ReturnType<typeof useWorkspaceStore>
    function Probe() {
      workspace = useProjectWorkspace()
      store = useWorkspaceStore()
      return null
    }
    render(
      <Provider models={{ workspace: useWorkspaceModel }}>
        <ProjectWorkspaceProvider>
          <Probe />
        </ProjectWorkspaceProvider>
      </Provider>,
    )

    await waitFor(() => expect(store.getSnapshot().projects).toHaveLength(2))
    act(() => {
      store.selectProject(null)
      store.setView('acp')
      store.setActiveAcpProjectId(projectBId)
    })
    await waitFor(() => expect(workspace.directories['']?.entries[0]?.relativePath).toBe('b.ts'))

    await act(async () => {
      await workspace.openFile('b.ts', 2, { projectId: projectBId })
    })

    await waitFor(() => {
      expect(store.getSnapshot().activeView).toBe('files')
      expect(store.getSnapshot().selectedProjectId).toBe(projectBId)
      expect(store.selectedProject()?.id).toBe(projectBId)
      expect(workspace.selectedFile?.relativePath).toBe('b.ts')
      expect(workspace.selectedLine).toBe(2)
    })
  })
})
