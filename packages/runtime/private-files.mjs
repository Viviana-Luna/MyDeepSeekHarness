/**
 * 私有目录读写隔离策略：为后台 Runtime 的文件工具后端与派生子进程施加硬边界，
 * 阻止模型访问 `config/` 凭据、连接密钥目录以及 `cache/updates/` 更新缓存。
 * 无持久句柄或后台定时器；保护规则在创建守卫时固化。
 */
import { basename, dirname, isAbsolute, relative, sep } from 'node:path'
import { canonicalRuntimePath } from './canonical-path.mjs'

const PRIVATE_ACCESS_ERROR = 'MyDSH 私有配置不对文件工具开放，请通过设置管理凭据。'
const USE_CASE_FOLDING = process.platform === 'win32' || process.platform === 'darwin'

function normalizeForComparison(filePath) {
  return USE_CASE_FOLDING ? filePath.toLowerCase() : filePath
}

function collectProtectedRoots(directories) {
  const candidates = Array.isArray(directories) ? directories : [directories]
  const seen = new Set()
  const roots = []
  for (const item of candidates) {
    if (typeof item !== 'string' || item.trim() === '') continue
    const resolved = canonicalRuntimePath(item)
    const key = normalizeForComparison(resolved)
    if (seen.has(key)) continue
    seen.add(key)
    roots.push(resolved)
  }
  return roots
}

function isWithinProtectedRoot(root, candidate) {
  const delta = relative(normalizeForComparison(root), normalizeForComparison(candidate))
  return delta === '' || (!isAbsolute(delta) && delta !== '..' && !delta.startsWith(`..${sep}`))
}

function collectAncestorPaths(roots) {
  const ancestors = new Set()
  for (const root of roots) {
    let cursor = dirname(root)
    while (cursor !== dirname(cursor)) {
      ancestors.add(cursor)
      cursor = dirname(cursor)
    }
  }
  return [...ancestors]
}

function buildSeatbeltDenyClause(roots) {
  const subpathMatchers = roots.map(root => `(subpath ${JSON.stringify(root)})`).join(' ')
  const ancestors = collectAncestorPaths(roots)
  const unlinkClause =
    ancestors.length > 0
      ? ` (deny file-write-unlink ${ancestors.map(item => `(literal ${JSON.stringify(item)})`).join(' ')})`
      : ''
  return ` (deny file-read* file-write* ${subpathMatchers})${unlinkClause} (deny appleevent-send)`
}

function isSandboxExecCommand(argv) {
  return (
    Array.isArray(argv) &&
    typeof argv[0] === 'string' &&
    basename(argv[0]) === 'sandbox-exec' &&
    argv[1] === '-p' &&
    argv[3] === '--'
  )
}

/**
 * 构造拒绝访问受保护目录树及其子项的路径守卫函数。
 * 比较前会将目标路径规范化以消除符号链接和短文件名绕过。
 * @param {string | readonly string[]} directories 需要隔离的私有目录或目录数组。
 * @returns {(candidatePath: string) => void} 命中私有边界时抛出中文错误的断言函数。
 */
export function privatePathGuard(directories) {
  const roots = collectProtectedRoots(directories)
  return candidatePath => {
    const resolved = canonicalRuntimePath(candidatePath)
    for (const root of roots) {
      if (isWithinProtectedRoot(root, resolved)) {
        throw new Error(PRIVATE_ACCESS_ERROR)
      }
    }
  }
}

/**
 * 包装底层文件系统服务类，在解析、读取、写入、编辑、删除与移动全部入口复核私有目录边界，
 * 防止调用方构造 `FsTarget` 直接绕过 `resolve` 守卫。
 * @template {new (...args: any[]) => any} T
 * @param {T} Base 原始文件系统服务基类。
 * @param {string | readonly string[]} directories 需要禁止访问的私有目录列表。
 * @returns {T} 附加私有目录边界拦截的文件系统子类。
 */
export function privateFileSystem(Base, directories) {
  const assertAllowed = privatePathGuard(directories)

  return class MydshFileSystem extends Base {
    async resolve(targetPath, options) {
      const target = await super.resolve(targetPath, options)
      assertAllowed(target.targetKey)
      return target
    }

    async readText(target, ...rest) {
      assertAllowed(target.targetKey)
      return super.readText(target, ...rest)
    }

    async streamText(target, ...rest) {
      assertAllowed(target.targetKey)
      return super.streamText(target, ...rest)
    }

    async readBytes(target, ...rest) {
      assertAllowed(target.targetKey)
      return super.readBytes(target, ...rest)
    }

    async readByteRange(target, ...rest) {
      assertAllowed(target.targetKey)
      return super.readByteRange(target, ...rest)
    }

    async listDir(target, ...rest) {
      assertAllowed(target.targetKey)
      return super.listDir(target, ...rest)
    }

    async writeText(target, ...rest) {
      assertAllowed(target.targetKey)
      return super.writeText(target, ...rest)
    }

    async writeBytes(target, ...rest) {
      assertAllowed(target.targetKey)
      return super.writeBytes(target, ...rest)
    }

    async editText(target, ...rest) {
      assertAllowed(target.targetKey)
      return super.editText(target, ...rest)
    }

    async patchText(target, ...rest) {
      assertAllowed(target.targetKey)
      return super.patchText(target, ...rest)
    }

    async deleteFile(target, ...rest) {
      assertAllowed(target.targetKey)
      return super.deleteFile(target, ...rest)
    }

    async moveFile(source, destination, ...rest) {
      assertAllowed(source.targetKey)
      assertAllowed(destination.targetKey)
      return super.moveFile(source, destination, ...rest)
    }
  }
}

/**
 * 为 macOS 派生子进程命令附加 Seatbelt 私有目录拒绝规则与 AppleEvent 外发阻断。
 * 完全访问模式下同样生效；若命令已包有 `sandbox-exec`，则将规则合并进既有配置避免嵌套冲突。
 * @param {{ argv: string[]; [key: string]: unknown }} spec 原始子进程启动描述。
 * @param {string | readonly string[]} directories 受保护的私有目录或目录列表。
 * @returns {{ argv: string[]; [key: string]: unknown }} 附加隔离约束后的启动描述。
 */
export function privateProcessSpec(spec, directories) {
  if (process.platform !== 'darwin') return spec
  const roots = collectProtectedRoots(directories)
  if (roots.length === 0) return spec
  const denyClause = buildSeatbeltDenyClause(roots)

  // macOS Seatbelt 禁止嵌套调用 sandbox-exec，必须将拒绝规则拼接到现有 profile 尾部。
  if (isSandboxExecCommand(spec.argv)) {
    return {
      ...spec,
      argv: [spec.argv[0], '-p', `${spec.argv[2]}${denyClause}`, ...spec.argv.slice(3)],
    }
  }
  return {
    ...spec,
    argv: [
      '/usr/bin/sandbox-exec',
      '-p',
      `(version 1) (allow default)${denyClause}`,
      '--',
      ...spec.argv,
    ],
  }
}
