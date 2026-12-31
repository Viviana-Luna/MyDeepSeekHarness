/**
 * 插件包文件系统边界校验、清单解析、安全复制与内容摘要工具。
 * 运行在后台 Runtime 进程；全部操作按需完成并立即释放临时文件，不持有持久句柄。
 */

import { createHash, randomUUID } from 'node:crypto'
import { realpath as fsRealpath } from 'node:fs'
import { cp, lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { isRecord } from '../../shared/validation.ts'
import { renameWithRetry } from '../filesystem/file-operations.ts'
import { MYDSH_PLUGIN_VERSION, requirePluginId, type MydshPluginManifest } from './contracts.ts'

const resolveRealPath = promisify(fsRealpath.native)
const MAX_PLUGIN_NAME_LENGTH = 200
const MAX_PLUGIN_CONFIG_BYTES = 64 * 1024
const IGNORED_DIGEST_ENTRIES = new Set(['.git', 'node_modules'])

function normalizePathKey(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value
}

/**
 * 顺序执行一组异步任务，保证文件系统校验或子进程步骤按确定顺序逐项完成。
 */
export function runSequential<T>(
  items: readonly T[],
  visitor: (item: T) => Promise<void>,
): Promise<void> {
  return items.reduce<Promise<void>>(
    (chain, item) => chain.then(() => visitor(item)),
    Promise.resolve(),
  )
}

/**
 * 通过同目录临时文件与原子重命名写入受限权限（0600）的 JSON 文件，失败时自动清理临时文件。
 * @throws 目录创建、写入或原子替换失败时抛出底层文件系统异常。
 */
export async function atomicJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  const temporaryPath = `${file}.${randomUUID()}.tmp`
  try {
    await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
    await renameWithRetry(temporaryPath, file)
  } finally {
    await rm(temporaryPath, { force: true })
  }
}

/**
 * 解析并校验插件清单中声明的相对文件路径，拒绝绝对路径、父目录穿越与符号链接越界。
 * @returns 位于安装目录内的规范化真实文件路径。
 * @throws 路径越界、指向符号链接逃逸目标或不是普通文件时抛出中文错误。
 */
export async function pluginFile(directory: string, entry: string): Promise<string> {
  if (!entry || path.isAbsolute(entry) || entry.split(/[\\/]/u).includes('..')) {
    throw new Error('插件入口必须是安装包内的相对路径。')
  }
  const canonicalRoot = await resolveRealPath(directory)
  const canonicalTarget = await resolveRealPath(path.join(canonicalRoot, entry))
  const isInsideRoot = normalizePathKey(canonicalTarget).startsWith(
    `${normalizePathKey(canonicalRoot)}${path.sep}`,
  )
  if (!isInsideRoot || !(await lstat(canonicalTarget)).isFile()) {
    throw new Error('插件入口不在安装目录内，或不是普通文件。')
  }
  return canonicalTarget
}

function parseIdentityFields(raw: Record<string, unknown>): {
  readonly id: string
  readonly name: string
  readonly version: string
} {
  if (typeof raw.id !== 'string') throw new Error('插件清单缺少标识。')
  const id = requirePluginId(raw.id)
  if (
    typeof raw.name !== 'string' ||
    raw.name.trim().length === 0 ||
    raw.name.length > MAX_PLUGIN_NAME_LENGTH
  ) {
    throw new Error('插件清单缺少有效名称。')
  }
  if (typeof raw.version !== 'string' || !MYDSH_PLUGIN_VERSION.test(raw.version)) {
    throw new Error('插件版本必须使用明确的三段版本号。')
  }
  if (raw.apiVersion !== 1) {
    throw new Error('此插件使用了不受支持的 MyDSH API 版本。')
  }
  return { id, name: raw.name, version: raw.version }
}

async function parseEntryFields(
  directory: string,
  raw: Record<string, unknown>,
): Promise<{
  readonly backend?: string
  readonly frontend?: string
  readonly styles?: string[]
}> {
  let backend: string | undefined
  let frontend: string | undefined
  if (raw.backend !== undefined) {
    if (typeof raw.backend !== 'string') throw new Error('插件入口必须是字符串。')
    await pluginFile(directory, raw.backend)
    backend = raw.backend
  }
  if (raw.frontend !== undefined) {
    if (typeof raw.frontend !== 'string') throw new Error('插件入口必须是字符串。')
    await pluginFile(directory, raw.frontend)
    frontend = raw.frontend
  }
  if (!backend && !frontend) {
    throw new Error('插件至少需要一个后台或前端入口。')
  }
  let styles: string[] | undefined
  if (raw.styles !== undefined) {
    if (!Array.isArray(raw.styles) || !raw.styles.every(item => typeof item === 'string')) {
      throw new Error('插件样式入口必须是相对路径列表。')
    }
    const styleEntries = raw.styles as string[]
    await runSequential(styleEntries, async style => {
      await pluginFile(directory, style)
    })
    styles = styleEntries
  }
  return {
    ...(backend ? { backend } : {}),
    ...(frontend ? { frontend } : {}),
    ...(styles ? { styles } : {}),
  }
}

