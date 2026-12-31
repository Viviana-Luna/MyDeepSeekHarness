/**
 * 插件索引读取、Cordis 后台扩展装配、Typert 契约装载与超时保护卸载辅助模块。
 * 运行在后台 Runtime 进程；不持有全局状态，启动后的 fiber 句柄由 `MydshPluginManager` 拥有并释放。
 */

import type { Context, Fiber, Plugin } from '@deepseek-ai/cordis'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { MydshPluginInfo } from './contracts.ts'
import { pluginFile } from './files.ts'

/** 持久化在磁盘索引中的单个用户插件记录（不含实时计算字段 `running`）。 */
export type PluginRecord = Omit<MydshPluginInfo, 'running'>

/** 持久化在 `~/.mydsh/config/plugins.json` 中的插件索引文件格式。 */
export interface SavedPluginIndex {
  version: number
  plugins: PluginRecord[]
}

/** Cordis fiber 已就绪运行状态码。 */
export const FIBER_STATE_ACTIVE = 2
/** Cordis fiber 运行异常状态码。 */
export const FIBER_STATE_ERROR = 3

const DEACTIVATE_TIMEOUT_MS = 5_000

/** 将未知异常转换为可读错误文本。 */
export function formatPluginError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 将 Cordis fiber 内部状态码映射为用户扩展公开状态。 */
export function mapFiberStateToStatus(state: number): PluginRecord['status'] {
  if (state === FIBER_STATE_ACTIVE) return 'active'
  if (state === FIBER_STATE_ERROR) return 'error'
  return 'waiting'
}

/** 根据上次持久化的待重启操作推导本次启动时插件是否应启用。 */
export function resolveEnabledAfterPending(saved: PluginRecord): boolean {
  if (saved.pending?.action === 'enable') return true
  if (saved.pending?.action === 'disable') return false
  return saved.enabled
}

/**
 * 读取并校验 `config/plugins.json`；文件不存在时返回空索引。
 * @throws 索引 JSON 损坏或版本号不受支持时抛出中文错误。
 */
export async function readPluginIndex(indexFile: string): Promise<SavedPluginIndex> {
  let state: SavedPluginIndex = { version: 1, plugins: [] }
  try {
    state = JSON.parse(await readFile(indexFile, 'utf8')) as SavedPluginIndex
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (state.version !== 1 || !Array.isArray(state.plugins)) {
    throw new Error('插件索引版本不受支持。')
  }
  return state
}

async function loadTypertReflection(
  ctx: Context,
  item: PluginRecord,
): Promise<unknown | undefined> {
  let pkg: { name?: string; exports?: Record<string, { default?: string }> }
  try {
    pkg = JSON.parse(
      await readFile(path.join(item.directory, 'package.json'), 'utf8'),
    ) as typeof pkg
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  const exportEntry = pkg.exports?.['./typert']?.default
  if (!exportEntry) return undefined
  if (!ctx.get('typert')) {
    throw new Error('此插件需要 Typert 服务，当前运行核心尚未就绪。')
  }
  const artifact = (await import(
    pathToFileURL(await pluginFile(item.directory, exportEntry)).href
  )) as { TYPERT?: { package?: string; face?: string } }
  if (!artifact.TYPERT || artifact.TYPERT.package !== pkg.name || artifact.TYPERT.face !== 'host') {
    throw new Error('插件生成的 Typert 契约与包身份不一致。')
  }
  return artifact.TYPERT
}

/**
 * 加载单个后台扩展模块及其可选 Typert 反射契约，并将其装配到指定 Cordis 上下文。
 * 若 fiber 启动失败则自动销毁已创建的 fiber 再向上抛出原始错误。
 * @throws 入口加载失败、Typert 契约不匹配或插件初始化异常时抛出错误。
 */
export async function mountBackendPluginFiber(options: {
  readonly ctx: Context
  readonly home: string
  readonly item: PluginRecord
}): Promise<Fiber> {
  const { ctx, home, item } = options
  const entryPath = await pluginFile(item.directory, item.backend!)
  const loaded = (await import(pathToFileURL(entryPath).href)) as {
    default?: Plugin
    apply?: Plugin.Function
    inject?: string[]
  }
  const plugin = loaded.default ?? (loaded as Plugin)
  // 数据根目录由宿主固定注入，防止插件清单通过初始配置把 home 指向核心或其他扩展。
  const pluginConfig = {
    ...item.config,
    home: path.join(home, 'data', 'plugins', item.id),
  }
  const reflection = await loadTypertReflection(ctx, item)
  // 反射契约与业务插件挂在同一父 fiber 下，停用或启动失败时随父 fiber 一并释放。
  const fiber =
    reflection !== undefined
      ? ctx.plugin({
          name: `mydsh-plugin-${item.id}`,
          inject: ['typert'],
          async apply(pluginCtx: Context) {
            const typert = pluginCtx.get('typert') as { register(value: unknown): void } | undefined
            typert?.register(reflection)
            await pluginCtx.plugin(plugin, pluginConfig)
          },
        })
      : ctx.plugin(plugin, pluginConfig)

  try {
    await fiber.await()
    return fiber
  } catch (error) {
    await fiber.dispose()
    throw error
  }
}

/**
 * 带 5 秒超时上限卸载 Cordis fiber，超时后抛出明确中文错误提示需要重启应用完成清理。
 */
export async function disposeFiberWithTimeout(fiber: Fiber): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      fiber.dispose(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error('插件清理超过 5 秒，需要重启完成。'))
        }, DEACTIVATE_TIMEOUT_MS)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
