/**
 * MyDSH 后台插件 SDK 类型声明：汇集受支持的宿主 Cordis 服务类型增补与工具/Remote 公开契约，
 * 供后台插件编译检查与 Typert 契约生成使用。
 */
import type { Context, Plugin } from '@deepseek-ai/cordis'
import '@deepseek-ai/dsh-agent'
import '@deepseek-ai/dsh-api-workspace-controller'
import '@deepseek-ai/dsh-api-workspace-files'
import '@deepseek-ai/dsh-session'
import '@deepseek-ai/dsh-settings'
import '@deepseek-ai/dsh-system-prompt'

export { Context, Service } from '@deepseek-ai/cordis'
export { default as schema } from '@deepseek-ai/schemastery'
export { defineTool, validateArgs } from '@deepseek-ai/dsh-tools'
export type {
  ParameterSchemaSpec,
  ToolDefinition,
  ToolRunContext,
  ValueSchemaSpec,
} from '@deepseek-ai/dsh-tools'
export {
  Remote,
  RemoteError,
  RemoteScope,
  TypertRemoteService,
  bindTypertRemote,
} from '@deepseek-ai/dsh-typert-protocol'
export type {
  InvocationDescriptor,
  TypertClientRemote,
  TypertCodec,
} from '@deepseek-ai/dsh-typert-protocol'

/** 当前后台插件宿主契约的主版本号。 */
export declare const MYDSH_API_VERSION: 1

/** 后台插件接收的基础配置；`home` 由宿主固定覆盖为该插件专属数据目录。 */
export interface MydshPluginConfig {
  home: string
}

/** 保持原生 Cordis 插件类型推断的辅助声明；副作用与资源释放仍通过 Context 生命周期登记。 */
export declare function definePlugin<T extends Plugin>(plugin: T): T

/** `mydsh.plugin.json` 扩展清单的公开结构定义。 */
export interface MydshPluginManifest {
  id: string
  name: string
  version: string
  apiVersion: 1
  backend?: string
  frontend?: string
  styles?: string[]
  dependencies?: Record<string, string>
  /** 传入 `apply(ctx, config)` 的初始配置；`home` 字段始终由宿主接管覆盖。 */
  config?: Record<string, unknown>
  capabilities?: string[]
}

/** 后台插件可访问的 Cordis 上下文类型，具体服务成员由已装配核心声明合并补充。 */
export type MydshPluginContext = Context
