/**
 * MyDSH 后台插件运行时 SDK：运行在后台 Runtime 进程，直接转发宿主核心持有的
 * Cordis、Schemastery、工具注册与 Typert Remote 实现，不创建第二份框架实例。
 * 本模块无自有状态或外部句柄。
 */
export { Context, Service } from '@deepseek-ai/cordis'
export { default as schema } from '@deepseek-ai/schemastery'
export { defineTool, validateArgs } from '@deepseek-ai/dsh-tools'
export {
  Remote,
  RemoteError,
  RemoteScope,
  TypertRemoteService,
  bindTypertRemote,
} from '@deepseek-ai/dsh-typert-protocol'

/** 当前后台插件宿主契约的主版本号。 */
export const MYDSH_API_VERSION = 1

/**
 * 恒等包装标准 Cordis 插件对象以辅助 TypeScript 类型推断；
 * 实际装载、依赖注入与停用清理完全由原生 Cordis 生命周期管理。
 * @template T
 * @param {T} plugin 插件定义对象或函数。
 * @returns {T} 原样返回的插件定义。
 */
export function definePlugin(plugin) {
  return plugin
}
