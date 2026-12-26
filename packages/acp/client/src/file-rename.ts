/**
 * `@mydsh/acp` 内部 Windows 原子替换重试工具：运行在后台 Runtime，不持有持久句柄或定时资源。
 * 因 `@mydsh/acp` 是独立构建的工作区包（`rootDir: src`），无法跨包引用 `src/runtime/filesystem`，
 * 按代码规范在包内保留与 `file-operations.ts` 同语义的副本。
 */
/* oxlint-disable no-await-in-loop -- 每次重试必须等待前一次替换失败，不得并发覆盖文件。 */
import { rename } from 'node:fs/promises'

const WINDOWS_TRANSIENT_RENAME_CODES = new Set(['EACCES', 'EBUSY', 'EPERM'])
const MAX_RETRIES = 8

/** 异步原子替换的可注入选项。 */
export interface AcpRenameWithRetryOptions {
  readonly platform?: NodeJS.Platform | undefined
  readonly rename?: typeof rename | undefined
  readonly wait?: ((ms: number) => Promise<void>) | undefined
}

/**
 * 异步执行原子重命名；Windows 下遇到杀毒扫描或索引器引发的瞬态占用错误时做有界指数退避重试。
 * 非瞬态错误与非 Windows 平台立即抛出；全程保留原临时文件与原目标文件。
 * @throws 达到重试上限、遇到非瞬态错误或在非 Windows 平台失败时抛出原始异常。
 */
export async function renameWithRetry(
  source: string,
  destination: string,
  options: AcpRenameWithRetryOptions = {},
): Promise<void> {
  const move = options.rename ?? rename
  const wait = options.wait ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
  const platform = options.platform ?? process.platform
  for (let attempt = 0; ; attempt += 1) {
    try {
      await move(source, destination)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code ?? ''
      if (
        platform !== 'win32' ||
        attempt >= MAX_RETRIES ||
        !WINDOWS_TRANSIENT_RENAME_CODES.has(code)
      ) {
        throw error
      }
    }
    // 重试保留同一个临时文件，不能通过删除原目标绕过占用或权限错误。
    await wait(Math.min(20 * 2 ** attempt, 200))
  }
}
