// @vitest-environment jsdom
/**
 * 回归验证项目文件树的 Git 忽略状态识别、解析与弱化视觉渲染：
 * - 后端 `listDirectory` 通过 `git check-ignore --stdin -z` 精确标记被忽略的目录、文件与嵌套项；
 * - 已被 Git 跟踪的文件不误标忽略；非 Git 目录与不可用 `git` 时安全降级；
 * - 前端解析保留 `gitIgnored`，`ProjectFileTree` 渲染 `data-git-ignored="true"` 与样式规则。
 */
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  callProjectService,
  ProjectAccessRegistry,
  type ProjectDirectoryEntry,
} from '../src/runtime/workspace/project-service.ts'
import { resolveGitIgnoredPaths } from '../src/runtime/workspace/git-ignore-resolver.ts'
import { parseDirectoryListing } from '../src/renderer/src/features/project-workspace/project-types.ts'

const mockedWorkspace = vi.hoisted(() => ({
  directories: {} as Record<
    string,
    {
      relativePath: string
      entries: Array<{
        name: string
        relativePath: string
        kind: 'directory' | 'file' | 'symlink'
        gitIgnored?: boolean
      }>
      truncated: boolean
    }
  >,
  expandedDirectories: new Set<string>(['']),
  selectedFile: null as { relativePath: string } | null,
  loading: false,
  fileIndexStatus: { phase: 'ready' as const, fileCount: 4 },
  treeScrollLeft: 0,
  treeScrollTop: 0,
  treeScrollRestoreRevision: 0,
  toggleDirectory: vi.fn(async () => undefined),
  updateTreeScroll: vi.fn(),
}))

vi.mock('../src/renderer/src/features/project-workspace/ProjectWorkspaceProvider.tsx', () => ({
  useProjectWorkspace: () => mockedWorkspace,
}))

import { ProjectFileTree } from '../src/renderer/src/features/files/ProjectFileTree.tsx'

const execFileAsync = promisify(execFile)
const temporaryRoots: string[] = []

function createTempDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `mydsh-gitignore-${label}-`))
  temporaryRoots.push(dir)
  return dir
}

async function runGit(cwd: string, args: readonly string[]): Promise<void> {
  await execFileAsync('git', [...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' },
  })
}

async function listEntries(
  cwd: string,
  relativePath = '',
): Promise<readonly ProjectDirectoryEntry[]> {
  const registry = new ProjectAccessRegistry()
  const projects = await registry.replaceFromSessionList({
    items: [{ sessionId: 's1', cwd, updatedAt: 100 }],
  })
  const result = (await callProjectService(registry, 'listDirectory', {
    projectId: projects[0]!.id,
    relativePath,
  })) as { entries: ProjectDirectoryEntry[] }
  return result.entries
}

afterEach(async () => {
  cleanup()
  vi.clearAllMocks()
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map(dir => rm(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 })),
  )
})

