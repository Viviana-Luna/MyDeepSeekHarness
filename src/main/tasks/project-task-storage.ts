/**
 * 项目内 `.mydsh/scripts.json` 持久化与旧集中式任务存储兼容模块：运行在 Electron 主进程。
 * 负责脚本字段校验、真实路径边界复核、惰性创建与原子写入 `.mydsh/scripts.json`，
 * 以及旧 `userData/project-tasks.json` 的只读兼容与迁移后清理。
 */
import { createHash, randomUUID } from 'node:crypto'
import { realpath as fsRealpath } from 'node:fs'
import { mkdir, readFile, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import { renameWithRetry as rename } from '../../runtime/filesystem/file-operations.ts'

const realpath = promisify(fsRealpath.native)
import {
  DESKTOP_PROJECT_TASK_LIMITS,
  PROJECT_TASK_STORAGE_PATHS,
  type DesktopProjectTaskDefinition,
  type DesktopProjectTaskSaveRequest,
} from '../../shared/project-tasks.ts'
import { asRecord } from '../../shared/validation.ts'

const MAX_CONFIG_BYTES = 2 * 1024 * 1024

interface ProjectScriptsDocument {
  version: 1
  scripts: Array<{
    id: string
    name: string
    executable: string
    args: readonly string[]
    cwd: string
    env: Readonly<Record<string, string>>
    allowConcurrent: boolean
  }>
}

interface LegacyProjectTasksDocument {
  version: 1
  projects: Record<string, DesktopProjectTaskDefinition[]>
}

/** 校验单条任务标识是否符合 UUID 形态。 */
export function parseProjectTaskId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9-]{36}$/u.test(value)) {
    throw new Error('项目任务标识无效')
  }
  return value
}

/** 校验项目访问标识。 */
export function parseProjectId(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) {
    throw new Error('项目任务的项目标识无效')
  }
  return value
}

function parseBoundedText(value: unknown, label: string, maximum: number): string {
  if (typeof value !== 'string' || value.includes('\0')) throw new Error(`${label}无效`)
  const normalized = value.trim()
  if (normalized === '' || normalized.length > maximum) throw new Error(`${label}无效`)
  return normalized
}

function parseRelativeCwd(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.includes('\0') ||
    value.length > DESKTOP_PROJECT_TASK_LIMITS.maxRelativeCwdLength
  ) {
    throw new Error('项目任务工作目录无效')
  }
  const normalized = value
    .trim()
    .replaceAll('\\', '/')
    .replace(/^(?:\.\/)+/u, '')
    .replace(/\/+$/u, '')
  if (normalized === '' || normalized === '.') return ''
  if (
    normalized.startsWith('/') ||
    /^[A-Za-z]:/u.test(normalized) ||
    isAbsolute(normalized) ||
    normalized.split('/').includes('..')
  ) {
    throw new Error('项目任务工作目录必须位于项目根目录内')
  }
  return normalized
}

function parseEnvironment(value: unknown): Record<string, string> {
  const input = asRecord(value)
  if (
    input === null ||
    Object.keys(input).length > DESKTOP_PROJECT_TASK_LIMITS.maxEnvironmentEntries
  ) {
    throw new Error('项目任务环境变量无效')
  }
  let totalBytes = 0
  const result: Record<string, string> = {}
  for (const [key, item] of Object.entries(input)) {
    if (
      !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key) ||
      typeof item !== 'string' ||
      item.includes('\0') ||
      item.length > DESKTOP_PROJECT_TASK_LIMITS.maxEnvironmentValueLength
    ) {
      throw new Error('项目任务环境变量无效')
    }
    totalBytes += Buffer.byteLength(key) + Buffer.byteLength(item)
    if (totalBytes > 32 * 1024) throw new Error('项目任务环境变量超过 32 KiB 上限')
    result[key] = item
  }
  return result
}

