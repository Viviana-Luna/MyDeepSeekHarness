/**
 * Host 页面权限白名单单元测试（运行在 Vitest Node 进程）：
 * 校验 `isAllowedHostPermission` 与 `installHostPermissionHandlers` 对顶层受信任页面的剪贴板写权限判定与清理；
 * 仅构造 Electron `Session` 与 `WebContents` 内存桩，无外部副作用。
 */
import type { Session, WebContents } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import {
  installHostPermissionHandlers,
  isAllowedHostPermission,
} from '../src/main/security/host-permissions.ts'

const HOST_ORIGIN_URL = new URL('http://127.0.0.1:3080/')

type PermissionCheckHandler = Exclude<Parameters<Session['setPermissionCheckHandler']>[0], null>
type PermissionRequestHandler = Exclude<Parameters<Session['setPermissionRequestHandler']>[0], null>

function createSessionHarness() {
  let checkHandler: PermissionCheckHandler | undefined
  let requestHandler: PermissionRequestHandler | undefined

  const setPermissionCheckHandler = vi.fn((handler: PermissionCheckHandler | null) => {
    checkHandler = handler ?? undefined
  })
  const setPermissionRequestHandler = vi.fn((handler: PermissionRequestHandler | null) => {
    requestHandler = handler ?? undefined
  })

  return {
    session: { setPermissionCheckHandler, setPermissionRequestHandler } as unknown as Session,
    setPermissionCheckHandler,
    setPermissionRequestHandler,
    getCheckHandler: () => checkHandler,
    getRequestHandler: () => requestHandler,
  }
}

function createWebContentsStub(readUrl: () => string): WebContents {
  return {
    getURL: readUrl,
    isDestroyed: () => false,
  } as unknown as WebContents
}

describe('Host 页面权限控制', () => {
  it('仅放行受信任顶层同源页面的纯文本剪贴板写入并拦截其他权限或异常来源', () => {
    const validRequest = {
      permission: 'clipboard-sanitized-write',
      requestingUrl: 'http://127.0.0.1:3080/session/example',
      currentPageUrl: 'http://127.0.0.1:3080/',
      isMainFrame: true,
      trustedWebContents: true,
    }

    expect(isAllowedHostPermission(validRequest, HOST_ORIGIN_URL)).toBe(true)

    const deniedMutations = [
      { permission: 'clipboard-read' },
      { permission: 'media' },
      { isMainFrame: false },
      { trustedWebContents: false },
      { requestingUrl: 'http://127.0.0.1:3081/' },
      { currentPageUrl: 'data:text/html,正在恢复' },
      { requestingUrl: undefined },
    ]

    for (const override of deniedMutations) {
      expect(isAllowedHostPermission({ ...validRequest, ...override }, HOST_ORIGIN_URL)).toBe(false)
    }
  })

  it('权限检查与权限申请共享白名单判定，且在释放时清空两个处理器', () => {
    const harness = createSessionHarness()
    let currentPageUrl = HOST_ORIGIN_URL.href
    const trustedContents = createWebContentsStub(() => currentPageUrl)
    const untrustedContents = createWebContentsStub(() => HOST_ORIGIN_URL.href)
    const details = { isMainFrame: true, requestingUrl: HOST_ORIGIN_URL.href }

    const dispose = installHostPermissionHandlers(harness.session, trustedContents, HOST_ORIGIN_URL)

    expect(
      harness.getCheckHandler()?.(
        trustedContents,
        'clipboard-sanitized-write',
        HOST_ORIGIN_URL.origin,
        details,
      ),
    ).toBe(true)
    expect(
      harness.getCheckHandler()?.(
        untrustedContents,
        'clipboard-sanitized-write',
        HOST_ORIGIN_URL.origin,
        details,
      ),
    ).toBe(false)

    const allowCallback = vi.fn()
    harness.getRequestHandler()?.(
      trustedContents,
      'clipboard-sanitized-write',
      allowCallback,
      details,
    )
    expect(allowCallback).toHaveBeenCalledWith(true)

    currentPageUrl = 'data:text/html,正在恢复'
    const denyCallback = vi.fn()
    harness.getRequestHandler()?.(
      trustedContents,
      'clipboard-sanitized-write',
      denyCallback,
      details,
    )
    expect(denyCallback).toHaveBeenCalledWith(false)

    dispose()
    expect(harness.setPermissionCheckHandler).toHaveBeenLastCalledWith(null)
    expect(harness.setPermissionRequestHandler).toHaveBeenLastCalledWith(null)
  })
})
