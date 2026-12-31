/**
 * `@mydsh/browser-automation` 包主入口：扩展 Cordis 上下文中的主进程自动化桥接服务类型，
 * 并统一导出浏览器访问策略、交互权限协商、多模态截图输出与 12 个工具注册插件。
 * 运行在后台 Runtime，不直接持有浏览器窗口或 CDP 底层句柄。
 */
import '@deepseek-ai/cordis'
import '@mydsh/connection-access'

/** 后台 Runtime 经受控桥向 Electron 主进程发起自动化调用的服务接口。 */
export interface MydshAutomationSystemService {
  call<T = unknown>(
    method: string,
    payload?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    mydshAutomationSystem: MydshAutomationSystemService
  }
}

export * from './policy.ts'
export * from './permission-negotiation.ts'
export * from './screenshot-output.ts'
export { apply, inject } from './tools.ts'