/** 校验并规范化来自渲染进程或配置文件的结构化脚本保存请求。 */
export function parseProjectTaskSaveRequest(value: unknown): DesktopProjectTaskSaveRequest {
  const input = asRecord(value)
  if (
    input === null ||
    !Array.isArray(input.args) ||
    input.args.length > DESKTOP_PROJECT_TASK_LIMITS.maxArguments
  ) {
    throw new Error('项目任务定义无效')
  }
  const args = input.args.map(argument => {
    if (
      typeof argument !== 'string' ||
      argument.includes('\0') ||
      argument.length > DESKTOP_PROJECT_TASK_LIMITS.maxArgumentLength
    ) {
      throw new Error('项目任务参数无效')
    }
    return argument
  })
  if (args.reduce((total, argument) => total + Buffer.byteLength(argument), 0) > 32 * 1024) {
    throw new Error('项目任务参数超过 32 KiB 上限')
  }
  if (typeof input.allowConcurrent !== 'boolean') throw new Error('项目任务并发选项无效')
  return {
    projectId: parseProjectId(input.projectId),
    ...(input.taskId === undefined ? {} : { taskId: parseProjectTaskId(input.taskId) }),
    name: parseBoundedText(input.name, '项目任务名称', DESKTOP_PROJECT_TASK_LIMITS.maxNameLength),
    executable: parseBoundedText(
      input.executable,
      '项目任务可执行程序',
      DESKTOP_PROJECT_TASK_LIMITS.maxExecutableLength,
    ),
    args,
    cwd: parseRelativeCwd(input.cwd),
    env: parseEnvironment(input.env),
    allowConcurrent: input.allowConcurrent,
  }
}

