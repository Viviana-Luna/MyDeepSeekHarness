/**
 * 离线核心交付清单与启动准备进度契约。
 *
 * 供主进程核心准备器、构建打包脚本与启动页状态通道共享，保持平台与框架无关。
 * 本模块仅定义数据结构，不持有运行时资源。
 */

/** 随应用打包的单个物理文件校验元数据。 */
export interface RuntimeBundleFile {
  sha256: string
  size: number
  /** 原生可执行文件与脚本需要保留执行权限，其余文件按普通只读权限处理。 */
  executable?: boolean
}

/** 应用内置离线核心清单，描述平台约束、归档入口、数据格式门禁与文件摘要表。 */
export interface RuntimeBundleManifest {
  schemaVersion: 1
  /** 历史清单允许缺省；现行构建产物必须与当前操作系统平台及 CPU 架构一致。 */
  platform?: string
  arch?: string
  version: string
  apiVersion: 1
  /** 只读归档文件名（如 `'runtime.asar'`）；缺省时兼容未归档的 `payload/` 目录测试夹具。 */
  archive?: string
  entry: string
  dataSchemaVersion: number
  files: Record<string, RuntimeBundleFile>
}

/** 核心准备阶段面向启动页展示的安全进度描述，不包含任何本机敏感路径。 */
export interface RuntimeInstallProgress {
  phase: 'checking' | 'installing' | 'verifying' | 'ready'
  completed: number
  total: number
  message: string
}
