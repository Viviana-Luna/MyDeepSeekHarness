/**
 * MyDSH 插件管理与源码转换服务的装配入口。
 * 运行在后台 Runtime 进程，对外暴露工厂函数与 Cordis 插件入口；所有子进程与后台扩展 fiber 在 `dispose()` 中统一释放。
 */

import type { Context } from '@deepseek-ai/cordis'
import type { MydshPluginServicesConfig } from './contracts.ts'
import { MydshPluginConverter } from './converter.ts'
import { MydshPluginManager } from './manager.ts'

export * from './contracts.ts'
export { MydshPluginConverter, MydshPluginManager }

/**
 * 创建配对的插件管理器与源码转换器实例，供 Runtime 宿主适配器直接挂载或作为 Cordis 服务装配。
 * 调用方在运行核心停止时须调用返回的 `dispose()` 以先中止在途转换再卸载已激活插件。
 */
export function createMydshPluginServices(ctx: Context, config: MydshPluginServicesConfig) {
  const manager = new MydshPluginManager(ctx, config)
  const converter = new MydshPluginConverter(manager, config)
  return {
    manager,
    converter,
    initialize: () => manager.initialize(),
    dispose: async () => {
      await converter.dispose()
      await manager.dispose()
    },
  }
}

/** Cordis 插件名称常量。 */
export const name = 'mydsh-plugin-services'

/**
 * 作为 Cordis 插件向上下文提供 `mydshPlugins` 与 `mydshConverter` 服务，并在 fiber 释放时自动清理。
 */
export async function apply(ctx: Context, config: MydshPluginServicesConfig): Promise<void> {
  const services = createMydshPluginServices(ctx, config)
  ctx.provide('mydshPlugins', services.manager)
  ctx.provide('mydshConverter', services.converter)
  ctx.effect(() => () => services.dispose())
  await services.initialize()
}
