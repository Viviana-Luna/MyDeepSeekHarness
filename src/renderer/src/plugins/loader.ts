/**
 * 前端用户扩展加载器：运行于 renderer，按主进程核准的 `mydsh-plugin:` 清单串行装卸
 * 扩展脚本与样式，并在升级候选加载失败时自动回滚至上一可用版本。
 * 拥有插入的 `<script>`/`<link>` 节点、`window.__MYDSH_PLUGINS__` 注册口、中止控制器与
 * 清单变更订阅；退出或组件卸载时由 `dispose()` 统一释放。
 */
import * as Cordis from '@deepseek-ai/cordis'
import type { Plugin } from '@deepseek-ai/cordis'
import * as React from 'react'
import * as ReactDOM from 'react-dom'
import * as ReactDOMClient from 'react-dom/client'
import * as JsxDevRuntime from 'react/jsx-dev-runtime'
import * as JsxRuntime from 'react/jsx-runtime'

import type { DesktopBridge, FrontendPluginDescriptor } from '../platform/contracts.ts'
import type { UiRuntime } from './registry.ts'
import * as sdk from './sdk.ts'

type PluginModuleFactory = (
  require: (name: string) => unknown,
  module: { exports: unknown },
  exports: unknown,
) => void

interface PendingRegistration {
  readonly script: HTMLScriptElement
  factory?: PluginModuleFactory
}

interface ActivePluginAssets {
  readonly entry: FrontendPluginDescriptor
  readonly script: HTMLScriptElement
  readonly styles: readonly HTMLLinkElement[]
}

interface FailedPluginRecord {
  readonly version: string
  readonly entryUrl: string
  readonly message: string
}

type LoaderBridge = Pick<DesktopBridge, 'getFrontendPlugins' | 'onFrontendPluginsChanged'> & {
  host: Pick<DesktopBridge['host'], 'call'>
}

const ASSET_LOAD_TIMEOUT_MS = 15_000
const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/u

const SHARED_HOST_MODULES: Readonly<Record<string, unknown>> = Object.freeze({
  react: React,
  'react-dom': ReactDOM,
  'react-dom/client': ReactDOMClient,
  'react/jsx-runtime': JsxRuntime,
  'react/jsx-dev-runtime': JsxDevRuntime,
  '@deepseek-ai/cordis': Cordis,
  '@mydsh/ui': sdk,
})

function runSequentially<T>(items: Iterable<T>, task: (item: T) => Promise<void>): Promise<void> {
  // 同一运行时的装卸与样式加载必须串行，确保后继插件可靠依赖前驱服务且避免并发覆盖。
  let chain = Promise.resolve()
  for (const item of items) {
    chain = chain.then(() => task(item))
  }
  return chain
}

function assertPluginAssetUrl(entry: FrontendPluginDescriptor, rawUrl: string): void {
  const url = new URL(rawUrl)
  const versionSegment = url.pathname.split('/')[1]
  const isInvalid =
    url.protocol !== 'mydsh-plugin:' ||
    url.hostname !== entry.id ||
    versionSegment !== entry.version ||
    url.search !== '' ||
    url.hash !== '' ||
    url.username !== '' ||
    url.password !== ''
  if (isInvalid) {
    throw new Error('插件资源不属于对应的安装版本')
  }
}

function validatePluginDescriptor(entry: FrontendPluginDescriptor): void {
  if (!PLUGIN_ID_PATTERN.test(entry.id) || entry.id.startsWith('mydsh.')) {
    throw new Error('扩展标识不合法或占用了内置命名空间')
  }
  assertPluginAssetUrl(entry, entry.entryUrl)
  for (const styleUrl of entry.styleUrls ?? []) {
    assertPluginAssetUrl(entry, styleUrl)
  }
}

function resolveSharedModule(name: string): unknown {
  if (!Object.hasOwn(SHARED_HOST_MODULES, name)) {
    throw new Error(`插件使用了未共享的依赖「${name}」，请重新构建并将其打包`)
  }
  return SHARED_HOST_MODULES[name]
}

function evaluateCordisPlugin(factory: PluginModuleFactory): Plugin {
  const moduleBox = { exports: {} as unknown }
  factory(resolveSharedModule, moduleBox, moduleBox.exports)
  const exported = moduleBox.exports as { default?: Plugin; apply?: unknown }
  const candidate = exported.default ?? exported
  const isValidPlugin =
    typeof candidate === 'function' ||
    (typeof candidate === 'object' && candidate !== null && typeof candidate.apply === 'function')
  if (!isValidPlugin) {
    throw new Error('插件必须导出 Cordis apply(ctx) 入口')
  }
  return candidate as Plugin
}

