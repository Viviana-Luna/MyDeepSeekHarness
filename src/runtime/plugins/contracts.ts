/**
 * MyDSH 扩展管理器与转换器的共享契约及标识校验规则。
 * 运行在主进程边界校验与后台 Runtime 插件服务两侧，仅包含类型、常量与纯校验函数，不持有外部资源。
 */

import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { MydshPluginInfo } from '../../shared/plugins.ts'

export type { MydshPluginInfo, MydshPluginManifest } from '../../shared/plugins.ts'

/** 初始化 MyDSH 插件管理与源码转换服务所需的宿主目录、工具链与回调配置。 */
export interface MydshPluginServicesConfig {
  home: string
  nodeExecutable: string
  toolchainDirectory: string
  /** 转换子进程归属 Runtime 的统一子进程监督器，退出时随运行时一并回收。 */
  subprocess?: Pick<SubprocessRuntime, 'spawn'>
  /** 宿主报告运行中任务或未保存编辑占用原因；插件管理器不自行猜测界面业务状态。 */
  isBusy?: (id: string) => string | undefined | Promise<string | undefined>
  onChange?: () => void
  builtin?: Array<Omit<MydshPluginInfo, 'running'> & { running?: boolean }>
}

/** 插件源码转换支持的来源描述：本地目录、无凭据 HTTPS Git 仓库或精确版本 npm 包。 */
export type ConversionSource =
  | { kind: 'local'; path: string }
  | { kind: 'git'; url: string; ref: string }
  | { kind: 'npm'; name: string; version: string }

/** 持久化在 `~/.mydsh/conversions/<id>/task.json` 中的单个转换任务状态记录。 */
export interface ConversionRecord {
  id: string
  source: ConversionSource
  revision: string
  directory: string
  status: 'prepared' | 'validating' | 'validated' | 'failed' | 'installed'
  createdAt: string
  error?: string
  artifact?: string
  digest?: string
}

/** 插件标识允许的字符规则：仅小写字母、数字、点、下划线和连字符，且以字母或数字开头。 */
export const MYDSH_PLUGIN_ID = /^[a-z0-9][a-z0-9._-]*$/

/** 插件版本允许的明确三段 SemVer 规则（支持可选预发布后缀）。 */
export const MYDSH_PLUGIN_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

const MAX_PLUGIN_ID_LENGTH = 120

/**
 * 校验插件标识格式并拒绝用户扩展占用核心保留前缀 `mydsh.*`。
 * 校验依赖声明中的核心插件引用时可传入 `allowCoreReference = true`。
 * @throws 标识超长、包含非法字符或非法使用 `mydsh.*` 前缀时抛出中文错误。
 */
export function requirePluginId(value: string, allowCoreReference = false): string {
  if (!MYDSH_PLUGIN_ID.test(value) || value.length > MAX_PLUGIN_ID_LENGTH) {
    throw new Error('插件标识只能包含小写字母、数字、点、下划线和连字符。')
  }
  if (!allowCoreReference && value.startsWith('mydsh.')) {
    throw new Error('mydsh.* 是核心插件的保留标识，用户扩展不能使用。')
  }
  return value
}