describe('文件树 Git 忽略状态后端识别', () => {
  it('按 .gitignore 标记被忽略的文件、目录与嵌套子项，不误标已跟踪文件', async () => {
    const repo = createTempDir('repo')
    await runGit(repo, ['init'])
    await runGit(repo, ['config', 'user.email', 'test@example.com'])
    await runGit(repo, ['config', 'user.name', 'Test'])

    writeFileSync(join(repo, '.gitignore'), 'dist/\n*.log\n中文忽略.txt\n')
    writeFileSync(join(repo, 'index.ts'), 'export const a = 1\n')
    writeFileSync(join(repo, 'debug.log'), 'log\n')
    writeFileSync(join(repo, '中文忽略.txt'), 'ignored\n')
    writeFileSync(join(repo, 'tracked.log'), 'tracked\n')
    mkdirSync(join(repo, 'dist', 'assets'), { recursive: true })
    writeFileSync(join(repo, 'dist', 'bundle.js'), 'console.log(1)\n')

    await runGit(repo, ['add', '.gitignore', 'index.ts'])
    await runGit(repo, ['add', '-f', 'tracked.log'])

    const rootEntries = await listEntries(repo)
    const byName = new Map(rootEntries.map(entry => [entry.name, entry]))

    expect(byName.get('dist')?.gitIgnored).toBe(true)
    expect(byName.get('debug.log')?.gitIgnored).toBe(true)
    expect(byName.get('中文忽略.txt')?.gitIgnored).toBe(true)
    expect(byName.get('index.ts')?.gitIgnored).toBeUndefined()
    expect(byName.get('.gitignore')?.gitIgnored).toBeUndefined()
    // 强制加入索引的已跟踪文件不标记为忽略
    expect(byName.get('tracked.log')?.gitIgnored).toBeUndefined()

    // 展开被忽略的目录时，内部条目同样继承忽略状态
    const distEntries = await listEntries(repo, 'dist')
    expect(distEntries.find(item => item.name === 'bundle.js')?.gitIgnored).toBe(true)
    expect(distEntries.find(item => item.name === 'assets')?.gitIgnored).toBe(true)

    // 传入以 `:` 开头的 pathspec 特殊候选名时，不得触发 git 退出码 128 导致整批忽略结果被清空。
    const withMagicCandidate = await resolveGitIgnoredPaths(repo, [
      { relativePath: ':magic-name.txt', kind: 'file' },
      { relativePath: 'dist', kind: 'directory' },
      { relativePath: 'debug.log', kind: 'file' },
      { relativePath: 'index.ts', kind: 'file' },
    ])
    expect(withMagicCandidate.has('dist')).toBe(true)
    expect(withMagicCandidate.has('debug.log')).toBe(true)
    expect(withMagicCandidate.has('index.ts')).toBe(false)
  })

  it('非 Git 目录与不可用 git 路径均安全降级，不影响正常文件列表返回', async () => {
    const plain = createTempDir('plain')
    writeFileSync(join(plain, 'notes.md'), '# hello\n')
    mkdirSync(join(plain, 'dist'))

    const entries = await listEntries(plain)
    expect(entries.map(item => item.name)).toEqual(['dist', 'notes.md'])
    expect(entries.every(item => item.gitIgnored === undefined)).toBe(true)

    const previousGit = process.env.MYDSH_GIT_EXECUTABLE
    process.env.MYDSH_GIT_EXECUTABLE = 'definitely-nonexistent-git-binary-mydsh'
    try {
      const degraded = await listEntries(plain)
      expect(degraded.map(item => item.name)).toEqual(['dist', 'notes.md'])
      expect(degraded.every(item => item.gitIgnored === undefined)).toBe(true)
    } finally {
      if (previousGit === undefined) delete process.env.MYDSH_GIT_EXECUTABLE
      else process.env.MYDSH_GIT_EXECUTABLE = previousGit
    }
  })
})

describe('文件树 Git 忽略项前端解析与渲染', () => {
  it('parseDirectoryListing 保留 gitIgnored，ProjectFileTree 渲染忽略属性与样式规则', () => {
    const parsed = parseDirectoryListing({
      relativePath: '',
      truncated: false,
      entries: [
        { name: 'dist', relativePath: 'dist', kind: 'directory', gitIgnored: true },
        { name: 'src', relativePath: 'src', kind: 'directory' },
        { name: 'debug.log', relativePath: 'debug.log', kind: 'file', size: 12, gitIgnored: true },
        { name: 'README.md', relativePath: 'README.md', kind: 'file', size: 32 },
      ],
    })
    expect(parsed.entries[0]?.gitIgnored).toBe(true)
    expect(parsed.entries[1]?.gitIgnored).toBeUndefined()
    expect(parsed.entries[2]?.gitIgnored).toBe(true)
    expect(parsed.entries[3]?.gitIgnored).toBeUndefined()

    mockedWorkspace.directories = { '': parsed }
    const onOpenFile = vi.fn()
    render(<ProjectFileTree onOpenFile={onOpenFile} />)

    const distButton = screen.getByRole('button', { name: /dist/u })
    const srcButton = screen.getByRole('button', { name: /src/u })
    const logButton = screen.getByRole('button', { name: /debug\.log/u })
    const readmeButton = screen.getByRole('button', { name: /README\.md/u })

    expect(distButton.getAttribute('data-git-ignored')).toBe('true')
    expect(distButton.getAttribute('title')).toContain('已被 Git 忽略')
    expect(srcButton.getAttribute('data-git-ignored')).toBeNull()
    expect(logButton.getAttribute('data-git-ignored')).toBe('true')
    expect(logButton.getAttribute('title')).toContain('已被 Git 忽略')
    expect(readmeButton.getAttribute('data-git-ignored')).toBeNull()

    // 被忽略的文件和目录仍可正常打开与展开
    fireEvent.click(logButton)
    expect(onOpenFile).toHaveBeenCalledWith('debug.log')
    fireEvent.click(distButton)
    expect(mockedWorkspace.toggleDirectory).toHaveBeenCalledWith('dist')

    const css = readFileSync(
      resolve(process.cwd(), 'src/renderer/src/features/files/files.css'),
      'utf8',
    )
    expect(css).toContain(".tree-row[data-git-ignored='true']")
    expect(css).toContain('color: GrayText;')
    expect(css).toContain(
      ".tree-row-shell:hover > .tree-row[data-git-ignored='true']:not(.is-selected)",
    )
    expect(css).toContain(".tree-row[data-git-ignored='true'].is-selected")
  })
})
