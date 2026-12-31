/**
 * 内置浏览器控制器单元测试（运行在 Vitest Node 进程）：
 * 通过模拟 Electron WebContentsView 与自定义协议，覆盖 URL 过滤、沙箱隔离、
 * 伪造 IPC 拦截、主窗口销毁容错、本地项目预览越界与跨域阻断以及自动化事件同步。
 * 临时项目目录在 afterEach 中统一删除，控制器通过 finally 释放。
 */
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BROWSER_CHANNELS,
  browserUrl,
  isBrowserDirectOpenPath,
  isBrowserPreviewablePath,
  parsePreviewUrl,
  previewUrlForProjectFile,
} from '../src/shared/browser.ts'

const electronBridge = vi.hoisted(() => ({
  ipcHandler: null as null | ((event: unknown, payload: unknown) => Promise<unknown>),
  protocolHandlers: new Map<string, (request: Request) => Promise<Response>>(),
  unhandleProtocol: vi.fn((scheme: string) => {
    electronBridge.protocolHandlers.delete(scheme)
  }),
  createdViews: [] as Array<{
    preferences: { webPreferences: Record<string, unknown> }
    setBounds: ReturnType<typeof vi.fn>
    setVisible: ReturnType<typeof vi.fn>
    setBorderRadius: ReturnType<typeof vi.fn>
    setBackgroundColor: ReturnType<typeof vi.fn>
    webContents: EventEmitter & {
      currentUrl: string
      isDestroyed: () => boolean
      loadURL: ReturnType<typeof vi.fn>
      close: ReturnType<typeof vi.fn>
      stop: ReturnType<typeof vi.fn>
      reload: ReturnType<typeof vi.fn>
      reloadIgnoringCache: ReturnType<typeof vi.fn>
      getURL: () => string
      getTitle: () => string
      isLoading: () => boolean
      setWindowOpenHandler: ReturnType<typeof vi.fn>
      debugger: {
        attached: boolean
        isAttached: () => boolean
        attach: ReturnType<typeof vi.fn>
        detach: ReturnType<typeof vi.fn>
        sendCommand: ReturnType<typeof vi.fn>
        on: ReturnType<typeof vi.fn>
        removeListener: ReturnType<typeof vi.fn>
      }
      navigationHistory: {
        canGoBack: () => boolean
        canGoForward: () => boolean
        goBack: ReturnType<typeof vi.fn>
        goForward: ReturnType<typeof vi.fn>
      }
    }
  }>,
  openExternal: vi.fn(),
  removeHandler: vi.fn(),
  permissionRequestHandler: null as
    null | ((wc: unknown, perm: string, cb: (ok: boolean) => void) => void),
}))

vi.mock('electron', async () => {
  const { EventEmitter: NodeEventEmitter } = await import('node:events')

  const partitionSession = Object.assign(new NodeEventEmitter(), {
    setPermissionRequestHandler: vi.fn(fn => {
      electronBridge.permissionRequestHandler = fn
    }),
    setPermissionCheckHandler: vi.fn(),
    setDevicePermissionHandler: vi.fn(),
    protocol: {
      handle: vi.fn((scheme: string, handler: (request: Request) => Promise<Response>) => {
        electronBridge.protocolHandlers.set(scheme, handler)
      }),
      unhandle: electronBridge.unhandleProtocol,
    },
  })

  class MockWebContentsView {
    preferences: { webPreferences: Record<string, unknown> }
    setBounds = vi.fn()
    setVisible = vi.fn()
    setBorderRadius = vi.fn()
    setBackgroundColor = vi.fn()
    webContents: (typeof electronBridge.createdViews)[number]['webContents']

    constructor(options: { webPreferences: Record<string, unknown> }) {
      this.preferences = options
      const debuggerStub = {
        attached: false,
        isAttached() {
          return this.attached
        },
        attach: vi.fn(function (this: { attached: boolean }) {
          this.attached = true
        }),
        detach: vi.fn(function (this: { attached: boolean }) {
          this.attached = false
        }),
        sendCommand: vi.fn(async () => ({})),
        on: vi.fn(),
        removeListener: vi.fn(),
      }
      const contents = Object.assign(new NodeEventEmitter(), {
        currentUrl: 'https://example.com/',
        isDestroyed: () => false,
        loadURL: vi.fn(async (url: string) => {
          contents.currentUrl = url
        }),
        close: vi.fn(),
        stop: vi.fn(),
        reload: vi.fn(),
        reloadIgnoringCache: vi.fn(),
        getURL: () => contents.currentUrl,
        getTitle: () => '示例',
        isLoading: () => false,
        setWindowOpenHandler: vi.fn(),
        debugger: debuggerStub,
        navigationHistory: {
          canGoBack: () => true,
          canGoForward: () => false,
          goBack: vi.fn(),
          goForward: vi.fn(),
        },
      })
      this.webContents = contents
      electronBridge.createdViews.push(this)
    }
  }

  return {
    ipcMain: {
      handle: vi.fn((_channel, handler) => {
        electronBridge.ipcHandler = handler
      }),
      removeHandler: electronBridge.removeHandler,
    },
    session: { fromPartition: vi.fn(() => partitionSession) },
    shell: { openExternal: electronBridge.openExternal },
    WebContentsView: MockWebContentsView,
  }
})

