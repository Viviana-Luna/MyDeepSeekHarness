/**
 * 宿主级 Skills 管理核心业务模块（无 Typert 装饰器依赖，便于后台服务与单元测试共用）：
 * 实现全层级 Skills 目录扫描、覆盖优先级标注、受控只读 `SKILL.md` 预览、安全目录导入，
 * 以及 `~/.mydsh/config/skills.json`（POSIX 0600）停用列表持久化和 `ctx.skills` 实时同步。
 */
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type {
  ManagedSkillDetail,
  ManagedSkillEntry,
  ManagedSkillListResult,
  ManagedSkillSource,
  ManagedSkillToggleResult,
} from '../../../src/shared/skills-mcp.ts'

/** 宿主级 Skills 管理器初始化配置。 */
export interface ManagedSkillsManagerOptions {
  readonly dataDirectory: string
  readonly configFilePath: string
  readonly onDisabledChanged?: (disabledNames: readonly string[]) => void
}

interface SkillRootDescriptor {
  readonly path: string
  readonly source: ManagedSkillSource
  readonly label: string
  readonly skipSystem?: boolean
}

/** 解析出的 `SKILL.md` YAML frontmatter 核心字段。 */
export interface ParsedSkillFrontmatter {
  readonly name?: string
  readonly description?: string
  readonly whenToUse?: string
  readonly modelInvocable: boolean
  readonly userInvocable: boolean
}

const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u
const MAX_PREVIEW_BYTES = 512 * 1024
const MAX_IMPORT_FILES = 256
const MAX_IMPORT_DIRS = 256
const MAX_IMPORT_DEPTH = 16
const MAX_IMPORT_BYTES = 20 * 1024 * 1024
const SOURCE_LABELS: Readonly<Record<ManagedSkillSource, string>> = {
  'project-dsh': '项目 (.dsh)',
  'project-agents': '项目 (.agents)',
  custom: '自定义',
  'user-dsh': '用户 (MyDSH)',
  'user-agents': '用户 (.agents)',
  bundled: '内置',
}

function isValidSkillName(value: string): boolean {
  return SKILL_NAME_PATTERN.test(value)
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function parseYamlBoolean(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined) return fallback
  const lowered = unquoteYamlScalar(raw).toLowerCase()
  if (lowered === 'true' || lowered === 'yes') return true
  if (lowered === 'false' || lowered === 'no') return false
  return fallback
}

/** 解析 Markdown 顶部 `---` frontmatter 元数据（支持单行标量与多行折叠/字面量块）。 */
export function parseSkillMarkdownFrontmatter(content: string): ParsedSkillFrontmatter {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u)
  if (!match) return { modelInvocable: true, userInvocable: true }
  const lines = (match[1] ?? '').split(/\r?\n/u)
  const fields = new Map<string, string>()
  let activeKey: string | null = null
  let blockLines: string[] = []
  const flushBlock = (): void => {
    if (activeKey !== null) {
      fields.set(activeKey, blockLines.join(' ').trim())
      activeKey = null
      blockLines = []
    }
  }
  for (const line of lines) {
    if (activeKey !== null) {
      if (/^[ \t]+/u.test(line) || line.trim() === '') {
        blockLines.push(line.trim())
        continue
      }
      flushBlock()
    }
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/u)
    if (!kv) continue
    const key = kv[1]!.trim()
    const rest = (kv[2] ?? '').trim()
    if (rest === '|' || rest === '>' || rest === '|-' || rest === '>-') {
      activeKey = key
      blockLines = []
    } else {
      fields.set(key, unquoteYamlScalar(rest))
    }
  }
  flushBlock()
  const name = fields.get('name')?.trim()
  const description = fields.get('description')?.trim()
  const whenToUse = (fields.get('when_to_use') ?? fields.get('whenToUse'))?.trim()
  const disableModel = parseYamlBoolean(fields.get('disable-model-invocation'), false)
  const userInvocable = parseYamlBoolean(fields.get('user-invocable'), true)
  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    ...(whenToUse ? { whenToUse } : {}),
    modelInvocable: !disableModel,
    userInvocable,
  }
}