/** 根据稳定种子生成 UUID v5 形态标识，保证独立脚本与手写配置兼容终端任务 UUID 校验。 */
export function deterministicTaskId(seed: string): string {
  const digest = createHash('sha256').update(seed).digest()
  const byte6 = ((digest[6] ?? 0) & 0x0f) | 0x50
  const byte8 = ((digest[8] ?? 0) & 0x3f) | 0x80
  const bytes = Buffer.from(digest.subarray(0, 16))
  bytes[6] = byte6
  bytes[8] = byte8
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/** 判断目标真实路径是否仍位于项目根目录之内。 */
export function isPathInsideRoot(root: string, target: string): boolean {
  const fromRoot = relative(root, target)
  return (
    fromRoot === '' ||
    (!fromRoot.startsWith(`..${sep}`) && fromRoot !== '..' && !isAbsolute(fromRoot))
  )
}

/** 解析项目根目录的真实路径，目录缺失时抛出明确中文错误。 */
export async function resolveRealProjectRoot(projectDirectory: string): Promise<string> {
  return realpath(projectDirectory).catch(() => {
    throw new Error('项目任务所属项目目录不存在')
  })
}

/** 解析已存在子路径的真实路径并确认其未越过项目根目录；不存在或父路径非目录时返回 `null`。 */
export async function resolveSafeExistingPath(
  root: string,
  targetPath: string,
): Promise<string | null> {
  try {
    const resolved = await realpath(targetPath)
    if (!isPathInsideRoot(root, resolved)) {
      throw new Error('项目 .mydsh 路径不能指向项目根目录之外')
    }
    return resolved
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw error
  }
}

function parseConfigEntry(
  projectId: string,
  entry: unknown,
  index: number,
): DesktopProjectTaskDefinition {
  const record = asRecord(entry)
  if (record === null) throw new Error(`第 ${String(index + 1)} 条脚本配置不是对象`)
  const rawId =
    typeof record.id === 'string' && /^[a-f0-9-]{36}$/u.test(record.id)
      ? record.id
      : deterministicTaskId(
          `mydsh-config-script:${String(index)}:${String(record.name ?? '')}:${String(record.executable ?? '')}`,
        )
  const parsed = parseProjectTaskSaveRequest({
    projectId,
    taskId: rawId,
    name: record.name,
    executable: record.executable,
    args: record.args ?? [],
    cwd: record.cwd ?? '',
    env: record.env ?? {},
    allowConcurrent: record.allowConcurrent ?? false,
  })
  return {
    id: parsed.taskId as string,
    projectId: parsed.projectId,
    name: parsed.name,
    executable: parsed.executable,
    args: [...parsed.args],
    cwd: parsed.cwd,
    env: { ...parsed.env },
    allowConcurrent: parsed.allowConcurrent,
    source: 'config',
  }
}

/** 读取项目内 `.mydsh/scripts.json`；不存在时返回 `exists: false` 且不创建任何目录或文件。 */
export async function readProjectScriptsConfig(
  projectDirectory: string,
  projectId: string,
): Promise<{ readonly exists: boolean; readonly tasks: DesktopProjectTaskDefinition[] }> {
  const root = await resolveRealProjectRoot(projectDirectory)
  const mydshDir = await resolveSafeExistingPath(
    root,
    join(root, PROJECT_TASK_STORAGE_PATHS.directory),
  )
  if (mydshDir === null) return { exists: false, tasks: [] }
  const mydshInfo = await stat(mydshDir).catch(() => null)
  if (mydshInfo === null || !mydshInfo.isDirectory()) return { exists: false, tasks: [] }
  const configPath = await resolveSafeExistingPath(
    root,
    join(root, PROJECT_TASK_STORAGE_PATHS.configFile),
  )
  if (configPath === null) return { exists: false, tasks: [] }
  const info = await stat(configPath)
  if (!info.isFile()) throw new Error('项目 .mydsh/scripts.json 不是有效文件')
  if (info.size > MAX_CONFIG_BYTES) {
    throw new Error('项目 .mydsh/scripts.json 超过 2 MiB 上限')
  }
  const bytes = await readFile(configPath)
  if (bytes.byteLength > MAX_CONFIG_BYTES) {
    throw new Error('项目 .mydsh/scripts.json 超过 2 MiB 上限')
  }
  let parsedJson: unknown
  try {
    const text = bytes.toString('utf8').replace(/^\uFEFF/u, '')
    parsedJson = JSON.parse(text)
  } catch {
    throw new Error('项目 .mydsh/scripts.json 不是有效的 JSON 格式')
  }
  const source = asRecord(parsedJson)
  if (source === null || source.version !== 1 || !Array.isArray(source.scripts)) {
    throw new Error('项目 .mydsh/scripts.json 缺少有效的 version: 1 或 scripts 数组')
  }
  if (source.scripts.length > DESKTOP_PROJECT_TASK_LIMITS.maxTasksPerProject) {
    throw new Error(
      `项目 .mydsh/scripts.json 最多包含 ${String(DESKTOP_PROJECT_TASK_LIMITS.maxTasksPerProject)} 个脚本`,
    )
  }
  const tasks = source.scripts.map((entry, index) => parseConfigEntry(projectId, entry, index))
  const seenIds = new Set<string>()
  for (const task of tasks) {
    if (seenIds.has(task.id)) {
      throw new Error(`项目 .mydsh/scripts.json 包含重复的脚本 ID：${task.id}`)
    }
    seenIds.add(task.id)
  }
  return { exists: true, tasks }
}

/** 原子写入项目内 `.mydsh/scripts.json`（仅在保存/修改时惰性创建 `.mydsh/` 目录）。 */
export async function writeProjectScriptsConfig(
  projectDirectory: string,
  tasks: readonly DesktopProjectTaskDefinition[],
): Promise<void> {
  const root = await resolveRealProjectRoot(projectDirectory)
  const mydshPath = join(root, PROJECT_TASK_STORAGE_PATHS.directory)
  const existingDir = await resolveSafeExistingPath(root, mydshPath)
  if (existingDir !== null && !(await stat(existingDir)).isDirectory()) {
    throw new Error('项目 .mydsh 已存在且不是目录')
  }
  const createdMydshDir = existingDir === null
  if (createdMydshDir) {
    await mkdir(mydshPath, { recursive: true })
  }
  let committed = false
  try {
    const verifiedDir = await resolveSafeExistingPath(root, mydshPath)
    if (verifiedDir === null) throw new Error('无法创建项目 .mydsh 目录')
    const configPath = join(verifiedDir, 'scripts.json')
    const existingConfig = await resolveSafeExistingPath(root, configPath)
    if (existingConfig !== null && !(await stat(existingConfig)).isFile()) {
      throw new Error('项目 .mydsh/scripts.json 不是有效文件')
    }
    const document: ProjectScriptsDocument = {
      version: 1,
      scripts: tasks.map(task => ({
        id: task.id,
        name: task.name,
        executable: task.executable,
        args: [...task.args],
        cwd: task.cwd,
        env: { ...task.env },
        allowConcurrent: task.allowConcurrent,
      })),
    }
    const temporaryPath = `${configPath}.${randomUUID()}.tmp`
    try {
      await writeFile(temporaryPath, `${JSON.stringify(document, null, 2)}\n`, { flag: 'wx' })
      await rename(temporaryPath, configPath)
      committed = true
    } finally {
      await rm(temporaryPath, { force: true }).catch(() => undefined)
    }
  } finally {
    if (createdMydshDir && !committed) {
      await rmdir(mydshPath).catch(() => undefined)
    }
  }
}

/** 读取旧集中式存储 `userData/project-tasks.json`，损坏或缺失时安全返回空映射。 */
export async function readLegacyProjectTasks(
  storagePath: string,
): Promise<Map<string, DesktopProjectTaskDefinition[]>> {
  const result = new Map<string, DesktopProjectTaskDefinition[]>()
  let input: unknown
  try {
    const info = await stat(storagePath)
    if (info.size > MAX_CONFIG_BYTES) throw new Error('旧项目任务配置超过 2 MiB 上限')
    const bytes = await readFile(storagePath)
    if (bytes.byteLength > MAX_CONFIG_BYTES) throw new Error('旧项目任务配置超过 2 MiB 上限')
    input = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/u, ''))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return result
    console.warn('无法读取旧项目任务配置，将忽略旧数据：', error)
    return result
  }
  const source = asRecord(input)
  const projects = asRecord(source?.projects)
  if (source?.version !== 1 || projects === null) return result
  for (const [storedProjectId, values] of Object.entries(projects)) {
    if (!Array.isArray(values) || values.length > DESKTOP_PROJECT_TASK_LIMITS.maxTasksPerProject) {
      continue
    }
    const definitions = values.flatMap(value => {
      try {
        const record = asRecord(value)
        const parsed = parseProjectTaskSaveRequest({
          ...record,
          projectId: storedProjectId,
          taskId: record?.id,
        })
        return [
          {
            id: parsed.taskId as string,
            projectId: parsed.projectId,
            name: parsed.name,
            executable: parsed.executable,
            args: [...parsed.args],
            cwd: parsed.cwd,
            env: { ...parsed.env },
            allowConcurrent: parsed.allowConcurrent,
            source: 'config' as const,
          },
        ]
      } catch {
        return []
      }
    })
    if (definitions.length > 0) result.set(storedProjectId, definitions)
  }
  return result
}

/** 回写旧集中式存储（用于在迁移或删除旧任务后清理对应项目条目，不额外创建 `.mydsh/`）。 */
export async function writeLegacyProjectTasks(
  storagePath: string,
  projectsMap: ReadonlyMap<string, readonly DesktopProjectTaskDefinition[]>,
): Promise<void> {
  const projects = Object.fromEntries(
    [...projectsMap.entries()]
      .filter(([, tasks]) => tasks.length > 0)
      .map(([id, tasks]) => [id, tasks.map(task => ({ ...task }))]),
  )
  const document: LegacyProjectTasksDocument = { version: 1, projects }
  const temporaryPath = `${storagePath}.${randomUUID()}.tmp`
  await mkdir(dirname(storagePath), { recursive: true, mode: 0o700 })
  try {
    await writeFile(temporaryPath, `${JSON.stringify(document, null, 2)}\n`, {
      mode: 0o600,
      flag: 'wx',
    })
    await rename(temporaryPath, storagePath)
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => undefined)
  }
}
