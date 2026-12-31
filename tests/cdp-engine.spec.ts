/**
 * 统一 CDP 页面引擎单元测试（运行在 Vitest Node 进程）：
 * 通过内存桩 CdpTransport 验证视口优先 @eN 快照、快照失效校验、离屏滚动点击、
 * 中文输入、支付/密码/验证码人工接管识别、诊断脱敏与非法键名拒绝。
 * 引擎实例由每个用例在 finally 块中显式 dispose 释放。
 */
import { describe, expect, it } from 'vitest'
import { createCdpPageEngine } from '../src/main/automation/cdp-engine.ts'
import type { CdpTransport } from '../src/main/automation/cdp-transport.ts'

const ONE_PIXEL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

interface MockTransportOptions {
  initialSnapshot?: Record<string, unknown>
  axNodes?: unknown[]
  pointInspection?: Record<string, unknown> | null
  activeIsPassword?: boolean
}

function buildDefaultRawSnapshot(): Record<string, unknown> {
  return {
    url: 'http://127.0.0.1:4173/demo',
    title: '演示表单',
    viewport: { width: 1280, height: 800 },
    scroll: { x: 0, y: 0 },
    headings: ['演示标题'],
    bodySnippet: '欢迎使用演示页面',
    signals: { hasCaptcha: false, hasPasswordInput: false },
    elements: [
      {
        tag: 'input',
        role: 'text',
        name: '用户名',
        value: '',
        inputType: 'text',
        inViewport: true,
        rect: { x: 100, y: 120, width: 200, height: 32 },
        center: { x: 200, y: 136 },
      },
      {
        tag: 'button',
        role: 'button',
        name: '确认支付',
        inViewport: true,
        rect: { x: 100, y: 200, width: 120, height: 36 },
        center: { x: 160, y: 218 },
      },
      {
        tag: 'input',
        role: 'password',
        name: '密码',
        value: '',
        inputType: 'password',
        inViewport: true,
        rect: { x: 100, y: 260, width: 200, height: 32 },
        center: { x: 200, y: 276 },
      },
      {
        tag: 'button',
        role: 'button',
        name: '普通提交',
        inViewport: false,
        rect: { x: 100, y: 1400, width: 120, height: 36 },
        center: { x: 160, y: 1418 },
      },
    ],
  }
}

function resolveRuntimeEvalValue(
  expression: string,
  snapshot: Record<string, unknown>,
  options?: MockTransportOptions,
): unknown {
  if (expression.includes('MAX_ITEMS')) return snapshot
  if (expression.includes('document.activeElement')) return options?.activeIsPassword === true
  if (expression.includes('elementFromPoint') && expression.includes('closest')) {
    return options?.pointInspection ?? null
  }
  if (expression.includes('window.scrollTo')) return { x: 0, y: 1000 }
  if (expression.includes('innerText.includes')) return true
  if (expression.includes('SELECT')) {
    return { ok: true, selectedValue: 'zh', selectedLabel: '简体中文' }
  }
  return { url: snapshot.url, title: snapshot.title, width: 1280, height: 800 }
}

