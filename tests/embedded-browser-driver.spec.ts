/** 测试主进程内置浏览器自动化驱动的按会话标签隔离、空白手动页保护与会话标识透传。 */
import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import type { WebContents } from 'electron'
import { createDefaultAutomationSettings } from '../src/shared/automation.ts'
import { EMPTY_BROWSER_STATE, type BrowserState } from '../src/shared/browser.ts'
import type {
  EmbeddedBrowserController,
  EmbeddedBrowserTabSummary,
} from '../src/main/browser/browser-controller.ts'
import { createEmbeddedBrowserDriver } from '../src/main/automation/embedded-browser-driver.ts'

interface FakeTabRecord {
  state: BrowserState
  webContents: WebContents
}

function createFakeWebContents(getUrl: () => string, getTitle: () => string): WebContents {
  let attached = false
  const emitter = new EventEmitter()
  const dbg = Object.assign(new EventEmitter(), {
    isAttached: () => attached,
    attach: vi.fn(() => {
      attached = true
    }),
    detach: vi.fn(() => {
      attached = false
    }),
    sendCommand: vi.fn(async (method: string) => {
      if (method === 'Runtime.evaluate') {
        return { result: { value: { w: 1280, h: 800 } } }
      }
      return {}
    }),
  })
  return Object.assign(emitter, {
    isDestroyed: () => false,
    getURL: getUrl,
    getTitle: getTitle,
    setBackgroundThrottling: vi.fn(),
    debugger: dbg,
    navigationHistory: {
      getActiveIndex: () => 0,
      getEntryAtIndex: () => undefined,
    },
  }) as unknown as WebContents
}

function createControllerHarness(initialTabs: readonly EmbeddedBrowserTabSummary[] = []) {
  const tabs = new Map<string, FakeTabRecord>()
  const revealCalls: Array<{ tabId: string; sessionId?: string }> = []
  const navigateCalls: Array<{ tabId: string; url: string; sessionId?: string }> = []

  const ensureRecord = (tabId: string, initial?: Partial<BrowserState>): FakeTabRecord => {
    let record = tabs.get(tabId)
    if (!record) {
      const state: BrowserState = { ...EMPTY_BROWSER_STATE, ...initial }
      record = {
        state,
        webContents: createFakeWebContents(
          () => record!.state.url,
          () => record!.state.title,
        ),
      }
      tabs.set(tabId, record)
    }
    return record
  }

  for (const item of initialTabs) {
    ensureRecord(item.tabId, item)
  }

  const controller: EmbeddedBrowserController = {
    listTabs: () => Array.from(tabs, ([tabId, rec]) => Object.assign({ tabId }, rec.state)),
    getActiveTabId: () => [...tabs.keys()].at(-1) ?? null,
    revealTab(tabId, automatedSessionId) {
      ensureRecord(tabId)
      revealCalls.push({
        tabId,
        ...(automatedSessionId === undefined ? {} : { sessionId: automatedSessionId }),
      })
    },
    ensureTab(tabId = 'default') {
      const rec = ensureRecord(tabId)
      return { tabId, webContents: rec.webContents, state: { ...rec.state } }
    },
    getWebContents: tabId => tabs.get(tabId)?.webContents ?? null,
    captureTabPng: async () => Buffer.from('png'),
    async navigateTab(tabId, url, _signal, automatedSessionId) {
      const rec = ensureRecord(tabId)
      rec.state = { ...rec.state, url, title: `标题:${url}` }
      navigateCalls.push({
        tabId,
        url,
        ...(automatedSessionId === undefined ? {} : { sessionId: automatedSessionId }),
      })
      return { ...rec.state }
    },
    tabAction(tabId, action) {
      if (action === 'close') {
        tabs.delete(tabId)
        return { ...EMPTY_BROWSER_STATE, closed: true }
      }
      return tabs.get(tabId)?.state ?? { ...EMPTY_BROWSER_STATE }
    },
    dispose() {
      tabs.clear()
    },
  }

  return { controller, revealCalls, navigateCalls, tabs }
}

