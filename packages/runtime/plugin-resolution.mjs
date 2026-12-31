/**
 * 扩展共享模块解析钩子：在后台 Runtime 进程内把受管用户扩展与转换产物导入的宿主核心包
 * 重定向到运行核心自带的唯一实例，避免出现多份 Cordis 或 SDK 状态。
 * 拥有 `node:module` 的 `registerHooks` 句柄，由调用方在核心退出阶段通过 `deregister()` 释放。
 */
import { createRequire, registerHooks } from 'node:module'
import { join, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { canonicalRuntimePath } from './canonical-path.mjs'

const CONVERSION_ID_PATTERN = /^[a-f0-9-]{36}$/u

function resolveRuntimeHref(runtimeRequire, specifier) {
  return pathToFileURL(runtimeRequire.resolve(specifier)).href
}

function createSharedRuntimeMap(runtimeRequire) {
  return new Map([
    ['@deepseek-ai/cordis', resolveRuntimeHref(runtimeRequire, '@deepseek-ai/cordis')],
    ['@mydsh/sdk', resolveRuntimeHref(runtimeRequire, '@mydsh/sdk')],
  ])
}

function createGlobalAliasMap(runtimeRequire) {
  const aliases = new Map()
  // 兼容旧版用户复制出的自定义预设（仍引用迁移前的 @deepseek-ai/dsh-agent-presets/coding-tools）。
  try {
    aliases.set(
      '@deepseek-ai/dsh-agent-presets/coding-tools',
      resolveRuntimeHref(runtimeRequire, '@mydsh/presets/coding-tools'),
    )
  } catch {
    /* 精简测试夹具未安装 @mydsh/presets 时跳过该兼容别名。 */
  }
  return aliases
}

function isManagedPluginParent(parentUrl, roots) {
  if (typeof parentUrl !== 'string' || !parentUrl.startsWith('file:')) return false
  let canonicalParent
  try {
    canonicalParent = canonicalRuntimePath(fileURLToPath(parentUrl))
  } catch {
    return false
  }
  if (canonicalParent.startsWith(roots.pluginsPrefix)) return true
  if (!canonicalParent.startsWith(roots.conversionsPrefix)) return false
  const relativeSegments = canonicalParent.slice(roots.conversionsPrefix.length).split(sep)
  return CONVERSION_ID_PATTERN.test(relativeSegments[0] ?? '') && relativeSegments[1] === 'artifact'
}

/**
 * 安装用户插件与转换产物的共享模块重定向钩子，确保运行时仅存在一份宿主 Cordis 与 `@mydsh/sdk`。
 * 调用方须在进程停止时调用返回句柄的 `deregister()` 解除全局模块钩子。
 * @param {string} runtimeDirectory 核心运行根目录（支持 `runtime.asar` 或解包目录）。
 * @param {string} home MyDSH 用户数据根目录。
 * @returns {{ deregister: () => void }} 模块解析钩子注销句柄。
 */
export function installPluginResolution(runtimeDirectory, home) {
  const canonicalRuntime = canonicalRuntimePath(runtimeDirectory)
  const runtimeRequire = createRequire(pathToFileURL(join(canonicalRuntime, 'package.json')))
  const sharedModules = createSharedRuntimeMap(runtimeRequire)
  const globalAliases = createGlobalAliasMap(runtimeRequire)
  const canonicalHome = canonicalRuntimePath(home)
  const roots = {
    pluginsPrefix: join(canonicalHome, 'plugins') + sep,
    conversionsPrefix: join(canonicalHome, 'conversions') + sep,
  }

  return registerHooks({
    resolve(specifier, context, nextResolve) {
      const aliasTarget = globalAliases.get(specifier)
      if (aliasTarget !== undefined) return { url: aliasTarget, shortCircuit: true }

      const sharedTarget = sharedModules.get(specifier)
      if (sharedTarget === undefined || !isManagedPluginParent(context.parentURL, roots)) {
        return nextResolve(specifier, context)
      }
      return { url: sharedTarget, shortCircuit: true }
    },
  })
}
