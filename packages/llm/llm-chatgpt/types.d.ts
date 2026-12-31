/**
 * `@mydsh/llm-chatgpt` 面向受信任设置页公开的只读状态契约。
 * 供 renderer 与 Typert 远程客户端类型共享，不持有任何运行时资源。
 */

/**
 * 连接页可展示的 ChatGPT 订阅连接状态快照。
 * 仅包含脱敏后的账号尾缀与模型目录摘要，绝不含访问令牌、刷新令牌或完整账号标识。
 */
export interface ChatGPTStatus {
  connected: boolean
  registered: boolean
  planEnabled: boolean
  connecting: boolean
  needsPlanNotice: boolean
  account: string | null
  authorizationUrl: string | null
  message: string | null
  models: { id: string; name: string; contextWindow: number; reasoningEfforts: string[] }[]
}