function isUncOrDevicePath(value: string): boolean {
  return /^(?:\\\\|\/\/)/u.test(value)
}

function normalizeCompare(value: string): string {
  const resolved = resolve(value)
  return process.platform === 'win32' || process.platform === 'darwin'
    ? resolved.toLowerCase()
    : resolved
}

function isContainedIn(rootDir: string, targetPath: string): boolean {
  const rel = relative(normalizeCompare(rootDir), normalizeCompare(targetPath))
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

async function renameWithRetry(fromPath: string, toPath: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- Windows 杀软/索引占用瞬态 EPERM/EBUSY 退避重试。
      await rename(fromPath, toPath)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EBUSY') || attempt === 4) {
        throw error
      }
      // oxlint-disable-next-line no-await-in-loop -- 短暂等待后重试重命名。
      await new Promise<void>(done => setTimeout(done, 40 * (attempt + 1)))
    }
  }
}

function resolveBundledCliSkillsDir(): string | undefined {
  try {
    const req = createRequire(import.meta.url)
    const pkgPath = req.resolve('@mydsh/cli-bridge/package.json')
    const candidate = join(dirname(pkgPath), 'skills').replace(
      /\.asar(?=[\\/])/iu,
      '.asar.unpacked',
    )
    return existsSync(candidate) ? candidate : undefined
  } catch {
    return undefined
  }
}

function resolveProjectGitRoot(projectCwd: string): string {
  let current = resolve(projectCwd)
  while (true) {
    if (existsSync(join(current, '.git'))) return current
    const parent = dirname(current)
    if (parent === current) return resolve(projectCwd)
    current = parent
  }
}

interface ScannedSkillCandidate {
  readonly name: string
  readonly description: string
  readonly whenToUse?: string
  readonly source: ManagedSkillSource
  readonly sourceLabel: string
  readonly path: string
  readonly directory: string
  readonly modelInvocable: boolean
  readonly userInvocable: boolean
}

async function resolveSkillFileForEntry(
  canonicalRoot: string,
  entryName: string,
): Promise<{ readonly skillFile: string; readonly skillDir: string } | null> {
  const canonicalEntry = await realpath(join(canonicalRoot, entryName))
  if (!isContainedIn(canonicalRoot, canonicalEntry)) return null
  const entryStat = await stat(canonicalEntry)
  if (entryStat.isDirectory()) {
    const candidate = join(canonicalEntry, 'SKILL.md')
    if (!existsSync(candidate)) return null
    const canonicalSkillFile = await realpath(candidate)
    if (!isContainedIn(canonicalRoot, canonicalSkillFile)) return null
    return { skillFile: canonicalSkillFile, skillDir: canonicalEntry }
  }
  if (entryStat.isFile() && entryName.toLowerCase().endsWith('.md')) {
    return { skillFile: canonicalEntry, skillDir: canonicalRoot }
  }
  return null
}

async function readSingleSkillCandidate(
  canonicalRoot: string,
  entryName: string,
  root: SkillRootDescriptor,
): Promise<ScannedSkillCandidate | null> {
  const located = await resolveSkillFileForEntry(canonicalRoot, entryName)
  if (!located) return null
  const fileStat = await stat(located.skillFile)
  if (!fileStat.isFile() || fileStat.size > MAX_PREVIEW_BYTES) return null
  const content = await readFile(located.skillFile, 'utf8')
  const meta = parseSkillMarkdownFrontmatter(content)
  const fallbackName =
    basename(located.skillFile).toLowerCase() === 'skill.md'
      ? basename(located.skillDir)
      : basename(located.skillFile, '.md')
  const name = meta.name && isValidSkillName(meta.name) ? meta.name : fallbackName.toLowerCase()
  if (!isValidSkillName(name)) return null
  return {
    name,
    description: meta.description || '未提供说明',
    ...(meta.whenToUse ? { whenToUse: meta.whenToUse } : {}),
    source: root.source,
    sourceLabel: root.label,
    path: located.skillFile,
    directory: located.skillDir,
    modelInvocable: meta.modelInvocable,
    userInvocable: meta.userInvocable,
  }
}

