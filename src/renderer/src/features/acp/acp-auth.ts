/**
 * 前端 ACP 认证与登出辅助纯函数：统一判断引擎是否需要登录、是否支持协议级登出、
 * 筛选推荐认证方式并本地化常见认证方式的简体中文标题与说明。
 * 运行在 renderer；无副作用，供插件设置页、空态工作区、输入区告警与会话消息卡片复用。
 */
import {
  canAutoInstallAcpProfile,
  isAcpAuthErrorMessage,
  type AcpAuthMethod,
  type AcpEngineProfile,
  type AcpProbeResult,
} from './acp-types.ts'

interface LocalizedAuthMethodCopy {
  readonly label: string
  readonly description: string
}

const AUTH_METHOD_COPY = new Map<string, LocalizedAuthMethodCopy>([
  [
    'oauth-personal',
    {
      label: 'Google 账号登录',
      description: '使用个人或 Google Workspace 账号在浏览器完成授权',
    },
  ],
  [
    'oauth-business',
    {
      label: 'Gemini Enterprise 登录',
      description: '使用企业版 Gemini Enterprise 账号完成授权',
    },
  ],
  [
    'gemini-api-key',
    {
      label: 'Gemini API Key',
      description: '使用当前环境中的 Gemini Developer API 密钥认证',
    },
  ],
  [
    'agent-platform',
    {
      label: 'Vertex / Agent Platform',
      description: '使用 Google Cloud Application Default Credentials 认证',
    },
  ],
  [
    'terminal-login',
    {
      label: '终端授权码登录',
      description: '在终端交互完成 Google 授权（适用于 SSH 或无浏览器环境）',
    },
  ],
])

/** 将外部 ACP 引擎声明的认证方式映射为简体中文展示标题与副标题。 */
export function localizeAcpAuthMethod(method: AcpAuthMethod): {
  readonly label: string
  readonly description: string | null
} {
  const known = AUTH_METHOD_COPY.get(method.id)
  if (known) return known
  const suffix = method.type === 'terminal' ? '（终端）' : ''
  return {
    label: `${method.name}${suffix}`,
    description: method.description,
  }
}

/** 判断指定引擎的探测结果是否明确处于未登录或登录态过期状态。 */
export function isAcpProbeAuthRequired(probe: AcpProbeResult | undefined): boolean {
  if (!probe || probe.available) return false
  if (probe.authRequired === true) return true
  return typeof probe.error === 'string' && isAcpAuthErrorMessage(probe.error)
}

/** 从探测结果中挑选优先用于一键登录的默认认证方式（Antigravity 优先 `oauth-personal`）。 */
export function pickPrimaryAcpAuthMethod(
  profile: Pick<AcpEngineProfile, 'builtin'> | undefined,
  probe: Pick<AcpProbeResult, 'authMethods'> | undefined,
): AcpAuthMethod | null {
  const methods = probe?.authMethods ?? []
  if (methods.length === 0) return null
  if (profile?.builtin === 'antigravity') {
    const personal = methods.find(item => item.id === 'oauth-personal')
    if (personal) return personal
  }
  const direct = methods.find(item => item.type !== 'terminal')
  return direct ?? methods[0] ?? null
}

/** 判断在当前探测状态下是否应展示协议级「登录」按钮。 */
export function canAcpProfileLogin(
  profile: Pick<AcpEngineProfile, 'builtin' | 'command' | 'disabled'> | undefined,
  probe: AcpProbeResult | undefined,
): boolean {
  if (!profile || profile.disabled) return false
  if (canAutoInstallAcpProfile(profile, probe)) return false
  if (!isAcpProbeAuthRequired(probe)) return false
  if (profile.builtin === 'antigravity') return true
  return (probe?.authMethods.length ?? 0) > 0
}

/** 判断已就绪的引擎是否支持通过标准 ACP 协议退出登录或切换账号。 */
export function canAcpProfileLogout(probe: AcpProbeResult | undefined): boolean {
  return probe?.available === true && probe.supportsLogout === true
}
