/**
 * 自动审核只读取证沙箱：限定工作区目录与显式文件目标、强制小文件与调用预算、拒绝敏感路径及符号链接并防 TOCTOU。
 * 运行在后台 Runtime 进程；不向主 Agent 工具注册表登记文件观察，不持有常驻文件描述符。
 */
import { createHash } from 'node:crypto'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import type { FileSystem, FsTarget } from '@deepseek-ai/dsh-fs'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { z } from 'zod'
import { parseObject } from './policy.ts'

const MAX_READ_BYTES = 16 * 1024
const MAX_TOTAL_EVIDENCE_BYTES = 64 * 1024
const MAX_EVIDENCE_READS = 6
const MAX_DIRECTORY_ENTRIES = 128

const PATH_TOOL_PARAMETERS = {
  type: 'object',
  properties: { path: { type: 'string' } },
  required: ['path'],
  additionalProperties: false,
}

const PROTECTED_DOT_SEGMENT =
  /^\.(?:env(?:\..*)?|ssh|aws|azure|gnupg|kube|docker|config|mydsh|wish|git|npmrc|pypirc|netrc)$/u
const PROTECTED_CREDENTIAL_SEGMENT =
  /^(?:credentials(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|.*\.(?:pem|key|p12|pfx|keychain(?:-db)?))$/u
const SECRET_CONTENT_PATTERN =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:api[_-]?key|access[_-]?token|password|secret)\s*[:=]\s*["']?[^\s"']{12,}/iu

/** 提供给独立审核模型的全部只读取证工具定义。 */
export const EVIDENCE_TOOLS: ToolSchema[] = [
  {
    name: 'stat_path',
    description: '只读检查授权范围内路径的存在性、类型和大小。',
    parameters: PATH_TOOL_PARAMETERS,
  },
  {
    name: 'list_directory',
    description: '列出授权目录的直接子项；不递归，不读取文件内容。',
    parameters: PATH_TOOL_PARAMETERS,
  },
  {
    name: 'read_text',
    description: '完整读取不超过 16 KiB 的普通 UTF-8 文本；不读取凭据、特殊文件或符号链接。',
    parameters: PATH_TOOL_PARAMETERS,
  },
]

type EvidenceToolName = 'stat_path' | 'list_directory' | 'read_text'

const evidenceArgsSchema = z.object({ path: z.string().min(1).max(4096) }).strict()

interface EvidenceSnapshot {
  tool: EvidenceToolName
  path: string
  fingerprint: string
}

interface PathVerificationState {
  target: FsTarget
  info: Awaited<ReturnType<FileSystem['stat']>>
  identity: string
}

/** 审核上下文或只读取证达到字节/次数上限时抛出的受控异常。 */
export class ReviewBudgetError extends Error {
  constructor() {
    super('审核输入或取证达到预算')
  }
}

/** 审核触及受保护配置路径或疑似密钥正文时抛出的硬拒绝异常。 */
export class ProtectedEvidenceError extends Error {
  constructor() {
    super('审核禁止访问私有配置和凭据')
  }
}

/** 取证过程或放行前复核发现文件/目录状态发生变化时抛出的失效异常。 */
export class StaleEvidenceError extends Error {
  constructor() {
    super('审核证据已变化')
  }
}

/**
 * 判断路径是否包含明确的敏感配置目录或凭据文件名。
 * 仅用于硬拒绝已知敏感目标，未命中不代表文件内容不含秘密。
 */
export function protectedPath(targetPath: string): boolean {
  const segments = targetPath.toLowerCase().split(/[\\/]/u)
  return segments.some(
    segment => PROTECTED_DOT_SEGMENT.test(segment) || PROTECTED_CREDENTIAL_SEGMENT.test(segment),
  )
}

function isWithinRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function sha256Json(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function isEvidenceToolName(name: string): name is EvidenceToolName {
  return name === 'stat_path' || name === 'list_directory' || name === 'read_text'
}

/**
 * 单次提权审核期间的只读取证会话；记录不可逆指纹供审计留痕与执行前一致性复核。
 */
export class ReviewEvidence {
  private readonly snapshots: EvidenceSnapshot[] = []
  private readCount = 0
  private totalBytes = 0
  private rootTarget?: FsTarget
  private extraTarget?: FsTarget

  /** 取证过程中若出现任意不可读或超预算降级，标记为不完整以阻止自动放行。 */
  incomplete = false

  /** 已成功收集并记录指纹的有效证据条数。 */
  get count(): number {
    return this.snapshots.length
  }

  /** 返回仅供审计留痕的不可逆证据摘要列表，不含原始路径内容或正文。 */
  get references(): string[] {
    return this.snapshots.map(snapshot => snapshot.fingerprint)
  }

  constructor(
    private readonly fs: FileSystem | undefined,
    private readonly cwd: string,
    private readonly extraPath?: string,
  ) {}

  /**
   * 预解析工作区根目录与显式文件动作目标，并在取证前拒绝敏感路径。
   * @throws 目标触及受保护路径时抛出 `ProtectedEvidenceError`。
   */
  async prepare(signal: AbortSignal): Promise<void> {
    if (this.extraPath && protectedPath(this.extraPath)) {
      throw new ProtectedEvidenceError()
    }
    if (!this.fs) return
    this.rootTarget = await this.fs.resolve(this.cwd, { signal })
    if (this.extraPath) {
      this.extraTarget = await this.fs.resolve(this.extraPath, { cwd: this.cwd, signal })
      if (protectedPath(this.fs.processPath(this.extraTarget))) {
        throw new ProtectedEvidenceError()
      }
    }
  }

  /**
   * 执行单次只读取证调用，受次数、单次体积与累计体积预算约束。
   * 触及敏感目标或状态变化直接上抛终止；其他不可读错误降级为 `{ unavailable: true }` 并置 `incomplete = true`。
   */
  async inspect(name: string, argumentsText: string, signal: AbortSignal): Promise<unknown> {
    if (!isEvidenceToolName(name)) {
      throw new Error('审核请求了未开放的取证工具')
    }
    const { path } = evidenceArgsSchema.parse(parseObject(argumentsText))
    this.readCount += 1
    if (this.readCount > MAX_EVIDENCE_READS) {
      throw new ReviewBudgetError()
    }

    try {
      const outcome = await this.readVerifiedEvidence(name, path, signal)
      const encodedBytes = Buffer.byteLength(JSON.stringify(outcome.value))
      if (
        encodedBytes > MAX_READ_BYTES ||
        this.totalBytes + encodedBytes > MAX_TOTAL_EVIDENCE_BYTES
      ) {
        throw new ReviewBudgetError()
      }
      this.totalBytes += encodedBytes
      this.snapshots.push({ tool: name, path, fingerprint: outcome.fingerprint })
      return outcome.value
    } catch (error) {
      const isFatal =
        signal.aborted ||
        error instanceof ProtectedEvidenceError ||
        error instanceof StaleEvidenceError
      if (isFatal) throw error
      this.incomplete = true
      const reason =
        error instanceof ReviewBudgetError
          ? '取证超过预算，不返回截断内容'
          : '路径不可读取或不在本次取证范围内'
      return { unavailable: true, reason }
    }
  }

  /**
   * 放行前按原顺序重新读取并比对所有已收集证据的指纹；任何差异都将撤回本次授权。
   * @throws 任意证据发生变化时抛出 `StaleEvidenceError`。
   */
  async validate(signal: AbortSignal): Promise<void> {
    for (const snapshot of this.snapshots) {
      // 按收集顺序逐项复核指纹，确保每份依据在执行前仍未变动。
      // oxlint-disable-next-line no-await-in-loop
      const latest = await this.readVerifiedEvidence(snapshot.tool, snapshot.path, signal)
      if (latest.fingerprint !== snapshot.fingerprint) {
        throw new StaleEvidenceError()
      }
    }
  }

  private async verifyAncestorChain(
    lexicalPath: string,
    workspaceRoot: string,
    externalPath: string | undefined,
    signal: AbortSignal,
  ): Promise<Array<[string, string | null]>> {
    const fs = this.fs!
    const chain: Array<[string, string | null]> = []
    let current = lexicalPath

    for (;;) {
      // 逐级向上 lstat，阻断路径任意祖先层级的符号链接或特殊设备文件。
      // oxlint-disable-next-line no-await-in-loop
      const entryInfo = await fs.lstat(current, { cwd: this.cwd }, signal)
      if (entryInfo?.type === 'symlink' || entryInfo?.type === 'other') {
        throw new Error('取证拒绝符号链接和特殊文件')
      }
      chain.push([current, entryInfo?.version ?? null])
      const parent = dirname(current)
      const reachedBoundary =
        current === workspaceRoot ||
        current === parent ||
        (lexicalPath === externalPath && current === dirname(lexicalPath))
      if (reachedBoundary) break
      current = parent
    }
    return chain
  }

  private async inspectPathState(
    targetPath: string,
    signal: AbortSignal,
  ): Promise<PathVerificationState> {
    signal.throwIfAborted()
    if (!this.fs || !this.rootTarget) {
      throw new Error('文件取证服务不可用')
    }

    const workspaceRoot = resolve(this.cwd)
    const lexicalPath = resolve(this.cwd, targetPath)
    if (protectedPath(lexicalPath)) {
      throw new ProtectedEvidenceError()
    }

    // 工作区外仅放行当前 write/edit 动作显式声明的单个目标路径。
    const externalPath = this.extraPath ? resolve(this.cwd, this.extraPath) : undefined
    if (!isWithinRoot(workspaceRoot, lexicalPath) && lexicalPath !== externalPath) {
      throw new Error('取证路径越界')
    }

    const chain = await this.verifyAncestorChain(lexicalPath, workspaceRoot, externalPath, signal)
    const target = await this.fs.resolve(lexicalPath, { cwd: this.cwd, signal })
    if (protectedPath(this.fs.processPath(target))) {
      throw new ProtectedEvidenceError()
    }
    if (
      !this.fs.contains(this.rootTarget, target) &&
      target.targetKey !== this.extraTarget?.targetKey
    ) {
      throw new Error('规范化后的取证路径越界')
    }

    const info = await this.fs.stat(target, signal)
    if (info?.type === 'other') {
      throw new Error('取证拒绝特殊文件')
    }
    return {
      target,
      info,
      identity: sha256Json({ target: target.targetKey, info: info ?? null, chain }),
    }
  }

  private async executeToolRead(
    tool: EvidenceToolName,
    state: PathVerificationState,
    signal: AbortSignal,
  ): Promise<unknown> {
    const fs = this.fs!
    if (tool === 'stat_path') {
      return {
        exists: Boolean(state.info),
        type: state.info?.type ?? null,
        size: state.info?.size ?? null,
      }
    }
    if (tool === 'read_text') {
      if (
        state.info?.type !== 'file' ||
        state.info.size === undefined ||
        state.info.size > MAX_READ_BYTES
      ) {
        throw new ReviewBudgetError()
      }
      const rawBytes = await fs.readBytes(state.target, signal, MAX_READ_BYTES)
      const decodedText = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes)
      if (decodedText.includes('\0')) {
        throw new Error('不向审核模型提供二进制文件')
      }
      if (SECRET_CONTENT_PATTERN.test(decodedText)) {
        throw new ProtectedEvidenceError()
      }
      return { text: decodedText }
    }
    if (
      state.info?.type !== 'directory' ||
      !this.rootTarget ||
      !fs.contains(this.rootTarget, state.target)
    ) {
      throw new Error('仅列出工作区目录')
    }
    const children = await fs.listDir(state.target, signal)
    if (children.length > MAX_DIRECTORY_ENTRIES) {
      throw new ReviewBudgetError()
    }
    return {
      entries: children
        .filter(child => !protectedPath(child.name))
        .map(child => ({ name: child.name, type: child.type, size: child.size ?? null })),
    }
  }

  private async readVerifiedEvidence(
    tool: EvidenceToolName,
    targetPath: string,
    signal: AbortSignal,
  ): Promise<{ value: unknown; fingerprint: string }> {
    const before = await this.inspectPathState(targetPath, signal)
    const value = await this.executeToolRead(tool, before, signal)
    // 读取前后双重比对路径身份，阻断并发替换导致的 TOCTOU。
    const after = await this.inspectPathState(targetPath, signal)
    if (before.identity !== after.identity) {
      throw new StaleEvidenceError()
    }
    return {
      value,
      fingerprint: sha256Json({ identity: before.identity, tool, value }),
    }
  }
}