describe('内置浏览器自动化驱动按会话隔离标签', () => {
  it('Work 会话与 Code 会话各自持有独立自动化标签，不互抢也不劫持用户手动打开的空白页', async () => {
    const harness = createControllerHarness([
      {
        ...EMPTY_BROWSER_STATE,
        tabId: 'user-work-blank',
        url: '',
        title: '新网页',
      },
    ])
    const driver = createEmbeddedBrowserDriver(harness.controller)
    const settings = createDefaultAutomationSettings()
    const signal = new AbortController().signal

    try {
      const workNav = (await driver.call(
        'navigate',
        { sessionId: 'work-session-1', url: 'https://work.example.com/' },
        signal,
        settings,
      )) as { tabId: string }
      expect(workNav.tabId).toBe('default')
      expect(harness.navigateCalls.at(-1)).toEqual({
        tabId: 'default',
        url: 'https://work.example.com/',
        sessionId: 'work-session-1',
      })
      expect(harness.revealCalls.at(-1)).toEqual({
        tabId: 'default',
        sessionId: 'work-session-1',
      })

      // Code 会话不复用 Work 的 default 标签，也不劫持 user-work-blank 空白手动页签。
      const codeNav = (await driver.call(
        'navigate',
        { sessionId: 'code-session-1', url: 'http://localhost:3000/' },
        signal,
        settings,
      )) as { tabId: string }
      expect(codeNav.tabId).toBe('agent-1')
      expect(codeNav.tabId).not.toBe(workNav.tabId)
      expect(codeNav.tabId).not.toBe('user-work-blank')
      expect(harness.navigateCalls.at(-1)).toEqual({
        tabId: 'agent-1',
        url: 'http://localhost:3000/',
        sessionId: 'code-session-1',
      })

      // Code 列出标签页时看不到 Work 会话占用的自动化标签，且不会提前分配新标签。
      const codeList = (await driver.call(
        'tabs',
        { sessionId: 'code-session-1', operation: 'list' },
        signal,
        settings,
      )) as { activeTabId: string; tabs: Array<{ tabId: string }> }
      expect(codeList.activeTabId).toBe('agent-1')
      expect(codeList.tabs.map(tab => tab.tabId)).not.toContain('default')
      expect(codeList.tabs.map(tab => tab.tabId)).toContain('agent-1')

      // Code 显式指定 Work 会话的自动化标签时直接拦截。
      await expect(
        driver.call(
          'tabs',
          { sessionId: 'code-session-1', operation: 'switch', tabId: 'default' },
          signal,
          settings,
        ),
      ).rejects.toThrow('SECURITY_BLOCK')

      await expect(
        driver.call(
          'navigate',
          { sessionId: 'code-session-1', tabId: 'default', url: 'http://localhost:4000/' },
          signal,
          settings,
        ),
      ).rejects.toThrow('SECURITY_BLOCK')

      // Work 后续继续导航仍复用自己的 default 标签，互不干扰。
      const workNav2 = (await driver.call(
        'navigate',
        { sessionId: 'work-session-1', url: 'https://work.example.com/docs' },
        signal,
        settings,
      )) as { tabId: string }
      expect(workNav2.tabId).toBe('default')
    } finally {
      await driver.dispose()
    }
  })

  it('无历史标签的新会话执行 tabs(list) 时返回空活动标签且不抢占已有标签', async () => {
    const harness = createControllerHarness([
      {
        ...EMPTY_BROWSER_STATE,
        tabId: 'user-work-tab',
        url: 'https://example.com/',
        title: 'Work 网页',
      },
    ])
    const driver = createEmbeddedBrowserDriver(harness.controller)
    const settings = createDefaultAutomationSettings()
    const signal = new AbortController().signal

    try {
      const listed = (await driver.call(
        'tabs',
        { sessionId: 'acp-bridge:code-acp-1', operation: 'list' },
        signal,
        settings,
      )) as { activeTabId: string; tabs: Array<{ tabId: string }> }
      expect(listed.activeTabId).toBe('')
      expect(harness.revealCalls).toHaveLength(0)
    } finally {
      await driver.dispose()
    }
  })
})
