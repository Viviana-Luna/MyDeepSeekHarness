/**
 * 内置浏览器按会话隔离的标签归属登记表：运行在 Electron 主进程，维护自动化受管标签、
 * 会话专属归属关系、跨会话访问拦截与标签 ID 分配，避免多会话互抢或劫持用户手动打开的页面。
 * 仅持有内存集合，无外部句柄，随驱动 `dispose()` 清空。
 */
import type { AutomationSettings } from '../../shared/automation.ts'
import type { EmbeddedBrowserTabSummary } from '../browser/browser-controller.ts'
import { assertEmbeddedAutomationUrlAllowed } from './browser-redirect-guard.ts'

/** 判断内置浏览器地址是否为空白页（空字符串或 `about:blank`）。 */
export function isBlankEmbeddedUrl(rawUrl: string): boolean {
  const normalized = rawUrl.trim().toLowerCase()
  return normalized === '' || normalized === 'about:blank'
}

function isPermittedTabUrl(rawUrl: string, settings: AutomationSettings): boolean {
  try {
    assertEmbeddedAutomationUrlAllowed(rawUrl, settings, true)
    return true
  } catch {
    return false
  }
}

/** 维护内置浏览器自动化标签的会话级所有权、可见性过滤与 ID 分配策略。 */
export class EmbeddedTabRegistry {
  private readonly ownedTabs = new Set<string>()
  private readonly tabOwners = new Map<string, string>()
  private readonly sessionActiveTabs = new Map<string, string>()
  private activeTabId = 'default'
  private nextSequence = 1

  prune(existing: readonly { tabId: string }[]): void {
    const alive = new Set(existing.map(tab => tab.tabId))
    for (const id of this.ownedTabs) {
      if (!alive.has(id)) this.ownedTabs.delete(id)
    }
    for (const id of this.tabOwners.keys()) {
      if (!alive.has(id)) this.tabOwners.delete(id)
    }
    for (const [sessionId, activeId] of this.sessionActiveTabs) {
      if (!alive.has(activeId)) this.sessionActiveTabs.delete(sessionId)
    }
  }

  isOwned(tabId: string): boolean {
    return this.ownedTabs.has(tabId)
  }

  assertAccessible(tabId: string, sessionId: string | undefined): void {
    if (!sessionId) return
    const owner = this.tabOwners.get(tabId)
    if (owner !== undefined && owner !== sessionId) {
      throw new Error('SECURITY_BLOCK：该浏览器标签由其他会话占用，请新建独立标签页后再操作')
    }
  }

  claim(tabId: string, sessionId: string | undefined): void {
    this.ownedTabs.add(tabId)
    if (sessionId) {
      if (!this.tabOwners.has(tabId)) this.tabOwners.set(tabId, sessionId)
      this.sessionActiveTabs.set(sessionId, tabId)
    } else {
      this.activeTabId = tabId
    }
  }

  release(tabId: string): void {
    this.ownedTabs.delete(tabId)
    this.tabOwners.delete(tabId)
    for (const [sessionId, activeId] of this.sessionActiveTabs) {
      if (activeId === tabId) this.sessionActiveTabs.delete(sessionId)
    }
  }

  allocateAgentTabId(existing: readonly { tabId: string }[]): string {
    const existingIds = new Set(existing.map(tab => tab.tabId))
    let candidate = `agent-${this.nextSequence++}`
    while (
      existingIds.has(candidate) ||
      this.ownedTabs.has(candidate) ||
      this.tabOwners.has(candidate)
    ) {
      candidate = `agent-${this.nextSequence++}`
    }
    return candidate
  }

  allocateFreshTabId(existing: readonly { tabId: string }[]): string {
    const existingIds = new Set(existing.map(tab => tab.tabId))
    if (
      !existingIds.has('default') &&
      !this.ownedTabs.has('default') &&
      !this.tabOwners.has('default')
    ) {
      return 'default'
    }
    return this.allocateAgentTabId(existing)
  }