import { installBrowserController } from '../src/main/browser/browser-controller.ts'

const temporaryDirs: string[] = []

afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function setupBrowserController(resolveProjectDirectory?: (projectId: unknown) => string) {
  electronBridge.createdViews = []
  electronBridge.protocolHandlers.clear()
  electronBridge.unhandleProtocol.mockClear()
  electronBridge.openExternal.mockClear()
  electronBridge.removeHandler.mockClear()

  const hostWindow = Object.assign(new EventEmitter(), {
    isDestroyed: (): boolean => false,
    getContentSize: () => [1280, 800],
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    webContents: Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      send: vi.fn(),
      getZoomFactor: () => 1,
    }),
  })

  const trustedEvent = {}
  const controller = installBrowserController({
    window: hostWindow as unknown as BrowserWindow,
    assertSender: event => {
      if (event !== trustedEvent) throw new Error('拒绝不受信任的页面')
    },
    ...(resolveProjectDirectory ? { resolveProjectDirectory } : {}),
  })

  const sendIpc = (payload: unknown) =>
    electronBridge.ipcHandler!(trustedEvent as IpcMainInvokeEvent, payload)

  return { hostWindow, controller, sendIpc }
}

function createPreviewWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'mydsh-preview-'))
  temporaryDirs.push(root)
  const projectDir = join(root, 'project')
  const outsideDir = join(root, 'outside')
  const outsideFile = join(root, 'secret.html')
  mkdirSync(join(projectDir, 'pages'), { recursive: true })
  mkdirSync(outsideDir, { recursive: true })
  writeFileSync(join(projectDir, 'pages', 'index.html'), '<h1>本地预览</h1>')
  writeFileSync(join(projectDir, 'pages', 'about.html'), '<h1>关于</h1>')
  writeFileSync(join(projectDir, 'pages', 'style.css'), 'body { color: red; }')
  writeFileSync(outsideFile, '<h1>越界内容</h1>')
  writeFileSync(join(outsideDir, 'secret.html'), '<h1>目录联接越界内容</h1>')

  // Windows 非开发者模式无法创建文件符号链接，通过目录联接同样检验符号链接越界拦截。
  const escapeRelativePath = process.platform === 'win32' ? 'escape-dir/secret.html' : 'escape.html'
  if (process.platform === 'win32') {
    symlinkSync(outsideDir, join(projectDir, 'escape-dir'), 'junction')
  } else {
    symlinkSync(outsideFile, join(projectDir, 'escape.html'))
  }
  return { projectDir, escapeRelativePath }
}

