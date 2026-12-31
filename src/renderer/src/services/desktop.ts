/**
 * Preload 桌面桥访问服务：运行于 renderer，负责校验 `window.dshDesktop` 存在性及最低版本契约。
 * 纯校验与引用获取，不持有任何订阅或系统资源。
 */
import type { DesktopBridge } from '../platform/contracts.ts'

const MINIMUM_DESKTOP_BRIDGE_VERSION = 11
const UNAVAILABLE_MESSAGE = '桌面桥不可用，请从 MyDSH 启动此界面'

/** 当页面缺少受限 preload 桥或其协议版本低于前端最低要求时抛出的错误。 */
export class DesktopBridgeUnavailableError extends Error {
  constructor() {
    super(UNAVAILABLE_MESSAGE)
    this.name = 'DesktopBridgeUnavailableError'
  }
}

/**
 * 校验并返回受信任 preload 注入的版本化桌面桥。
 * 在脱离 Electron 的普通浏览器环境中显式失败，杜绝静默降级到网络旁路。
 * @throws 桌面桥未注入或版本低于最低要求时抛出 {@link DesktopBridgeUnavailableError}。
 */
export function getDesktopBridge(): DesktopBridge {
  const bridge = window.dshDesktop
  if (bridge === undefined || bridge.version < MINIMUM_DESKTOP_BRIDGE_VERSION) {
    throw new DesktopBridgeUnavailableError()
  }
  return bridge
}