function detachDomAssets(script: HTMLScriptElement, styles: readonly HTMLLinkElement[]): void {
  script.remove()
  for (const style of styles) style.remove()
}

function loadHeadAsset(
  element: HTMLScriptElement | HTMLLinkElement,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = window.setTimeout(() => {
      finish(new Error('界面插件资源加载超时'))
    }, ASSET_LOAD_TIMEOUT_MS)

    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      element.removeEventListener('load', handleLoad)
      element.removeEventListener('error', handleError)
      signal.removeEventListener('abort', handleAbort)
      if (error !== undefined) reject(error)
      else resolve()
    }

    const handleLoad = () => {
      finish()
    }
    const handleError = () => {
      finish(new Error('无法读取界面插件资源'))
    }
    const handleAbort = () => {
      finish(new Error('界面插件加载已取消'))
    }

    element.addEventListener('load', handleLoad, { once: true })
    element.addEventListener('error', handleError, { once: true })
    signal.addEventListener('abort', handleAbort, { once: true })
    if (signal.aborted) {
      handleAbort()
      return
    }
    document.head.append(element)
  })
}

/**
 * 仅从主进程批准的本地插件协议加载前端扩展，不使用 `eval` 或任意远程脚本 URL。
 * 扩展模块工厂内的 `require` 仅放行宿主共享依赖，其余三方依赖须由构建链预先打包。
 */
export class FrontendPluginLoader {
  private readonly pending = new Map<string, PendingRegistration>()
  private readonly active = new Map<string, ActivePluginAssets>()
  private readonly failed = new Map<string, FailedPluginRecord>()
  private readonly rollbackAttempts = new Set<string>()
  private readonly abortController = new AbortController()
  private syncQueue = Promise.resolve()
  private disposed = false
  private unsubscribeManifest: (() => void) | undefined

  private readonly define = (id: string, factory: PluginModuleFactory): void => {
    const registration = this.pending.get(id)
    // 复核 document.currentScript 与待装载脚本一致，防止已加载脚本伪造其他插件注册入口。
    if (
      registration === undefined ||
      document.currentScript !== registration.script ||
      typeof factory !== 'function' ||
      registration.factory !== undefined
    ) {
      throw new Error(`插件「${id}」未获得当前入口注册权限`)
    }
    registration.factory = factory
  }

  private readonly registry = Object.freeze({ define: this.define })

  constructor(
    private readonly runtime: UiRuntime,
    private readonly bridge: LoaderBridge,
    private readonly report: (message: string | null) => void,
    private readonly flushBusy?: () => Promise<void>,
  ) {}

  /** 注册全局插件入口定义口、订阅清单变更并执行首次同步。 */
  start(): void {
    Object.defineProperty(window, '__MYDSH_PLUGINS__', {
      value: this.registry,
      configurable: true,
    })
    this.unsubscribeManifest = this.bridge.onFrontendPluginsChanged(() => {
      this.scheduleSync()
    })
    this.scheduleSync()
  }

  /** 停止监听、取消在途资源加载并卸载当前由本加载器装配的全部扩展与 DOM 节点。 */
  async dispose(): Promise<void> {
    this.disposed = true
    this.abortController.abort()
    this.unsubscribeManifest?.()
    await this.syncQueue
    await runSequentially([...this.active.entries()], async ([id, loaded]) => {
      await this.runtime.uninstall(id)
      detachDomAssets(loaded.script, loaded.styles)
    })
    this.active.clear()
    if (window['__MYDSH_PLUGINS__'] === this.registry) {
      delete window['__MYDSH_PLUGINS__']
    }
  }

  private scheduleSync(): void {
    this.syncQueue = this.syncQueue
      .then(() => this.syncManifest())
      .catch(error => {
        if (!this.disposed) {
          this.report(error instanceof Error ? error.message : '无法同步界面插件')
        }
      })
  }

  private async syncManifest(): Promise<void> {
    if (this.disposed) return
    const descriptors = await this.bridge.getFrontendPlugins()
    if (this.disposed) return

    const wanted = new Map(descriptors.map(entry => [entry.id, entry]))
    this.pruneStaleFailures(wanted)
    await this.unloadOutdated(wanted)
    await this.installPending(descriptors)
    this.publishFailureSummary()
  }

  private pruneStaleFailures(wanted: ReadonlyMap<string, FrontendPluginDescriptor>): void {
    for (const [id, failure] of this.failed) {
      const next = wanted.get(id)
      if (
        next === undefined ||
        next.version !== failure.version ||
        next.entryUrl !== failure.entryUrl
      ) {
        this.failed.delete(id)
      }
      if (next === undefined) {
        for (const attempt of this.rollbackAttempts) {
          if (attempt.startsWith(`${id}@`)) this.rollbackAttempts.delete(attempt)
        }
      }
    }
  }

