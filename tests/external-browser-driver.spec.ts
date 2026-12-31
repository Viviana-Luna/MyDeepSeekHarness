/**
 * 外置浏览器纯 CDP 驱动单元测试（运行在 Vitest Node 进程）：
 * 验证防 SSRF 的 loopback 调试地址校验、DevTools stderr 解析、macOS/Windows 浏览器探测，
 * 以及基于本地模拟 HTTP/WebSocket CDP 服务的附着隔离、受管标签导航与无害断开语义。
 * 所有本地服务、临时配置目录与驱动实例在 afterEach 中按逆序释放。
 */
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocketServer } from 'ws'
import {
  assertLoopbackDebugUrl,
  detectInstalledBrowsers,
  parseDevToolsListeningUrl,
} from '../src/main/automation/external-browser-discovery.ts'
import { createExternalBrowserDriver } from '../src/main/automation/external-browser-driver.ts'
import { createDefaultAutomationSettings } from '../src/shared/automation.ts'

interface CdpMessage {
  id: number
  method: string
  params?: Record<string, unknown>
}

interface TargetPageState {
  id: string
  title: string
  url: string
}

const teardownTasks: Array<() => Promise<void>> = []

afterEach(async () => {
  const pending = teardownTasks.splice(0).toReversed()
  await pending.reduce((chain, task) => chain.then(() => task()), Promise.resolve())
})

function buildExternalSnapshot(url: string) {
  return {
    url,
    title: '外置测试页',
    viewport: { width: 1280, height: 800 },
    scroll: { x: 0, y: 0 },
    headings: ['外置标题'],
    bodySnippet: '外置正文',
    signals: { hasCaptcha: false, hasPasswordInput: false },
    elements: [
      {
        tag: 'button',
        role: 'button',
        name: '执行查询',
        inViewport: true,
        rect: { x: 10, y: 20, width: 100, height: 32 },
        center: { x: 60, y: 36 },
      },
    ],
  }
}

async function startFakeCdpServer() {
  let browserCloseCount = 0
  let targetCounter = 0
  let lastNavigatedUrl = 'about:blank'
  const pages = new Map<string, TargetPageState>([
    ['user-tab-1', { id: 'user-tab-1', title: '用户私有标签页', url: 'https://mail.example.com/' }],
  ])

  const httpServer = createServer((req, res) => {
    const port = (httpServer.address() as { port: number }).port
    if (req.url === '/json/version') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          Browser: 'MockChrome/130.0',
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/root`,
        }),
      )
      return
    }
    if (req.url === '/json/list') {
      res.writeHead(200, { 'content-type': 'application/json' })
      const payload = [...pages.values()].map(page => ({
        id: page.id,
        type: 'page',
        title: page.title,
        url: page.url,
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${page.id}`,
      }))
      res.end(JSON.stringify(payload))
      return
    }
    res.writeHead(404)
    res.end()
  })

  const wsServer = new WebSocketServer({ server: httpServer })
  wsServer.on('connection', (socket, req) => {
    const pagePrefix = '/devtools/page/'
    const pageId = req.url?.startsWith(pagePrefix) ? req.url.slice(pagePrefix.length) : null

    socket.on('message', raw => {
      const msg = JSON.parse(raw.toString()) as CdpMessage
      const reply = (result: Record<string, unknown>) =>
        socket.send(JSON.stringify({ id: msg.id, result }))

      if (msg.method === 'Browser.close') {
        browserCloseCount += 1
        reply({})
        return
      }
      if (msg.method === 'Target.createTarget') {
        targetCounter += 1
        const id = `agent-tab-${targetCounter}`
        const url = typeof msg.params?.url === 'string' ? msg.params.url : 'about:blank'
        pages.set(id, { id, title: '新建页', url })
        reply({ targetId: id })
        return
      }
      if (msg.method === 'Target.closeTarget') {
        if (typeof msg.params?.targetId === 'string') pages.delete(msg.params.targetId)
        reply({ success: true })
        return
      }
      if (msg.method === 'Page.navigate' && pageId) {
        lastNavigatedUrl = String(msg.params?.url ?? '')
        pages.set(pageId, { id: pageId, title: '测试页', url: lastNavigatedUrl })
        reply({ frameId: 'main' })
        socket.send(
          JSON.stringify({ method: 'Page.loadEventFired', params: { timestamp: Date.now() } }),
        )
        return
      }
      if (
        msg.method === 'Runtime.evaluate' &&
        String(msg.params?.expression ?? '').includes('MAX_ITEMS')
      ) {
        reply({ result: { value: buildExternalSnapshot(lastNavigatedUrl) } })
        return
      }
      reply({})
    })
  })

  httpServer.listen(0, '127.0.0.1')
  await once(httpServer, 'listening')
  const port = (httpServer.address() as { port: number }).port

  teardownTasks.push(async () => {
    wsServer.close()
    await new Promise<void>(resolve => httpServer.close(() => resolve()))
  })

  return { port, browserCloseCount: () => browserCloseCount }
}

