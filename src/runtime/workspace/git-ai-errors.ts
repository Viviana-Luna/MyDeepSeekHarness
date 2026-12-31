/**
 * AI 提交错误分类工具：运行在后台 Runtime 进程，用于隔离可向用户展示的业务提示
 * 与不可信的 Git、文件系统或模型原始异常，不保留原始错误链或敏感正文，不持有外部资源。
 */

/**
 * 可直接展示给桌面用户的 AI 提交业务错误。
 * 仅允许携带 MyDSH 自有中文提示及已验证元数据（如提交哈希或锁路径），不得包装不可信异常链。
 */
export class GitAiError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GitAiError'
  }
}

/**
 * 执行 AI 提交分析流程中的单个受控阶段。
 * 已分类的 `GitAiError` 原样透传；其他未知异常一律收口为阶段固定提示，避免泄露底层细节或掩盖失败阶段。
 */
export async function gitAiAnalysisStep<T>(
  fallbackMessage: string,
  operation: () => T | Promise<T>,
): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (error instanceof GitAiError) throw error
    throw new GitAiError(fallbackMessage)
  }
}