  private async unloadOutdated(
    wanted: ReadonlyMap<string, FrontendPluginDescriptor>,
  ): Promise<void> {
    const removals = [...this.active.entries()].filter(([id, loaded]) => {
      const next = wanted.get(id)
      return next?.version !== loaded.entry.version || next.entryUrl !== loaded.entry.entryUrl
    })
    await runSequentially(removals, async ([id, loaded]) => {
      await this.runtime.uninstall(id)
      detachDomAssets(loaded.script, loaded.styles)
      this.active.delete(id)
    })
  }

  private async installPending(descriptors: readonly FrontendPluginDescriptor[]): Promise<void> {
    await runSequentially(descriptors, async entry => {
      if (this.disposed || this.active.has(entry.id) || this.failed.has(entry.id)) return
      try {
        await this.loadDescriptor(entry)
      } catch (error) {
        await this.recoverFailedUpgrade(entry, error)
      }
    })
  }

  private publishFailureSummary(): void {
    const lines = [...this.failed].map(([id, failure]) => `${id}：${failure.message}`)
    this.report(lines.length > 0 ? lines.join('；') : null)
  }

  private async recoverFailedUpgrade(
    entry: FrontendPluginDescriptor,
    error: unknown,
  ): Promise<void> {
    const reason = error instanceof Error ? error.message : '加载失败'
    this.failed.set(entry.id, { version: entry.version, entryUrl: entry.entryUrl, message: reason })

    const attemptKey = `${entry.id}@${entry.version}`
    if (!entry.previousVersion || this.rollbackAttempts.has(attemptKey) || this.disposed) return
    this.rollbackAttempts.add(attemptKey)

    try {
      // 候选加载失败后的清理可能刚刚解除占用；先刷新占用状态到主进程再请求回滚。
      await this.flushBusy?.()
      await this.bridge.host.call('mydshPlugins.rollback', { id: entry.id })
      const descriptors = await this.bridge.getFrontendPlugins()
      const previous = descriptors.find(
        candidate => candidate.id === entry.id && candidate.version === entry.previousVersion,
      )
      if (previous === undefined) {
        throw new Error('上一版本尚未恢复到可运行状态，请查看插件管理中的原因')
      }
      // 预先记录上一版失败占位：即便旧版再次失败，后续清单通知也不会触发无限重试循环。
      this.failed.set(entry.id, {
        version: previous.version,
        entryUrl: previous.entryUrl,
        message: `新版本加载失败：${reason}；上一版恢复中`,
      })
      await this.loadDescriptor(previous)
      this.failed.set(entry.id, {
        version: previous.version,
        entryUrl: previous.entryUrl,
        message: `新版本加载失败：${reason}；已恢复 ${previous.version}`,
      })
    } catch (recoveryError) {
      const recoveryReason = recoveryError instanceof Error ? recoveryError.message : '恢复失败'
      const current = this.failed.get(entry.id) ?? {
        version: entry.version,
        entryUrl: entry.entryUrl,
        message: reason,
      }
      this.failed.set(entry.id, {
        ...current,
        message: `新版本加载失败：${reason}；恢复未完成：${recoveryReason}`,
      })
    }
  }

  private async loadDescriptor(entry: FrontendPluginDescriptor): Promise<void> {
    validatePluginDescriptor(entry)

    const script = document.createElement('script')
    script.src = entry.entryUrl
    script.dataset.mydshPlugin = entry.id

    const registration: PendingRegistration = { script }
    this.pending.set(entry.id, registration)
    const styles: HTMLLinkElement[] = []

    try {
      await runSequentially(entry.styleUrls ?? [], async styleUrl => {
        const styleLink = document.createElement('link')
        styleLink.rel = 'stylesheet'
        styleLink.href = styleUrl
        styleLink.dataset.mydshPlugin = entry.id
        styles.push(styleLink)
        await loadHeadAsset(styleLink, this.abortController.signal)
      })
      await loadHeadAsset(script, this.abortController.signal)
      if (this.disposed) return
      if (registration.factory === undefined) {
        throw new Error('入口没有注册模块工厂')
      }

      const plugin = evaluateCordisPlugin(registration.factory)
      await this.runtime.install(entry.id, plugin)
      this.active.set(entry.id, { entry, script, styles })
    } finally {
      this.pending.delete(entry.id)
      if (!this.active.has(entry.id)) {
        detachDomAssets(script, styles)
      }
    }
  }
}

declare global {
  interface Window {
    __MYDSH_PLUGINS__?: { define(id: string, factory: PluginModuleFactory): void }
  }
}