function createFakeCdpTransport(options?: MockTransportOptions) {
  const sentCommands: Array<{ method: string; params?: Record<string, unknown> }> = []
  const subscribers = new Map<string, Set<(params: Record<string, unknown>) => void>>()
  let activeSnapshot = options?.initialSnapshot ?? buildDefaultRawSnapshot()
  let closed = false

  const transport: CdpTransport = {
    async sendCommand<T>(method: string, params?: Record<string, unknown>): Promise<T> {
      sentCommands.push({ method, ...(params ? { params } : {}) })
      if (method === 'Runtime.evaluate') {
        const expression = String(params?.expression ?? '')
        const value = resolveRuntimeEvalValue(expression, activeSnapshot, options)
        return { result: { value } } as T
      }
      if (method === 'Accessibility.getFullAXTree') {
        return {
          nodes: options?.axNodes ?? [
            { role: { value: 'main' }, name: { value: '主区域' } },
            { role: { value: 'navigation' }, name: { value: '顶部导航' } },
          ],
        } as T
      }
      if (method === 'Page.captureScreenshot') {
        return { data: ONE_PIXEL_PNG_BASE64 } as T
      }
      return {} as T
    },
    onEvent(method, listener) {
      const listeners = subscribers.get(method) ?? new Set()
      subscribers.set(method, listeners)
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    async close() {
      closed = true
    },
    isAlive: () => !closed,
  }

  const dispatchEvent = (method: string, params: Record<string, unknown>) => {
    for (const listener of subscribers.get(method) ?? []) {
      listener(params)
    }
  }

  return {
    transport,
    sentCommands,
    dispatchEvent,
    replaceSnapshot(nextSnapshot: Record<string, unknown>) {
      activeSnapshot = nextSnapshot
    },
    isClosed: () => closed,
  }
}

describe('统一 CDP 页面引擎', () => {
  it('生成 @eN 快照、执行中文输入与离屏滚动点击，并在主框架导航后作废旧快照', async () => {
    const fake = createFakeCdpTransport()
    const engine = createCdpPageEngine({ transport: fake.transport })
    try {
      const snap = await engine.snapshot()
      expect(snap.elementsCount).toBe(4)
      expect(snap.tree).toContain('@e1 [text] "用户名"')
      expect(snap.tree).toContain('Accessibility Landmarks:')
      expect(snap.handoff).toBeUndefined()

      const typed = await engine.type({
        ref: '@e1',
        snapshotId: snap.snapshotId,
        text: '测试中文账号',
        clear: true,
        submit: true,
      })
      expect(typed.ok).toBe(true)
      expect(typed.typedLength).toBe(6)
      expect(
        fake.sentCommands.some(
          item => item.method === 'Input.insertText' && item.params?.text === '测试中文账号',
        ),
      ).toBe(true)

      const offscreenClick = await engine.click({ ref: '@e4', snapshotId: snap.snapshotId })
      expect(offscreenClick.ok).toBe(true)
      expect(offscreenClick.y).toBe(418)

      await expect(engine.click({ ref: '@e1', snapshotId: 'snap_expired' })).rejects.toThrow(
        'STALE_SNAPSHOT',
      )

      fake.dispatchEvent('Page.frameNavigated', { frame: { url: 'http://127.0.0.1:4173/next' } })
      await expect(engine.click({ ref: '@e1', snapshotId: snap.snapshotId })).rejects.toThrow(
        'STALE_SNAPSHOT',
      )
    } finally {
      await engine.dispose()
    }
    expect(fake.isClosed()).toBe(true)
  })

  it('识别支付按钮、密码输入框与验证码页并返回对应人工接管类别', async () => {
    const fake = createFakeCdpTransport()
    const engine = createCdpPageEngine({ transport: fake.transport })
    try {
      const snap = await engine.snapshot()

      const paymentClick = await engine.click({ ref: '@e2', snapshotId: snap.snapshotId })
      expect(paymentClick.ok).toBe(false)
      expect(paymentClick.handoff?.required).toBe(true)
      expect(paymentClick.handoff?.category).toBe('payment')

      const passwordType = await engine.type({
        ref: '@e3',
        snapshotId: snap.snapshotId,
        text: 'secret123',
      })
      expect(passwordType.ok).toBe(false)
      expect(passwordType.handoff?.category).toBe('auth')

      fake.replaceSnapshot({
        url: 'https://example.com/verify',
        title: '请完成安全验证',
        viewport: { width: 1280, height: 800 },
        headings: [],
        bodySnippet: 'Verify you are human',
        signals: { hasCaptcha: true, hasPasswordInput: false },
        elements: [],
      })
      const captchaSnap = await engine.snapshot()
      expect(captchaSnap.handoff?.required).toBe(true)
      expect(captchaSnap.handoff?.category).toBe('captcha')
    } finally {
      await engine.dispose()
    }
  })

  it('脱敏收集控制台日志与网络请求诊断，并支持 PNG 截图输出', async () => {
    const fake = createFakeCdpTransport()
    const engine = createCdpPageEngine({ transport: fake.transport })
    try {
      await engine.init()
      fake.dispatchEvent('Runtime.consoleAPICalled', {
        type: 'error',
        args: [{ value: 'Authorization Bearer supersecrettoken12345 failed sk-1234567890abcdef' }],
      })
      fake.dispatchEvent('Network.requestWillBeSent', {
        requestId: 'req-1',
        type: 'Fetch',
        request: {
          method: 'GET',
          url: 'https://api.example.com/v1/items?token=topsecret&page=2',
        },
      })
      fake.dispatchEvent('Network.responseReceived', {
        requestId: 'req-1',
        response: { status: 200 },
      })
      fake.dispatchEvent('Network.loadingFinished', { requestId: 'req-1' })

      const diagnostics = engine.diagnostics({ clear: true })
      expect(diagnostics.console).toHaveLength(1)
      expect(diagnostics.console[0]?.text).not.toContain('supersecrettoken12345')
      expect(diagnostics.console[0]?.text).not.toContain('sk-1234567890abcdef')
      expect(diagnostics.network[0]?.url).toContain('token=%5BREDACTED%5D')
      expect(diagnostics.network[0]?.status).toBe(200)
      expect(engine.diagnostics().console).toHaveLength(0)

      const screenshot = await engine.screenshot()
      expect(screenshot.mediaType).toBe('image/png')
      expect(screenshot.width).toBe(1)
      expect(screenshot.height).toBe(1)
    } finally {
      await engine.dispose()
    }
  })

  it('拦截坐标点支付按钮与无 ref 密码框输入，脱敏 Basic/Cookie/JWT/Hash，并拒绝原型链键名', async () => {
    const fake = createFakeCdpTransport({
      pointInspection: { tag: 'button', name: '确认支付', inputType: '' },
      activeIsPassword: true,
    })
    const engine = createCdpPageEngine({ transport: fake.transport })
    try {
      const pointClick = await engine.click({ x: 160, y: 218 })
      expect(pointClick.ok).toBe(false)
      expect(pointClick.handoff?.required).toBe(true)
      expect(pointClick.handoff?.category).toBe('payment')

      const directType = await engine.type({ text: 'secret-pass' })
      expect(directType.ok).toBe(false)
      expect(directType.handoff?.required).toBe(true)
      expect(directType.handoff?.category).toBe('auth')

      fake.dispatchEvent('Runtime.consoleAPICalled', {
        type: 'log',
        args: [
          {
            value:
              'Basic dXNlcjpwYXNz; Cookie: sid=abc123; eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.signature123456',
          },
        ],
      })
      fake.dispatchEvent('Network.requestWillBeSent', {
        requestId: 'req-hash',
        type: 'Document',
        request: {
          method: 'GET',
          url: 'https://app.example.com/cb#access_token=secret999&state=ok',
        },
      })
      fake.dispatchEvent('Network.loadingFinished', { requestId: 'req-hash' })

      const diagnostics = engine.diagnostics()
      expect(diagnostics.console[0]?.text).not.toContain('dXNlcjpwYXNz')
      expect(diagnostics.console[0]?.text).not.toContain('sid=abc123')
      expect(diagnostics.console[0]?.text).toContain('[REDACTED_JWT]')
      expect(diagnostics.network[0]?.url).not.toContain('secret999')

      await expect(engine.pressKey({ key: 'constructor' })).rejects.toThrow('不支持的按键名称')
    } finally {
      await engine.dispose()
    }
  })
})