function parseDependencyMap(
  pluginId: string,
  rawDependencies: unknown,
): Record<string, string> | undefined {
  if (rawDependencies === undefined) return undefined
  if (!isRecord(rawDependencies)) {
    throw new Error('插件依赖必须是标识到版本的对象。')
  }
  const result: Record<string, string> = {}
  for (const [depId, depVersion] of Object.entries(rawDependencies)) {
    requirePluginId(depId, true)
    const isValidVersion =
      typeof depVersion === 'string' &&
      (depVersion === '*' || MYDSH_PLUGIN_VERSION.test(depVersion))
    if (depId === pluginId || !isValidVersion) {
      throw new Error('插件依赖需使用其他插件的精确版本或 *。')
    }
    result[depId] = depVersion
  }
  return result
}

function parseMetadataFields(raw: Record<string, unknown>): {
  readonly capabilities?: string[]
  readonly config?: Record<string, unknown>
} {
  let capabilities: string[] | undefined
  if (raw.capabilities !== undefined) {
    if (
      !Array.isArray(raw.capabilities) ||
      !raw.capabilities.every(item => typeof item === 'string')
    ) {
      throw new Error('访问能力声明必须是字符串列表。')
    }
    capabilities = raw.capabilities as string[]
  }
  let config: Record<string, unknown> | undefined
  if (raw.config !== undefined) {
    if (
      !isRecord(raw.config) ||
      Buffer.byteLength(JSON.stringify(raw.config)) > MAX_PLUGIN_CONFIG_BYTES
    ) {
      throw new Error('插件初始配置必须是不超过 64 KiB 的 JSON 对象。')
    }
    config = raw.config
  }
  return {
    ...(capabilities ? { capabilities } : {}),
    ...(config ? { config } : {}),
  }
}

/**
 * 读取并严格校验目录内的 `mydsh.plugin.json` 清单及所有声明的入口与样式文件边界。
 * @throws 清单缺失、JSON 非法、字段不符合契约或入口文件越界时抛出中文错误。
 */
export async function readManifest(directory: string): Promise<MydshPluginManifest> {
  const manifestPath = await pluginFile(directory, 'mydsh.plugin.json')
  const parsed: unknown = JSON.parse(await readFile(manifestPath, 'utf8'))
  if (!isRecord(parsed)) {
    throw new Error('插件清单必须是 JSON 对象。')
  }
  const identity = parseIdentityFields(parsed)
  const entries = await parseEntryFields(directory, parsed)
  const dependencies = parseDependencyMap(identity.id, parsed.dependencies)
  const metadata = parseMetadataFields(parsed)

  return {
    id: identity.id,
    name: identity.name,
    version: identity.version,
    apiVersion: 1,
    ...(entries.backend ? { backend: entries.backend } : {}),
    ...(entries.frontend ? { frontend: entries.frontend } : {}),
    ...(entries.styles ? { styles: entries.styles } : {}),
    ...(dependencies ? { dependencies } : {}),
    ...(metadata.config ? { config: metadata.config } : {}),
    ...(metadata.capabilities ? { capabilities: metadata.capabilities } : {}),
  }
}

/**
 * 严格复制插件包目录，拒绝任何符号链接与非常规文件类型，防止安装包挂入用户或核心目录。
 * @throws 目标已存在或来源包含符号链接、设备文件等不支持的类型时抛出中文错误。
 */
export async function copyPlugin(source: string, destination: string): Promise<void> {
  await cp(source, destination, {
    recursive: true,
    errorOnExist: true,
    force: false,
    filter: async item => {
      const info = await lstat(item)
      if (info.isSymbolicLink()) {
        throw new Error(`插件安装包不能包含符号链接：${path.relative(source, item)}`)
      }
      if (!info.isFile() && !info.isDirectory()) {
        throw new Error('插件安装包包含不支持的文件类型。')
      }
      return true
    },
  })
}

/**
 * 计算源码或产物目录的确定性 SHA-256 摘要（跳过 `.git` 与 `node_modules`），
 * 用于检测验证后至安装前是否发生任何文件改动。
 * @throws 目录内存在符号链接或特殊文件时抛出中文错误。
 */
export async function directoryDigest(directory: string): Promise<string> {
  const hash = createHash('sha256')

  const visit = async (currentDirectory: string): Promise<void> => {
    const names = (await readdir(currentDirectory)).toSorted()
    await runSequential(names, async name => {
      if (IGNORED_DIGEST_ENTRIES.has(name)) return
      const fullPath = path.join(currentDirectory, name)
      const info = await lstat(fullPath)
      hash.update(path.relative(directory, fullPath)).update('\0')
      if (info.isDirectory()) {
        await visit(fullPath)
        return
      }
      if (info.isFile()) {
        hash.update(await readFile(fullPath))
        return
      }
      throw new Error('转换源码不能包含符号链接或特殊文件。')
    })
  }

  await visit(directory)
  return hash.digest('hex')
}
