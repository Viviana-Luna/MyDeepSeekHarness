/**
 * 文件工作区状态持久化单元测试（运行在 Vitest Node 进程）：
 * 验证 `FileWorkspaceStateStore` 的原子读写、并发串行化以及路径与当前标签边界校验；
 * 使用系统临时目录落盘测试文件，并在 `afterEach` 中清理全部临时目录。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn(),
    removeHandler: vi.fn(),
  },
}))

import { FileWorkspaceStateStore } from '../src/main/files/file-workspace-state-controller.ts'

const createdDirectories: string[] = []

function createTempWorkspaceDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mydsh-file-workspace-'))
  createdDirectories.push(dir)
  return dir
}

function createSampleProjectState(projectId: string) {
  return {
    projectId,
    pinnedFiles: ['README.md', 'src/main.ts'],
    previewFile: 'docs/usage.md',
    activeFile: 'src/main.ts',
    activeLine: 42,
    expandedDirectories: ['', 'src', 'docs'],
    recentFiles: ['src/main.ts', 'docs/usage.md', 'README.md'],
    treeScrollLeft: 128.4,
    treeScrollTop: 512.6,
  }
}

afterEach(() => {
  for (const dir of createdDirectories.splice(0)) {
    // Windows 下并发刚关闭的原子替换文件句柄可能短暂未释放，设置重试避免清理竞态。
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

describe('文件工作区状态持久化', () => {
  it('按项目原子写入并还原固定标签、预览文件、目录展开态、滚动偏移与并发更新', async () => {
    const storagePath = join(createTempWorkspaceDir(), 'user-data', 'file-workspace-state.json')
    const projectId = '0123456789abcdef01234567'
    const store = new FileWorkspaceStateStore(storagePath)

    const saved = await store.save(createSampleProjectState(projectId))
    const expectedNormalized = {
      projectId,
      pinnedFiles: ['README.md', 'src/main.ts'],
      previewFile: 'docs/usage.md',
      activeFile: 'src/main.ts',
      activeLine: 42,
      expandedDirectories: ['', 'src', 'docs'],
      recentFiles: ['src/main.ts', 'docs/usage.md', 'README.md'],
      treeScrollLeft: 128,
      treeScrollTop: 513,
    }

    expect(saved).toEqual(expectedNormalized)
    expect(JSON.parse(readFileSync(storagePath, 'utf8'))).toMatchObject({
      version: 1,
      projects: { [projectId]: expectedNormalized },
    })
    expect(await new FileWorkspaceStateStore(storagePath).read(projectId)).toEqual(
      expectedNormalized,
    )

    await Promise.all([
      store.save({ ...saved, activeLine: 43 }),
      store.save({ ...saved, activeLine: 44 }),
    ])
    expect(await new FileWorkspaceStateStore(storagePath).read(projectId)).toMatchObject({
      activeFile: 'src/main.ts',
      activeLine: 44,
    })
  })

  it('拦截绝对路径、父级目录穿越以及未登记在标签集合内的当前文件', async () => {
    const store = new FileWorkspaceStateStore(
      join(createTempWorkspaceDir(), 'file-workspace-state.json'),
    )
    const baseline = {
      projectId: 'fedcba9876543210fedcba98',
      pinnedFiles: ['README.md'],
      expandedDirectories: [''],
      recentFiles: ['README.md'],
      treeScrollLeft: 0,
      treeScrollTop: 0,
    }

    const rejectedCases = [
      {
        payload: { ...baseline, previewFile: '/Users/luna/secret.txt' },
        expectedError: '文件工作区路径必须位于项目内',
      },
      {
        payload: { ...baseline, expandedDirectories: ['', '../outside'] },
        expectedError: '文件工作区路径必须位于项目内',
      },
      {
        payload: { ...baseline, activeFile: 'src/missing.ts' },
        expectedError: '当前文件必须属于已保存标签',
      },
    ]

    await Promise.all(
      rejectedCases.map(item =>
        expect(store.save(item.payload)).rejects.toThrow(item.expectedError),
      ),
    )
  })
})