describe('内置浏览器控制器安全隔离与生命周期', () => {
  it('规范化常规与本地地址，并拒绝危险协议与含凭据的 URL', () => {
    expect(browserUrl('example.com')).toBe('https://example.com/')
    expect(browserUrl('localhost:4173/test')).toBe('http://localhost:4173/test')
    const forbiddenUrls = [
      'file:///C:/secret',
      'javascript:alert(1)',
      'data:text/html,hello',
      'mydsh://settings',
      'https://user:password@example.com',
    ]
    for (const candidate of forbiddenUrls) {
      expect(() => browserUrl(candidate)).toThrow()
    }
  })

  it('开启严格沙箱并拒绝桌面权限，隐藏保留网页，关闭与释放时回收所有资源', async () => {
    const { sendIpc, controller, hostWindow } = setupBrowserController()
    try {
      await sendIpc({ action: 'navigate', url: 'https://example.com' })
      const firstView = electronBridge.createdViews[0]!
      expect(firstView.preferences.webPreferences).toMatchObject({
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webviewTag: false,
      })
      expect(firstView.preferences.webPreferences.preload).toBeUndefined()

      const grantCallback = vi.fn()
      electronBridge.permissionRequestHandler!({}, 'camera', grantCallback)
      expect(grantCallback).toHaveBeenCalledWith(false)

      await sendIpc({
        action: 'layout',
        visible: true,
        bounds: { x: 900, y: 80, width: 360, height: 700 },
      })
      expect(firstView.setVisible).toHaveBeenLastCalledWith(true)

      await sendIpc({ action: 'layout', visible: false })
      expect(firstView.webContents.close).not.toHaveBeenCalled()
      expect(firstView.setVisible).toHaveBeenLastCalledWith(false)

      await sendIpc({
        action: 'layout',
        visible: true,
        bounds: { x: 1200, y: 0, width: 800, height: 700 },
      })
      expect(firstView.setVisible).toHaveBeenLastCalledWith(false)

      await sendIpc({ action: 'close' })
      expect(firstView.webContents.close).toHaveBeenCalledOnce()

      await sendIpc({ action: 'navigate', url: 'https://example.com' })
      controller.dispose()
      expect(electronBridge.createdViews[1]!.webContents.close).toHaveBeenCalledOnce()
      expect(hostWindow.contentView.removeChildView).toHaveBeenCalledTimes(2)
      expect(electronBridge.removeHandler).toHaveBeenCalledWith(BROWSER_CHANNELS.request)
      expect(hostWindow.listenerCount('resize')).toBe(0)
    } finally {
      controller.dispose()
    }
  })

  it('拦截不受信任发送方、非法动作、未知字段与危险重定向及弹窗', async () => {
    const { sendIpc, controller } = setupBrowserController()
    try {
      await expect(electronBridge.ipcHandler!({}, { action: 'read' })).rejects.toThrow('不受信任')
      await expect(sendIpc({ action: 'executeJavaScript', code: 'secret' })).rejects.toThrow()
      await expect(sendIpc({ action: 'read', path: 'secret' })).rejects.toThrow('未知字段')
      await expect(
        sendIpc({
          action: 'layout',
          visible: true,
          bounds: { x: Number.NaN, y: 0, width: 1, height: 1 },
        }),
      ).rejects.toThrow('边界无效')

      await sendIpc({ action: 'navigate', url: 'https://example.com' })
      const guestContents = electronBridge.createdViews[0]!.webContents
      const redirectEvent = { url: 'file:///C:/secret', preventDefault: vi.fn() }
      guestContents.emit('will-redirect', redirectEvent)
      expect(redirectEvent.preventDefault).toHaveBeenCalledOnce()

      const openHandler = guestContents.setWindowOpenHandler.mock.calls[0]![0] as (details: {
        url: string
      }) => { action: string }
      expect(openHandler({ url: 'custom://application' })).toEqual({ action: 'deny' })
      expect(electronBridge.openExternal).not.toHaveBeenCalled()
    } finally {
      controller.dispose()
    }
  })

  it('宿主窗口与视图提前销毁后重复 dispose 不抛异常且移除监听器', async () => {
    const { sendIpc, controller, hostWindow } = setupBrowserController()
    await sendIpc({ action: 'navigate', url: 'https://example.com' })

    const hostContents = hostWindow.webContents
    const guestView = electronBridge.createdViews[0]!
    hostWindow.isDestroyed = () => true
    guestView.webContents.isDestroyed = () => true

    Object.defineProperty(hostWindow, 'webContents', {
      get() {
        throw new Error('窗口已销毁')
      },
    })
    Object.defineProperty(guestView, 'webContents', {
      get() {
        throw new Error('视图已销毁')
      },
    })

    expect(() => {
      controller.dispose()
      controller.dispose()
    }).not.toThrow()
    expect(hostContents.listenerCount('render-process-gone')).toBe(0)
    expect(hostContents.listenerCount('did-navigate')).toBe(0)
    expect(electronBridge.removeHandler).toHaveBeenCalledWith(BROWSER_CHANNELS.request)
  })

  it('仅在主文档真正完成导航后才关闭内嵌网页，未完成导航不影响既有页面', async () => {
    const { sendIpc, controller, hostWindow } = setupBrowserController()
    try {
      await sendIpc({ action: 'navigate', url: 'https://example.com' })
      const guestContents = electronBridge.createdViews[0]!.webContents

      hostWindow.webContents.emit(
        'did-start-navigation',
        {},
        'file:///mydsh/startup.html',
        false,
        true,
      )
      expect(guestContents.close).not.toHaveBeenCalled()

      await sendIpc({ action: 'back' })
      expect(guestContents.navigationHistory.goBack).toHaveBeenCalledOnce()

      hostWindow.webContents.emit('did-navigate', {}, 'file:///mydsh/renderer/index.html')
      expect(guestContents.close).toHaveBeenCalledOnce()
    } finally {
      controller.dispose()
    }
    expect(hostWindow.webContents.listenerCount('did-navigate')).toBe(0)
  })

  it('受控预览授权项目内 HTML 与子资源，隔离越界和跨域访问并在销毁时注销协议', async () => {
    const { projectDir, escapeRelativePath } = createPreviewWorkspace()
    const authorizedProject = '0123456789abcdef01234567'
    const foreignProject = 'fedcba9876543210fedcba98'

    expect(isBrowserPreviewablePath('pages/index.html')).toBe(true)
    expect(isBrowserPreviewablePath('docs/manual.pdf')).toBe(true)
    expect(isBrowserDirectOpenPath('docs/manual.pdf')).toBe(true)
    expect(isBrowserDirectOpenPath('pages/index.html')).toBe(false)
    for (const nonPreviewable of [
      'docs/constitution.md',
      'notes.txt',
      'package.json',
      'diagram.svg',
      'photo.png',
      'secret.env',
    ]) {
      expect(isBrowserPreviewablePath(nonPreviewable)).toBe(false)
    }
    expect(
      parsePreviewUrl(previewUrlForProjectFile(authorizedProject, 'pages/index.html')),
    ).toEqual({
      projectAccessId: authorizedProject,
      relativePath: 'pages/index.html',
    })

    const { controller, sendIpc } = setupBrowserController(projectId => {
      if (projectId === authorizedProject) return projectDir
      throw new Error('项目未授权')
    })

    try {
      await expect(
        sendIpc({
          action: 'openFile',
          tabId: 'tab-preview',
          projectId: authorizedProject,
          relativePath: '../secret.html',
        }),
      ).rejects.toThrow('越界')
      await expect(
        sendIpc({
          action: 'openFile',
          tabId: 'tab-preview',
          projectId: authorizedProject,
          relativePath: escapeRelativePath,
        }),
      ).rejects.toThrow('越出项目目录边界')
      await expect(
        sendIpc({
          action: 'openFile',
          tabId: 'tab-preview',
          projectId: authorizedProject,
          relativePath: 'secret.env',
        }),
      ).rejects.toThrow('暂不支持在内置浏览器中打开')
      await expect(
        sendIpc({
          action: 'openFile',
          tabId: 'tab-preview',
          projectId: foreignProject,
          relativePath: 'pages/index.html',
        }),
      ).rejects.toThrow('未授权')

      const opened = (await sendIpc({
        action: 'openFile',
        tabId: 'tab-preview',
        projectId: authorizedProject,
        relativePath: 'pages/index.html',
      })) as { url: string; previewPath: string }
      expect(opened.url).toBe(`mydsh-preview://${authorizedProject}/pages/index.html`)
      expect(opened.previewPath).toBe('pages/index.html')

      const previewHandler = electronBridge.protocolHandlers.get('mydsh-preview')!
      expect(previewHandler).toBeDefined()

      const htmlResp = await previewHandler(
        new Request(`mydsh-preview://${authorizedProject}/pages/index.html`),
      )
      expect(htmlResp.status).toBe(200)
      expect(htmlResp.headers.get('content-type')).toBe('text/html; charset=utf-8')
      expect(htmlResp.headers.get('cache-control')).toBe('no-store')
      expect(await htmlResp.text()).toContain('本地预览')

      const cssResp = await previewHandler(
        new Request(`mydsh-preview://${authorizedProject}/pages/style.css`, {
          headers: {
            origin: `mydsh-preview://${authorizedProject}`,
            referer: `mydsh-preview://${authorizedProject}/pages/index.html`,
          },
        }),
      )
      expect(cssResp.status).toBe(200)
      expect(cssResp.headers.get('content-type')).toBe('text/css; charset=utf-8')

      const crossSiteResp = await previewHandler(
        new Request(`mydsh-preview://${authorizedProject}/pages/index.html`, {
          headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
        }),
      )
      expect(crossSiteResp.status).toBe(403)

      const foreignRefererResp = await previewHandler(
        new Request(`mydsh-preview://${authorizedProject}/pages/index.html`, {
          headers: { referer: 'https://evil.example/' },
        }),
      )
      expect(foreignRefererResp.status).toBe(403)

      const foreignProjectResp = await previewHandler(
        new Request(`mydsh-preview://${foreignProject}/pages/index.html`),
      )
      expect(foreignProjectResp.status).toBe(403)

      const previewView = electronBridge.createdViews[0]!
      const allowedNav = {
        url: `mydsh-preview://${authorizedProject}/pages/about.html`,
        preventDefault: vi.fn(),
      }
      previewView.webContents.emit('will-navigate', allowedNav)
      expect(allowedNav.preventDefault).not.toHaveBeenCalled()

      const blockedNav = {
        url: `mydsh-preview://${foreignProject}/pages/index.html`,
        preventDefault: vi.fn(),
      }
      previewView.webContents.emit('will-navigate', blockedNav)
      expect(blockedNav.preventDefault).toHaveBeenCalledOnce()

      await sendIpc({ action: 'reload', tabId: 'tab-preview' })
      expect(previewView.webContents.reloadIgnoringCache).toHaveBeenCalledOnce()

      await sendIpc({ action: 'external', tabId: 'tab-preview' })
      expect(electronBridge.openExternal).toHaveBeenCalledWith(
        expect.stringContaining('/pages/index.html'),
      )

      await sendIpc({ action: 'close', tabId: 'tab-preview' })
      const revokedResp = await previewHandler(
        new Request(`mydsh-preview://${authorizedProject}/pages/index.html`),
      )
      expect(revokedResp.status).toBe(403)
    } finally {
      controller.dispose()
    }
    expect(electronBridge.unhandleProtocol).toHaveBeenCalledWith('mydsh-preview')
  })

  it('自动化操作附带会话标记，可见布局撤销设备度量覆盖，关闭后清空活动标签', async () => {
    const { controller, sendIpc, hostWindow } = setupBrowserController()
    try {
      await sendIpc({ action: 'read', tabId: 'user-tab-1' })
      await sendIpc({
        action: 'layout',
        tabId: 'user-tab-1',
        visible: true,
        bounds: { x: 20, y: 80, width: 600, height: 680 },
      })
      expect(controller.getActiveTabId()).toBe('user-tab-1')

      await controller.navigateTab(
        'user-tab-1',
        'https://example.com/',
        undefined,
        'session-work-1',
      )
      expect(hostWindow.webContents.send).toHaveBeenCalledWith(
        BROWSER_CHANNELS.changed,
        expect.objectContaining({
          tabId: 'user-tab-1',
          url: 'https://example.com/',
          automated: true,
          automatedSessionId: 'session-work-1',
        }),
      )

      controller.revealTab('user-tab-1', 'acp-bridge:acp-work-1')
      expect(hostWindow.webContents.send).toHaveBeenCalledWith(
        BROWSER_CHANNELS.changed,
        expect.objectContaining({
          tabId: 'user-tab-1',
          automated: true,
          automatedSessionId: 'acp-bridge:acp-work-1',
        }),
      )

      const guest = electronBridge.createdViews[0]!.webContents
      guest.debugger.attached = true
      await sendIpc({
        action: 'layout',
        tabId: 'user-tab-1',
        visible: true,
        bounds: { x: 400, y: 80, width: 580, height: 680 },
      })
      expect(guest.debugger.sendCommand).toHaveBeenCalledWith(
        'Emulation.clearDeviceMetricsOverride',
      )

      controller.tabAction('user-tab-1', 'close')
      expect(hostWindow.webContents.send).toHaveBeenCalledWith(
        BROWSER_CHANNELS.changed,
        expect.objectContaining({ tabId: 'user-tab-1', closed: true }),
      )
      expect(controller.getActiveTabId()).toBeNull()
    } finally {
      controller.dispose()
    }
  })
})