async function scanSingleSkillRoot(root: SkillRootDescriptor): Promise<ScannedSkillCandidate[]> {
  if (!existsSync(root.path)) return []
  let canonicalRoot: string
  try {
    canonicalRoot = await realpath(root.path)
  } catch {
    return []
  }
  let entries
  try {
    entries = await readdir(canonicalRoot, { withFileTypes: true })
  } catch {
    return []
  }
  const results: ScannedSkillCandidate[] = []
  for (const dirent of entries.toSorted((a, b) => a.name.localeCompare(b.name))) {
    if (root.skipSystem && dirent.name === '.system') continue
    if (dirent.name.startsWith('.')) continue
    try {
      // oxlint-disable-next-line no-await-in-loop -- 单目录扫描文件数有界且需保持确定性顺序。
      const candidate = await readSingleSkillCandidate(canonicalRoot, dirent.name, root)
      if (candidate) results.push(candidate)
    } catch {
      // 跳过单个损坏或不可读条目，不阻断其余 Skills 展示。
    }
  }
  return results
}

interface CopyDirectoryBudget {
  files: number
  dirs: number
  bytes: number
  readonly visitedDirs: Set<string>
}

interface CopyDirectoryRequest {
  readonly sourceRoot: string
  readonly currentSource: string
  readonly currentTarget: string
  readonly budget: CopyDirectoryBudget
  readonly depth?: number
}

async function copyDirectoryBounded(input: CopyDirectoryRequest): Promise<void> {
  const { sourceRoot, currentSource, currentTarget, budget } = input
  const depth = input.depth ?? 0
  if (depth > MAX_IMPORT_DEPTH) {
    throw new Error('导入 Skill 文件夹目录层级超过安全上限（最多 16 层）')
  }
  const canonicalCurrent = await realpath(currentSource)
  const dirKey = normalizeCompare(canonicalCurrent)
  if (budget.visitedDirs.has(dirKey)) {
    throw new Error('导入目录包含循环符号链接，已拒绝导入')
  }
  budget.dirs += 1
  if (budget.dirs > MAX_IMPORT_DIRS) {
    throw new Error('导入 Skill 文件夹子目录数量超过安全上限（最多 256 个）')
  }
  budget.visitedDirs.add(dirKey)
  try {
    await mkdir(currentTarget, { recursive: true })
    const entries = await readdir(currentSource, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue
      const srcPath = join(currentSource, entry.name)
      const dstPath = join(currentTarget, entry.name)
      // oxlint-disable-next-line no-await-in-loop -- 受限递归拷贝按序统计配额并校验符号链接边界。
      const linkStat = await lstat(srcPath)
      let resolvedPath = srcPath
      if (linkStat.isSymbolicLink()) {
        // oxlint-disable-next-line no-await-in-loop -- 仅允许指向源目录内部的非目录符号链接。
        resolvedPath = await realpath(srcPath)
        if (!isContainedIn(sourceRoot, resolvedPath)) {
          throw new Error(`导入目录包含指向外部路径的符号链接：${entry.name}`)
        }
      }
      // oxlint-disable-next-line no-await-in-loop -- 读取真实文件元信息。
      const info = await stat(resolvedPath)
      if (info.isDirectory()) {
        if (linkStat.isSymbolicLink()) {
          throw new Error(`导入目录不允许包含目录符号链接：${entry.name}`)
        }
        // oxlint-disable-next-line no-await-in-loop -- 顺序遍历子目录。
        await copyDirectoryBounded({
          sourceRoot,
          currentSource: srcPath,
          currentTarget: dstPath,
          budget,
          depth: depth + 1,
        })
      } else if (info.isFile()) {
        budget.files += 1
        budget.bytes += info.size
        if (budget.files > MAX_IMPORT_FILES || budget.bytes > MAX_IMPORT_BYTES) {
          throw new Error('导入 Skill 文件夹体积或文件数量超过安全上限（最多 256 个文件、20 MiB）')
        }
        // oxlint-disable-next-line no-await-in-loop -- 顺序落盘文件。
        await copyFile(resolvedPath, dstPath)
      }
    }
  } finally {
    budget.visitedDirs.delete(dirKey)
  }
}

