/**
 * `@mydsh/llm-chatgpt` 插件入口：注册 ChatGPT 订阅账号服务并转发公开类型与适配器导出。
 * 运行在后台 Runtime 进程；底层资源与适配器生命周期由 `ChatGPTAccount` 托管释放。
 */
import type { Context } from '@deepseek-ai/cordis'
import { ChatGPTAccount } from './account.ts'

export { ChatGPTAccount, ACCOUNT_KEY } from './account.ts'
export { ChatGPTAdapter } from './adapter.ts'
export type { ChatGPTAdapterOptions } from './adapter.ts'
export { PROVIDER } from './protocol.ts'
export type { ChatGPTModel, ChatGPTCredential } from './protocol.ts'
export type { ChatGPTStatus } from '../types.d.ts'

/** Cordis 插件标识名称。 */
export const name = 'llm-chatgpt'

/** 本插件运行所需的宿主服务依赖声明。 */
export const inject = ['llm', 'credentials', 'authorization']

/**
 * 将 `ChatGPTAccount` 服务装配到当前 Cordis 上下文。
 * 插件卸载时自动中止在途请求、取消待处理授权并注销适配器。
 */
export function apply(ctx: Context): void {
  ctx.plugin(ChatGPTAccount)
}
