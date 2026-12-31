/**
 * MyDSH 插件安装清单与运行态信息共享契约。
 *
 * 在后台插件管理器、主进程资源协议校验与 renderer 插件中心间共享，不依赖 Node 或 Electron。
 * 本模块仅包含接口声明，不持有运行时资源。
 */

/** MyDSH 插件安装与加载清单；依赖版本仅支持精确版本或通配符声明。 */
export interface MydshPluginManifest {
  id: string
  name: string
  version: string
  apiVersion: 1
  backend?: string
  frontend?: string
  styles?: string[]
  dependencies?: Record<string, string>
  /** 随该插件版本交付的初始配置；持久化用户设置由插件通过 settings 服务注册。 */
  config?: Record<string, unknown>
  capabilities?: string[]
}

/** 结合持久化安装记录与当前后台运行态投影生成的插件完整信息。 */
export interface MydshPluginInfo extends MydshPluginManifest {
  source: 'builtin' | 'user'
  enabled: boolean
  /** 反映后台存活实例是否仍在提供服务，不受待重启操作影响且不落盘。 */
  running: boolean
  status: 'disabled' | 'active' | 'waiting' | 'pending' | 'error'
  error?: string
  /** 仅针对启用成功版本暴露的资源根目录；主进程对外服务时仍需复核路径边界。 */
  directory: string
  previousVersion?: string
  pending?: { action: 'enable' | 'disable' | 'update' | 'uninstall'; version?: string }
}
