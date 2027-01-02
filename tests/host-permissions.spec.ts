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
const LOCAL_RENDERER_URL = new URL('file:///E:/Projects/MyDeepSeekHarness/lib/renderer/index.html')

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

  it('对本地 file:// 受信任渲染页仅精确放行本页剪贴板写权限并拒绝其他本地文件与不透明源', () => {
    const harness = createSessionHarness()
    let currentPageUrl = LOCAL_RENDERER_URL.href
    const trustedContents = createWebContentsStub(() => currentPageUrl)
    const untrustedContents = createWebContentsStub(() => LOCAL_RENDERER_URL.href)

    const dispose = installHostPermissionHandlers(
      harness.session,
      trustedContents,
      LOCAL_RENDERER_URL,
    )

    // 1. 完整 file:// 页面地址与 Chromium 在 checkHandler 中仅回传 file:// 源标记时均放行。
    expect(
      harness.getCheckHandler()?.(trustedContents, 'clipboard-sanitized-write', 'file://', {
        isMainFrame: true,
        requestingUrl: LOCAL_RENDERER_URL.href,
      }),
    ).toBe(true)
    expect(
      harness.getCheckHandler()?.(trustedContents, 'clipboard-sanitized-write', 'file://', {
        isMainFrame: true,
        requestingUrl: '',
      }),
    ).toBe(true)

    const allowCallback = vi.fn()
    harness.getRequestHandler()?.(trustedContents, 'clipboard-sanitized-write', allowCallback, {
      isMainFrame: true,
      requestingUrl: LOCAL_RENDERER_URL.href,
    })
    expect(allowCallback).toHaveBeenCalledWith(true)

    // 2. 其他本地文件（如启动页）、非顶层 frame、其他权限、不可信 WebContents 或外部/不透明源一律拒绝。
    expect(
      harness.getCheckHandler()?.(trustedContents, 'clipboard-sanitized-write', 'file://', {
        isMainFrame: true,
        requestingUrl: 'file:///E:/Projects/MyDeepSeekHarness/lib/startup.html',
      }),
    ).toBe(false)
    expect(
      harness.getCheckHandler()?.(trustedContents, 'clipboard-sanitized-write', 'file://', {
        isMainFrame: false,
        requestingUrl: LOCAL_RENDERER_URL.href,
      }),
    ).toBe(false)
    expect(
      harness.getCheckHandler()?.(trustedContents, 'clipboard-read', 'file://', {
        isMainFrame: true,
        requestingUrl: LOCAL_RENDERER_URL.href,
      }),
    ).toBe(false)
    expect(
      harness.getCheckHandler()?.(untrustedContents, 'clipboard-sanitized-write', 'file://', {
        isMainFrame: true,
        requestingUrl: LOCAL_RENDERER_URL.href,
      }),
    ).toBe(false)

    // 当前页切到 startup.html 或 data: 后，即便 checkHandler 仍给 file:// 也必须拒绝。
    currentPageUrl = 'file:///E:/Projects/MyDeepSeekHarness/lib/startup.html'
    expect(
      harness.getCheckHandler()?.(trustedContents, 'clipboard-sanitized-write', 'file://', {
        isMainFrame: true,
        requestingUrl: 'file://',
      }),
    ).toBe(false)
    currentPageUrl = 'data:text/html,<h1>untrusted</h1>'
    expect(
      isAllowedHostPermission(
        {
          permission: 'clipboard-sanitized-write',
          requestingUrl: 'data:text/html,<h1>untrusted</h1>',
          currentPageUrl,
          isMainFrame: true,
          trustedWebContents: true,
        },
        new URL('data:text/html,<h1>untrusted</h1>'),
      ),
    ).toBe(false)

    dispose()
  })
})
