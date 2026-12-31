/**
 * 项目服务与工作区测试夹具模块（运行在 Vitest Node 进程）：
 * 提供临时工作目录分配与异步重试清理、隔离 Git 命令执行、仓库初始化及项目注册辅助；
 * 每个测试文件应创建独立 `TempDirectoryPool` 并在 `afterEach` 中调用 `cleanupAll()`。
 */
import { execFile } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  ProjectAccessRegistry,
  type DesktopProject,
} from '../../src/runtime/workspace/project-service.ts'

const execFileAsync = promisify(execFile)

/**
 * 隔离临时目录管理器，统一登记并在用例结束后异步重试清理，适配 Windows 句柄延迟释放。
 */
export class TempDirectoryPool {
  private readonly createdRoots: string[] = []

  create(label: string): string {
    const dir = mkdtempSync(join(tmpdir(), `mydsh-${label}-`))
    this.createdRoots.push(dir)
    return dir
  }

  async cleanupAll(): Promise<void> {
    await Promise.all(
      this.createdRoots.splice(0).map(root =>
        // 异步 rm 在重试间隙让出事件循环，确保 Windows 下 FSWatcher 与子进程句柄及时释放。
        rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }),
      ),
    )
  }
}

/**
 * 在指定目录以固定 C 语言环境且关闭可选锁的方式执行 Git 命令并返回标准输出。
 */
export async function runProjectGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' },
  })
  return stdout
}

/**
 * 在目标目录初始化 main 分支并写入测试作者信息，供 Git 项目服务测试复用。
 */
export async function initTestGitRepo(cwd: string): Promise<void> {
  await runProjectGit(cwd, ['init', '--initial-branch=main'])
  await runProjectGit(cwd, ['config', 'user.name', '测试用户'])
  await runProjectGit(cwd, ['config', 'user.email', 'test@example.invalid'])
}

/**
 * 通过单条会话记录将指定目录登记到 `ProjectAccessRegistry` 并返回项目描述。
 * @throws 当目录未被成功登记时抛出错误。
 */
export async function registerSingleProject(
  registry: ProjectAccessRegistry,
  cwd: string,
): Promise<DesktopProject> {
  const projects = await registry.replaceFromSessionList({
    items: [{ sessionId: '测试会话', cwd, updatedAt: 100 }],
  })
  const project = projects[0]
  if (project === undefined) {
    throw new Error('测试项目未能成功登记')
  }
  return project
}
