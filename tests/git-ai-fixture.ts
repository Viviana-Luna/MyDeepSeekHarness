/**
 * Git AI 单元测试公共适配器（运行在 Vitest Node 进程）：
 * 提供面向临时 Git 仓库的轻量命令执行器与只读辅助函数；
 * 仅作用于用例自行创建的临时目录，不接管生产受管子进程树生命周期。
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { GitAiRunner } from '../src/runtime/workspace/git-ai-process.ts'

const GIT_TEST_MAX_BUFFER = 8 * 1024 * 1024

/**
 * 面向单元测试的 Git 命令执行器，关闭可选索引锁并开启字面路径匹配。
 * @throws 当子进程启动失败或退出码不在 `command.accepted` 允许列表中时抛出 stderr 错误。
 */
export const runGitAiTest: GitAiRunner = command =>
  new Promise((resolve, reject) => {
    const child = execFile('git', ['--literal-pathspecs', ...command.args], {
      cwd: command.cwd,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', ...command.env },
      signal: command.signal,
      maxBuffer: GIT_TEST_MAX_BUFFER,
    })
    const stdoutChunks: string[] = []
    const stderrChunks: string[] = []

    child.stdout?.on('data', chunk => {
      stdoutChunks.push(String(chunk))
    })
    child.stderr?.on('data', chunk => {
      stderrChunks.push(String(chunk))
    })
    child.once('error', reject)
    child.once('close', exitCode => {
      const acceptedCodes = command.accepted ?? [0]
      if (acceptedCodes.includes(exitCode ?? -1)) {
        resolve(stdoutChunks.join(''))
        return
      }
      reject(new Error(stderrChunks.join('')))
    })

    child.stdin?.end(command.input)
  })

/**
 * 以 Promise 形式执行 Git 命令，供测试读取仓库状态与提交结果。
 */
export const execGitTest = promisify(execFile)