describe('外置浏览器纯 CDP 驱动与安全边界', () => {
  it('拦截非本机调试地址防止 SSRF，并正确解析 DevTools 输出与双端已安装浏览器', () => {
    expect(assertLoopbackDebugUrl('ws://127.0.0.1:9222/devtools/browser/abc').port).toBe('9222')
    expect(assertLoopbackDebugUrl('http://localhost:9333/json/version').hostname).toBe('localhost')

    expect(() =>
      assertLoopbackDebugUrl('ws://127.0.0.1:9333/devtools/browser/abc', { expectedPort: 9222 }),
    ).toThrow('SECURITY_BLOCK')
    expect(() =>
      assertLoopbackDebugUrl('ws://127.0.0.1:9222/other/path', { requireDevToolsPath: true }),
    ).toThrow('SECURITY_BLOCK')

    const unsafeUrls = [
      'ws://192.168.1.5:9222/devtools/browser/abc',
      'http://10.0.0.1:9222/json/version',
      'ws://0.0.0.0:9222/devtools/browser/abc',
      'wss://127.0.0.1:9222/devtools/browser/abc',
      'http://user:pass@127.0.0.1:9222/json/version',
    ]
    for (const candidate of unsafeUrls) {
      expect(() => assertLoopbackDebugUrl(candidate)).toThrow('SECURITY_BLOCK')
    }

    expect(
      parseDevToolsListeningUrl(
        'DevTools listening on ws://127.0.0.1:54321/devtools/browser/uuid-1\n',
      ),
    ).toBe('ws://127.0.0.1:54321/devtools/browser/uuid-1')

    const macBrowsers = detectInstalledBrowsers({
      platform: 'darwin',
      exists: path => path.includes('Google Chrome.app'),
      home: '/Users/tester',
    })
    expect(macBrowsers).toHaveLength(1)
    expect(macBrowsers[0]?.id).toBe('chrome')

    const windowsBrowsers = detectInstalledBrowsers({
      platform: 'win32',
      exists: path => path.endsWith('msedge.exe'),
      env: { PROGRAMFILES: 'C:\\Program Files' },
    })
    expect(windowsBrowsers).toHaveLength(1)
    expect(windowsBrowsers[0]?.id).toBe('edge')
  })

  it('附着模式隔离用户既有标签、执行黑名单拦截、自动新建受管标签并无害断开连接', async () => {
    const server = await startFakeCdpServer()
    const profileDir = mkdtempSync(join(tmpdir(), 'mydsh-ext-test-'))
    teardownTasks.push(async () => {
      rmSync(profileDir, { recursive: true, force: true })
    })

    const driver = createExternalBrowserDriver({ profileDirectory: profileDir, headless: true })
    teardownTasks.push(() => driver.dispose())

    const settings = createDefaultAutomationSettings()
    settings.externalBrowser.enabled = true
    settings.externalBrowser.mode = 'attached'
    settings.externalBrowser.attachPort = server.port

    const probe = await driver.testConnection(settings)
    expect(probe.ok).toBe(true)
    expect(probe.browser).toBe('MockChrome/130.0')
    expect(driver.status().connected).toBe(true)

    await expect(
      driver.call('snapshot', { tabId: 'user-tab-1' }, AbortSignal.timeout(5000), settings),
    ).rejects.toThrow('PERMISSION_DENIED')
    await expect(
      driver.call(
        'tabs',
        { operation: 'switch', tabId: 'user-tab-1' },
        AbortSignal.timeout(5000),
        settings,
      ),
    ).rejects.toThrow('PERMISSION_DENIED')
    await expect(
      driver.call(
        'tabs',
        { operation: 'close', tabId: 'user-tab-1' },
        AbortSignal.timeout(5000),
        settings,
      ),
    ).rejects.toThrow('PERMISSION_DENIED')

    settings.embeddedBrowser.blockedOrigins = ['https://blocked.example.com']
    await expect(
      driver.call(
        'navigate',
        { mode: 'url', url: 'https://blocked.example.com/secret' },
        AbortSignal.timeout(5000),
        settings,
      ),
    ).rejects.toThrow('SECURITY_BLOCK')

    const navigated = (await driver.call(
      'navigate',
      { mode: 'url', url: 'http://127.0.0.1:4173/ext' },
      AbortSignal.timeout(5000),
      settings,
    )) as { tabId: string; url: string }
    expect(navigated.tabId).toBe('agent-tab-1')
    expect(navigated.url).toBe('http://127.0.0.1:4173/ext')

    const snap = (await driver.call(
      'snapshot',
      { tabId: navigated.tabId },
      AbortSignal.timeout(5000),
      settings,
    )) as { tree: string; elementsCount: number }
    expect(snap.elementsCount).toBe(1)
    expect(snap.tree).toContain('@e1 [button] "执行查询"')

    await driver.stop()
    expect(driver.status().connected).toBe(false)
    expect(server.browserCloseCount()).toBe(0)
  })
})
