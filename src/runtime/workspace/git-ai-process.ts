/**
 * AI 提交 Git 子进程适配器：运行在后台 Runtime 进程，基于受管子进程服务执行只读或隔离 Git 命令。
 * 负责剥离外部 `GIT_*` 环境覆盖、限制输出缓冲并在取消或超时后等待整棵子进程树退出，
 * 避免索引锁或临时目录被仍在执行的 hook 持有；stderr 仅排空不保留正文以防泄露敏感信息。
 */
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { GIT_AI_COMMAND_TIMEOUT_MS } from '../../shared/git-ai.ts'

const MAX_GIT_STDOUT_BYTES = 8 * 1024 * 1024
const PROCESS_TERMINATION_GRACE_MS = 1_000

/** 后台内部构造的 Git 命令描述；仅允许受信任后台代码创建，renderer 与模型不可传入。 */
export interface GitAiCommand {
  cwd: string
  args: string[]
  input?: string
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  accepted?: number[]
}

/** Git 命令执行器契约；生产环境绑定受管子进程服务，测试可注入隔离实现。 */
export type GitAiRunner = (command: GitAiCommand) => Promise<string>

function buildSanitizedGitEnv(overrides: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {}
  // 清除宿主进程可能继承的 GIT_* 环境变量，避免意外重定向对象库、索引或配置文件。
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('GIT_')) sanitized[key] = undefined
  }
  return {
    ...sanitized,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    ...overrides,
  }
}

function buildCommandSignal(callerSignal: AbortSignal | undefined): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(GIT_AI_COMMAND_TIMEOUT_MS)
  return callerSignal === undefined ? timeoutSignal : AbortSignal.any([callerSignal, timeoutSignal])
}

async function waitForSubprocessShutdown(handle: SubprocessHandle): Promise<void> {
  handle.terminate()
  // 必须等待受管进程树彻底退出，确保 hook 不再访问临时目录或索引锁后再交还控制权。
  await handle.waitForExit()
}

/**
 * 基于受管 `SubprocessRuntime` 创建 AI 提交专用的 Git 命令执行器。
 * 每次调用都会应用命令超时、输出字节上限与确定性清理；返回前保证子进程树已完全退出。
 */
export function createGitAiRunner(service: Pick<SubprocessRuntime, 'spawn'>): GitAiRunner {
  return async command => {
    const signal = buildCommandSignal(command.signal)
    signal.throwIfAborted()

    const executable = process.env.MYDSH_GIT_EXECUTABLE ?? 'git'
    const handle = service.spawn({
      argv: [executable, '--literal-pathspecs', ...command.args],
      cwd: command.cwd,
      env: buildSanitizedGitEnv(command.env),
      signal,
      graceMs: PROCESS_TERMINATION_GRACE_MS,
      stdio: {
        stdin: command.input === undefined ? 'ignore' : { data: command.input },
        stdout: { maxBytes: MAX_GIT_STDOUT_BYTES },
        // Git hook 与签名工具可能向 stderr 输出凭据或私有环境信息，因此直接丢弃不留存。
        stderr: { maxBytes: 0 },
      },
    })

    try {
      const outcome = await handle.done
      signal.throwIfAborted()
      const collected = handle.collected.stdout?.readFrom(0)
      if (collected?.lossy) throw new Error('Git 输出超过安全读取上限')

      const acceptedCodes = command.accepted ?? [0]
      const exitCode = outcome.exitCode ?? -1
      if (!acceptedCodes.includes(exitCode)) {
        throw new Error(`Git 操作失败（退出码 ${String(outcome.exitCode)}）`)
      }
      return collected?.text ?? ''
    } finally {
      await waitForSubprocessShutdown(handle)
    }
  }
}