  peekTargetTabId(
    existing: readonly { tabId: string }[],
    explicitTabId: string | undefined,
    sessionId: string | undefined,
  ): string {
    this.prune(existing)
    if (explicitTabId) {
      this.assertAccessible(explicitTabId, sessionId)
      return explicitTabId
    }
    if (sessionId) {
      const current = this.sessionActiveTabs.get(sessionId)
      if (current && existing.some(tab => tab.tabId === current)) return current
      const owned = existing.find(tab => this.tabOwners.get(tab.tabId) === sessionId)
      return owned?.tabId ?? ''
    }
    if (
      this.ownedTabs.has(this.activeTabId) &&
      !this.tabOwners.has(this.activeTabId) &&
      existing.some(tab => tab.tabId === this.activeTabId)
    ) {
      return this.activeTabId
    }
    const fallbackOwned = existing.find(
      tab => this.ownedTabs.has(tab.tabId) && !this.tabOwners.has(tab.tabId),
    )
    return fallbackOwned?.tabId ?? ''
  }

  resolveTargetTabId(
    existing: readonly EmbeddedBrowserTabSummary[],
    explicitTabId: string | undefined,
    sessionId: string | undefined,
  ): string {
    this.prune(existing)
    if (explicitTabId) {
      this.assertAccessible(explicitTabId, sessionId)
      return explicitTabId
    }
    if (sessionId) {
      return this.resolveForScopedSession(existing, sessionId)
    }
    return this.resolveForUnscopedCaller(existing)
  }

  filterVisibleTabs(
    existing: readonly EmbeddedBrowserTabSummary[],
    settings: AutomationSettings,
    sessionId: string | undefined,
  ): EmbeddedBrowserTabSummary[] {
    return existing.filter(tab => {
      const owner = this.tabOwners.get(tab.tabId)
      if (sessionId && owner !== undefined && owner !== sessionId) return false
      return this.ownedTabs.has(tab.tabId) || isPermittedTabUrl(tab.url, settings)
    })
  }

  selectNextActiveAfterClose(
    remaining: readonly EmbeddedBrowserTabSummary[],
    sessionId: string | undefined,
  ): string {
    if (sessionId) {
      const next = remaining.find(tab => this.tabOwners.get(tab.tabId) === sessionId)?.tabId ?? ''
      if (next) this.sessionActiveTabs.set(sessionId, next)
      else this.sessionActiveTabs.delete(sessionId)
      return next
    }
    const next = remaining[0]?.tabId ?? 'default'
    this.activeTabId = next
    return next
  }

  clear(): void {
    this.ownedTabs.clear()
    this.tabOwners.clear()
    this.sessionActiveTabs.clear()
  }

  private resolveForScopedSession(
    existing: readonly EmbeddedBrowserTabSummary[],
    sessionId: string,
  ): string {
    const active = this.sessionActiveTabs.get(sessionId)
    if (
      active &&
      this.tabOwners.get(active) === sessionId &&
      existing.some(tab => tab.tabId === active)
    ) {
      return active
    }
    const owned = existing.find(tab => this.tabOwners.get(tab.tabId) === sessionId)
    if (owned) {
      this.sessionActiveTabs.set(sessionId, owned.tabId)
      return owned.tabId
    }
    // 具名会话始终分配独立受管标签，绝不跨会话复用或劫持用户手动创建的空白页签。
    const freshId = this.allocateFreshTabId(existing)
    this.claim(freshId, sessionId)
    return freshId
  }

  private resolveForUnscopedCaller(existing: readonly EmbeddedBrowserTabSummary[]): string {
    if (
      this.ownedTabs.has(this.activeTabId) &&
      !this.tabOwners.has(this.activeTabId) &&
      existing.some(tab => tab.tabId === this.activeTabId)
    ) {
      return this.activeTabId
    }
    // 无会话标识的兼容路径优先复用未归属他人的空白页签，不接管用户已打开的非空白页面。
    const reusableBlank = existing.find(
      tab => !this.tabOwners.has(tab.tabId) && isBlankEmbeddedUrl(tab.url),
    )
    if (reusableBlank) {
      this.claim(reusableBlank.tabId, undefined)
      return reusableBlank.tabId
    }
    const existingOwned = existing.find(
      tab => this.ownedTabs.has(tab.tabId) && !this.tabOwners.has(tab.tabId),
    )
    if (existingOwned) {
      this.activeTabId = existingOwned.tabId
      return existingOwned.tabId
    }
    const freshId = this.allocateFreshTabId(existing)
    this.claim(freshId, undefined)
    return freshId
  }
}
