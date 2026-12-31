/**
 * `@mydsh/computer-use` 主入口：在 Cordis 上下文中声明主进程自动化服务接口，
 * 并统一导出桌面操控授权策略、确认卡协商、多模态截图输出与 8 个工具注册插件。
 * 运行在后台 Runtime，不直接接触操作系统权限或原生键鼠句柄。
 */
import '@deepseek-ai/cordis'
import '@mydsh/connection-access'

/** 后台 Runtime 通过受控桥访问 Electron 主进程自动化服务的接口定义。 */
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