/** 宿主级 Skills 扫描、只读预览、本地导入与停用列表持久化管理器。 */
export class ManagedSkillsManager {
  private disabledNames = new Set<string>()
  private persistChain: Promise<void> = Promise.resolve()

  constructor(private readonly options: ManagedSkillsManagerOptions) {}

  /** 启动时加载 `~/.mydsh/config/skills.json` 停用列表并通知上层注册表同步。 */
  async initialize(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.options.configFilePath, 'utf8')) as unknown
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const list = (raw as { disabled?: unknown }).disabled
        if (Array.isArray(list)) {
          this.disabledNames = new Set(
            list.filter(
              (item): item is string => typeof item === 'string' && isValidSkillName(item),
            ),
          )
        }
      }
    } catch {
      this.disabledNames = new Set()
    }
    this.options.onDisabledChanged?.([...this.disabledNames].toSorted())
  }

  private async persistDisabledConfig(): Promise<void> {
    const run = async (): Promise<void> => {
      const dir = dirname(this.options.configFilePath)
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const payload = { version: 1, disabled: [...this.disabledNames].toSorted() }
      const tmp = `${this.options.configFilePath}.${randomUUID().slice(0, 8)}.tmp`
      try {
        await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, {
          encoding: 'utf8',
          mode: 0o600,
        })
        await renameWithRetry(tmp, this.options.configFilePath)
        if (process.platform !== 'win32') {
          await chmod(this.options.configFilePath, 0o600).catch(() => undefined)
        }
      } catch (error) {
        await rm(tmp, { force: true }).catch(() => undefined)
        throw error
      }
    }
    const next = this.persistChain.then(run, run)
    this.persistChain = next.catch(() => undefined)
    return next
  }

  private buildRoots(projectCwd?: string): SkillRootDescriptor[] {
    const roots: SkillRootDescriptor[] = []
    const seen = new Set<string>()
    const pushRoot = (desc: SkillRootDescriptor): void => {
      const normalized = resolve(desc.path)
      if (seen.has(normalized)) return
      seen.add(normalized)
      roots.push({ ...desc, path: normalized })
    }
    if (projectCwd && isAbsolute(projectCwd) && existsSync(projectCwd)) {
      const projectRoot = resolveProjectGitRoot(projectCwd)
      pushRoot({
        path: join(projectRoot, '.dsh', 'skills'),
        source: 'project-dsh',
        label: SOURCE_LABELS['project-dsh'],
      })
      pushRoot({
        path: join(projectRoot, '.agents', 'skills'),
        source: 'project-agents',
        label: SOURCE_LABELS['project-agents'],
      })
    }
    pushRoot({
      path: join(this.options.dataDirectory, 'skills'),
      source: 'user-dsh',
      label: SOURCE_LABELS['user-dsh'],
      skipSystem: true,
    })
    const agentsHome = process.env.DSH_AGENTS_HOME || join(homedir(), '.agents')
    pushRoot({
      path: join(agentsHome, 'skills'),
      source: 'user-agents',
      label: SOURCE_LABELS['user-agents'],
    })
    if (process.env.DSH_BUNDLED_SKILL_DIR) {
      pushRoot({
        path: process.env.DSH_BUNDLED_SKILL_DIR,
        source: 'bundled',
        label: SOURCE_LABELS.bundled,
      })
    }
    const cliBundled = resolveBundledCliSkillsDir()
    if (cliBundled) {
      pushRoot({ path: cliBundled, source: 'bundled', label: SOURCE_LABELS.bundled })
    }
    return roots
  }

  /** 校验目标路径位于受管 Skills 根目录内并返回其规范绝对路径。 */
  async resolveTrustedSkillPath(targetPath: string, projectCwd?: string): Promise<string> {
    if (!targetPath || !isAbsolute(targetPath) || targetPath.includes('\0')) {
      throw new Error('Skill 文件路径无效')
    }
    const canonicalTarget = await realpath(targetPath)
    for (const root of this.buildRoots(projectCwd)) {
      if (!existsSync(root.path)) continue
      try {
        // oxlint-disable-next-line no-await-in-loop -- 校验目标是否落入受信任的已声明 Skills 根目录。
        const canonicalRoot = await realpath(root.path)
        if (isContainedIn(canonicalRoot, canonicalTarget)) return canonicalTarget
      } catch {
        // 忽略无法规范化的根目录。
      }
    }
    throw new Error('拒绝访问受管 Skills 目录之外的路径')
  }

  /** 扫描全部项目、用户与内置 Skills 层级，标注覆盖优先级并合并全局启用状态。 */
  async list(projectCwd?: string): Promise<ManagedSkillListResult> {
    const roots = this.buildRoots(projectCwd)
    const winners = new Map<string, string>()
    const entries: ManagedSkillEntry[] = []
    for (const root of roots) {
      // oxlint-disable-next-line no-await-in-loop -- 按优先级自高向低扫描以准确标注被覆盖来源。
      const scanned = await scanSingleSkillRoot(root)
      for (const item of scanned) {
        const existingWinner = winners.get(item.name)
        if (!existingWinner) winners.set(item.name, item.sourceLabel)
        entries.push({
          key: `${item.source}:${item.name}:${item.path}`,
          name: item.name,
          description: item.description,
          ...(item.whenToUse ? { whenToUse: item.whenToUse } : {}),
          source: item.source,
          sourceLabel: item.sourceLabel,
          path: item.path,
          directory: item.directory,
          enabled: !this.disabledNames.has(item.name),
          ...(existingWinner ? { overriddenBy: existingWinner } : {}),
          modelInvocable: item.modelInvocable,
          userInvocable: item.userInvocable,
        })
      }
    }
    return {
      skills: entries,
      disabledNames: [...this.disabledNames].toSorted(),
      ...(projectCwd ? { projectCwd } : {}),
    }
  }

  /** 读取受管 Skills 根目录内单个 `SKILL.md` 文件的只读正文。 */
  async read(skillPath: string, projectCwd?: string): Promise<ManagedSkillDetail> {
    const canonical = await this.resolveTrustedSkillPath(skillPath, projectCwd)
    if (!canonical.toLowerCase().endsWith('.md')) {
      throw new Error('仅允许预览 Markdown 类型的 Skill 说明文件')
    }
    const info = await stat(canonical)
    if (!info.isFile()) throw new Error('指定路径不是可读文件')
    if (info.size > MAX_PREVIEW_BYTES) throw new Error('Skill 文档体积超过 512 KiB 预览上限')
    return {
      path: canonical,
      directory: dirname(canonical),
      content: await readFile(canonical, 'utf8'),
    }
  }

  /** 启用或停用指定名称的 Skill，持久化至 `~/.mydsh/config/skills.json` 并立即同步回调。 */
  async setEnabled(skillName: string, enabled: boolean): Promise<ManagedSkillToggleResult> {
    const clean = skillName.trim()
    if (!isValidSkillName(clean)) throw new Error(`无效的 Skill 名称：${skillName}`)
    if (enabled) this.disabledNames.delete(clean)
    else this.disabledNames.add(clean)
    await this.persistDisabledConfig()
    const sorted = [...this.disabledNames].toSorted()
    this.options.onDisabledChanged?.(sorted)
    return { disabledNames: sorted }
  }

  private async replaceImportedSkillDirectory(
    canonicalSource: string,
    canonicalUserSkillsRoot: string,
    targetDir: string,
  ): Promise<void> {
    const stagingDir = join(canonicalUserSkillsRoot, `.import-${randomUUID().slice(0, 8)}`)
    const backupDir = join(canonicalUserSkillsRoot, `.backup-${randomUUID().slice(0, 8)}`)
    let backedUp = false
    try {
      await copyDirectoryBounded({
        sourceRoot: canonicalSource,
        currentSource: canonicalSource,
        currentTarget: stagingDir,
        budget: { files: 0, dirs: 0, bytes: 0, visitedDirs: new Set() },
      })
      if (existsSync(targetDir)) {
        await renameWithRetry(targetDir, backupDir)
        backedUp = true
      }
      await renameWithRetry(stagingDir, targetDir)
      if (backedUp) {
        await rm(backupDir, { recursive: true, force: true }).catch(() => undefined)
      }
    } catch (error) {
      if (backedUp && !existsSync(targetDir) && existsSync(backupDir)) {
        await renameWithRetry(backupDir, targetDir).catch(() => undefined)
      }
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
      throw error
    }
  }

  /** 将包含有效 `SKILL.md` 的本地文件夹安全导入至 `~/.mydsh/data/skills/<name>`。 */
  async importFolder(sourceDir: string): Promise<ManagedSkillEntry> {
    if (
      !sourceDir ||
      !isAbsolute(sourceDir) ||
      sourceDir.includes('\0') ||
      isUncOrDevicePath(sourceDir)
    ) {
      throw new Error('请选择有效的本地 Skill 文件夹路径')
    }
    const canonicalSource = await realpath(sourceDir)
    if (!(await stat(canonicalSource)).isDirectory()) {
      throw new Error('导入目标必须是包含 SKILL.md 的文件夹')
    }
    const skillMdPath = join(canonicalSource, 'SKILL.md')
    if (!existsSync(skillMdPath)) throw new Error('所选文件夹根目录缺少 SKILL.md 说明文件')
    const canonicalSkillMd = await realpath(skillMdPath)
    if (!isContainedIn(canonicalSource, canonicalSkillMd)) {
      throw new Error('SKILL.md 不能指向导入目录之外的文件')
    }
    const skillMdStat = await stat(canonicalSkillMd)
    if (!skillMdStat.isFile() || skillMdStat.size > MAX_PREVIEW_BYTES) {
      throw new Error('SKILL.md 必须是 512 KiB 以内的普通文件')
    }
    const meta = parseSkillMarkdownFrontmatter(await readFile(canonicalSkillMd, 'utf8'))
    const inferredName = (meta.name || basename(canonicalSource)).trim().toLowerCase()
    if (!isValidSkillName(inferredName)) {
      throw new Error('Skill 名称不合法（仅允许小写字母、数字和连字符，例如 my-skill）')
    }
    const userSkillsRoot = join(this.options.dataDirectory, 'skills')
    await mkdir(userSkillsRoot, { recursive: true })
    const canonicalUserSkillsRoot = await realpath(userSkillsRoot)
    const targetDir = resolve(canonicalUserSkillsRoot, inferredName)
    if (
      !isContainedIn(canonicalUserSkillsRoot, targetDir) ||
      normalizeCompare(targetDir) === normalizeCompare(canonicalUserSkillsRoot)
    ) {
      throw new Error('目标 Skill 目录路径越界')
    }
    if (normalizeCompare(canonicalSource) === normalizeCompare(targetDir)) {
      throw new Error('该 Skill 已位于用户目录中，无需重复导入')
    }
    if (isContainedIn(canonicalSource, canonicalUserSkillsRoot)) {
      throw new Error('不支持导入包含 MyDSH 用户 Skills 目录的上级文件夹')
    }
    await this.replaceImportedSkillDirectory(canonicalSource, canonicalUserSkillsRoot, targetDir)
    this.disabledNames.delete(inferredName)
    await this.persistDisabledConfig()
    this.options.onDisabledChanged?.([...this.disabledNames].toSorted())
    const targetFile = join(targetDir, 'SKILL.md')
    return {
      key: `user-dsh:${inferredName}:${targetFile}`,
      name: inferredName,
      description: meta.description || '未提供说明',
      ...(meta.whenToUse ? { whenToUse: meta.whenToUse } : {}),
      source: 'user-dsh',
      sourceLabel: SOURCE_LABELS['user-dsh'],
      path: targetFile,
      directory: targetDir,
      enabled: true,
      modelInvocable: meta.modelInvocable,
      userInvocable: meta.userInvocable,
    }
  }
}
