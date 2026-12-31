/**
 * 动态多模态一级工具定义：`inspect_image`（仅对纯文本主模型按需挂载）与 `generate_image`（仅在启用生图辅助时挂载）。
 * 运行在后台 Runtime；读写均优先经 `ctx.fs` 与 `ctx.sandboxPolicy` 受沙箱与私有目录隔离保护，
 * 并通过会话级附件元数据索引避免生产态 `ATTACHMENT_CORRUPT` 与跨会话探测。
 */
import { open, realpath, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import {
  AttachmentId,
  type AttachmentStore,
  type ImageAttachmentRef,
  type ImageMediaType,
} from '@deepseek-ai/dsh-attachment'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import {
  defineTool,
  ToolArgsError,
  ToolContextUnavailableError,
  type ToolDefinition,
  type ToolExecution,
} from '@deepseek-ai/dsh-tools'
import type { ReferenceImageBytes } from './provider-connection.ts'
import type {
  GeneratedImageArtifact,
  GenerateImageResult,
  MultimodalHelperServiceApi,
} from './types.ts'

const SHA256_ATTACHMENT_PATTERN = /^sha256:[a-f0-9]{64}$/u
const DEFAULT_MAX_IMAGE_BYTES = 16 * 1024 * 1024
const MAX_TRACKED_SESSIONS = 64
const MAX_REFS_PER_SESSION = 128

interface RuntimeFsLike {
  resolve(
    path: string,
    options?: { cwd?: string },
  ): Promise<{
    readonly targetKey: string
    readonly displayPath: string
  }>
  stat(
    target: { readonly targetKey: string; readonly displayPath: string },
    signal?: AbortSignal,
  ): Promise<{ readonly type: string; readonly size?: number }>
  readBytes(
    target: { readonly targetKey: string; readonly displayPath: string },
    signal?: AbortSignal,
    maxBytes?: number,
  ): Promise<Uint8Array>
  writeBytes(
    target: { readonly targetKey: string; readonly displayPath: string },
    data: Uint8Array,
    expected?: unknown,
    signal?: AbortSignal,
    sandboxPolicy?: unknown,
  ): Promise<unknown>
  processPath?(target: { readonly targetKey: string; readonly displayPath: string }): string
}

interface RuntimeSandboxPolicyLike {
  resolve(agent?: unknown): {
    readonly mode: string
    readonly workspaceRoot?: string
    readonly additionalWritableRoots?: readonly string[]
  }
}

/** 会话级图片附件元数据索引：记录经视觉辅助或生图触达的附件完整元信息，供追问与参考图修图安全反查。 */
export class SessionImageRefCache {
  private readonly bySession = new Map<string, Map<string, ImageAttachmentRef>>()

  /** 登记某会话内已知的图片附件元数据。 */
  remember(sessionId: string | undefined, refs: readonly ImageAttachmentRef[]): void {
    if (!sessionId || refs.length === 0) return
    let bucket = this.bySession.get(sessionId)
    if (!bucket) {
      bucket = new Map()
      this.bySession.set(sessionId, bucket)
      while (this.bySession.size > MAX_TRACKED_SESSIONS) {
        const oldest = this.bySession.keys().next().value
        if (oldest === undefined) break
        this.bySession.delete(oldest)
      }
    } else {
      this.bySession.delete(sessionId)
      this.bySession.set(sessionId, bucket)
    }
    for (const ref of refs) {
      const id = String(ref.attachmentId)
      if (bucket.has(id)) bucket.delete(id)
      bucket.set(id, ref)
      while (bucket.size > MAX_REFS_PER_SESSION) {
        const oldestRef = bucket.keys().next().value
        if (oldestRef === undefined) break
        bucket.delete(oldestRef)
      }
    }
  }

  /** 查询指定会话内已登记的附件元数据。 */
  lookup(sessionId: string | undefined, attachmentId: string): ImageAttachmentRef | undefined {
    if (!sessionId) return undefined
    return this.bySession.get(sessionId)?.get(attachmentId)
  }

  /** 清空全部缓存。 */
  clear(): void {
    this.bySession.clear()
  }
}

/** 根据严格魔数字节识别受支持的 PNG / JPEG / WebP / GIF 格式（绝不盲信扩展名）。 */
export function sniffImageMagicMime(data: Uint8Array): ImageMediaType | undefined {
  if (
    data.byteLength >= 8 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47 &&
    data[4] === 0x0d &&
    data[5] === 0x0a &&
    data[6] === 0x1a &&
    data[7] === 0x0a
  ) {
    return 'image/png'
  }
  if (data.byteLength >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return 'image/jpeg'
  }
  if (
    data.byteLength >= 12 &&
    data[0] === 0x52 &&
    data[1] === 0x49 &&
    data[2] === 0x46 &&
    data[3] === 0x46 &&
    data[8] === 0x57 &&
    data[9] === 0x45 &&
    data[10] === 0x42 &&
    data[11] === 0x50
  ) {
    return 'image/webp'
  }
  if (
    data.byteLength >= 6 &&
    data[0] === 0x47 &&
    data[1] === 0x49 &&
    data[2] === 0x46 &&
    data[3] === 0x38 &&
    (data[4] === 0x37 || data[4] === 0x39) &&
    data[5] === 0x61
  ) {
    return 'image/gif'
  }
  return undefined
}

function extractEventContentBlocks(data: Record<string, unknown>): unknown[] | undefined {
  if (Array.isArray(data.content)) return data.content
  if (data.message && typeof data.message === 'object') {
    const messageContent = (data.message as Record<string, unknown>).content
    if (Array.isArray(messageContent)) return messageContent
  }
  return undefined
}

function findAttachmentInSession(
  exec: ToolExecution | undefined,
  attachmentId: string,
  sessionRefs?: SessionImageRefCache,
): ImageAttachmentRef | undefined {
  const sessionId = exec?.agent?.id ? String(exec.agent.id) : undefined
  const cached = sessionRefs?.lookup(sessionId, attachmentId)
  if (cached) return cached
  const session = exec?.agent?.session
  if (!session || typeof session.snapshotEvents !== 'function') return undefined
  const events = session.snapshotEvents()
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (!event || !event.data || typeof event.data !== 'object') continue
    const content = extractEventContentBlocks(event.data as Record<string, unknown>)
    if (!content) continue
    for (const block of content) {
      if (!block || typeof block !== 'object') continue
      const candidate = block as { type?: unknown; attachment?: ImageAttachmentRef }
      if (candidate.type === 'image' && candidate.attachment?.attachmentId === attachmentId) {
        return candidate.attachment
      }
    }
  }
  return undefined
}

function normalizePathForCompare(value: string): string {
  const normalized = resolve(value)
  return process.platform === 'win32' || process.platform === 'darwin'
    ? normalized.toLowerCase()
    : normalized
}

function isStrictlyInsideRoot(rootDir: string, candidatePath: string): boolean {
  const rel = relative(normalizePathForCompare(rootDir), normalizePathForCompare(candidatePath))
  return rel !== '' && !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)
}

async function resolveDeepestCanonicalPath(targetPath: string): Promise<string> {
  const normalized = resolve(targetPath)
  const trailing: string[] = []
  let cursor = normalized
  while (true) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- 向上回溯首个已存在祖先以抵御符号链接逃逸。
      const canonicalAncestor = await realpath(cursor)
      return trailing.length > 0
        ? resolve(canonicalAncestor, ...trailing.toReversed())
        : canonicalAncestor
    } catch {
      const parent = dirname(cursor)
      if (parent === cursor) return normalized
      trailing.push(basename(cursor))
      cursor = parent
    }
  }
}

async function readFallbackLocalImageBounded(
  fullPath: string,
  maxBytes: number,
): Promise<Uint8Array> {
  const handle = await open(fullPath, 'r')
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size <= 0 || info.size > maxBytes) {
      throw new ToolArgsError([
        `图片文件必须是 ${String(Math.round(maxBytes / (1024 * 1024)))} MiB 以内的非空普通文件`,
      ])
    }
    const buf = Buffer.allocUnsafe(Math.min(info.size + 1, maxBytes + 1))
    let offset = 0
    while (offset < buf.byteLength) {
      // oxlint-disable-next-line no-await-in-loop -- 按打开句柄有界读取，避免大文件或管道挂起。
      const { bytesRead } = await handle.read(buf, offset, buf.byteLength - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    if (offset <= 0 || offset > maxBytes) {
      throw new ToolArgsError(['图片文件体积超过安全上限'])
    }
    return new Uint8Array(buf.subarray(0, offset))
  } finally {
    await handle.close()
  }
}

async function readLocalImageBytes(
  ctx: Context,
  rawPath: string,
  exec: ToolExecution | undefined,
  byteCap: number,
): Promise<{ readonly data: Uint8Array; readonly displayPath: string }> {
  const cwd = exec?.agent?.session.header.cwd
  const runtimeFs = ctx.get('fs' as never) as RuntimeFsLike | undefined
  if (runtimeFs) {
    const target = await runtimeFs.resolve(rawPath, cwd ? { cwd } : undefined)
    const info = await runtimeFs.stat(target, exec?.signal)
    if (info.type !== 'file') {
      throw new ToolArgsError([`路径「${rawPath}」不是普通图片文件`])
    }
    const data = await runtimeFs.readBytes(target, exec?.signal, byteCap)
    return { data, displayPath: target.displayPath }
  }
  const fullPath = isAbsolute(rawPath) ? resolve(rawPath) : resolve(cwd ?? process.cwd(), rawPath)
  const data = await readFallbackLocalImageBounded(fullPath, byteCap)
  return { data, displayPath: fullPath }
}

async function resolveInputImageBytes(input: {
  readonly ctx: Context
  readonly rawRef: string
  readonly exec: ToolExecution | undefined
  readonly sessionRefs?: SessionImageRefCache | undefined
}): Promise<{ readonly ref: ImageAttachmentRef; readonly bytes: ReferenceImageBytes }> {
  const { ctx, rawRef, exec, sessionRefs } = input
  const trimmed = rawRef.trim()
  if (!trimmed) throw new ToolArgsError(['图片引用不能为空'])
  const attachments = ctx.get('attachments') as AttachmentStore | undefined
  if (!attachments) throw new ToolContextUnavailableError('当前运行时未挂载附件服务，无法读取图片')

  if (SHA256_ATTACHMENT_PATTERN.test(trimmed)) {
    const existing = findAttachmentInSession(exec, trimmed, sessionRefs)
    if (!existing) {
      throw new ToolArgsError([
        `当前会话中未找到图片附件「${trimmed}」，请改传本轮已读取的图片引用或本地文件路径`,
      ])
    }
    const stored = await attachments.readImage(existing, exec?.signal)
    return {
      ref: existing,
      bytes: {
        name: existing.name ?? 'attachment.png',
        mediaType: existing.mediaType,
        data: stored.data,
      },
    }
  }

  const byteCap = Math.min(
    attachments.imageLimits?.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES,
    attachments.imageLimits?.maxMessageImageBytes ?? DEFAULT_MAX_IMAGE_BYTES,
  )
  const { data: rawBytes, displayPath } = await readLocalImageBytes(ctx, trimmed, exec, byteCap)
  const mediaType = sniffImageMagicMime(rawBytes)
  if (!mediaType) {
    throw new ToolArgsError([`文件「${trimmed}」不是受支持的 PNG/JPEG/WebP/GIF 图片`])
  }
  const saved = await attachments.saveImage({
    data: rawBytes,
    mediaType,
    name: basename(displayPath),
  })
  sessionRefs?.remember(exec?.agent?.id ? String(exec.agent.id) : undefined, [saved])
  return {
    ref: saved,
    bytes: {
      name: saved.name ?? basename(displayPath),
      mediaType: saved.mediaType,
      data: rawBytes,
    },
  }
}

/** 供 `MultimodalHelperService` 复用的参考图字节加载辅助。 */
export async function loadReferenceImages(
  ctx: Context,
  rawRefs: readonly string[],
  exec?: ToolExecution,
  sessionRefs?: SessionImageRefCache,
): Promise<ReferenceImageBytes[]> {
  const results: ReferenceImageBytes[] = []
  for (const item of rawRefs) {
    // oxlint-disable-next-line no-await-in-loop -- 保持参考图顺序与调用参数一致。
    const loaded = await resolveInputImageBytes({ ctx, rawRef: item, exec, sessionRefs })
    results.push(loaded.bytes)
  }
  return results
}

/** 在调用远端计费生图接口前预检 `output_path` 的沙箱可写性与工作区边界，避免先扣费后拒写。 */
export async function validateGeneratedImageOutputPath(input: {
  readonly ctx: Context
  readonly exec?: ToolExecution | undefined
  readonly outputPath?: string | undefined
}): Promise<void> {
  const { ctx, exec, outputPath } = input
  if (!outputPath?.trim()) return
  const trimmed = outputPath.trim()
  const cwd = exec?.agent?.session.header.cwd
  const sandbox = ctx.get('sandboxPolicy' as never) as RuntimeSandboxPolicyLike | undefined
  const policy = sandbox?.resolve(exec?.agent)
  if (policy?.mode === 'read-only') {
    throw new ToolArgsError(['当前会话处于只读沙箱模式，不允许通过 output_path 写入工作区文件'])
  }
  const runtimeFs = ctx.get('fs' as never) as RuntimeFsLike | undefined
  if (runtimeFs) {
    if (!cwd && !isAbsolute(trimmed)) {
      throw new ToolArgsError(['缺少当前项目目录，无法解析相对 output_path'])
    }
    const target = await runtimeFs.resolve(trimmed, cwd ? { cwd } : undefined)
    if (policy?.mode !== 'danger-full-access') {
      const roots = [
        ...(policy?.workspaceRoot ? [policy.workspaceRoot] : []),
        ...(policy?.additionalWritableRoots ?? []),
        ...(cwd ? [cwd] : []),
      ]
      if (roots.length === 0) {
        throw new ToolArgsError(['缺少受控工作区根目录，拒绝写入 output_path'])
      }
      const canonicalRoots = await Promise.all(roots.map(item => resolveDeepestCanonicalPath(item)))
      const canonicalTarget = await resolveDeepestCanonicalPath(target.targetKey)
      if (!canonicalRoots.some(root => isStrictlyInsideRoot(root, canonicalTarget))) {
        throw new ToolArgsError([`output_path 必须位于当前项目目录内：${outputPath}`])
      }
    }
    return
  }
  if (!cwd) {
    throw new ToolArgsError(['缺少当前项目目录，拒绝写入 output_path'])
  }
  const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(cwd, trimmed)
  const canonicalRoot = await resolveDeepestCanonicalPath(cwd)
  const canonicalTarget = await resolveDeepestCanonicalPath(candidate)
  if (!isStrictlyInsideRoot(canonicalRoot, canonicalTarget)) {
    throw new ToolArgsError([`output_path 必须位于当前项目目录内：${outputPath}`])
  }
}

/** 将生成的图片经 `ctx.fs` 与沙箱策略写入当前项目内路径并发出 `deliverables/presented` 交付事件。 */
export async function persistGeneratedImageOutputPath(input: {
  readonly ctx: Context
  readonly exec?: ToolExecution | undefined
  readonly outputPath?: string | undefined
  readonly data: Uint8Array
  readonly description?: string | undefined
}): Promise<string | undefined> {
  const { ctx, exec, outputPath, data, description } = input
  if (!outputPath?.trim()) return undefined
  await validateGeneratedImageOutputPath({ ctx, exec, outputPath })
  const trimmed = outputPath.trim()
  const cwd = exec?.agent?.session.header.cwd
  const runtimeFs = ctx.get('fs' as never) as RuntimeFsLike | undefined
  const sandbox = ctx.get('sandboxPolicy' as never) as RuntimeSandboxPolicyLike | undefined
  let writtenPath: string
  if (runtimeFs) {
    const target = await runtimeFs.resolve(trimmed, cwd ? { cwd } : undefined)
    const policy = sandbox?.resolve(exec?.agent)
    await runtimeFs.writeBytes(target, data, undefined, exec?.signal, policy)
    writtenPath = runtimeFs.processPath ? runtimeFs.processPath(target) : target.targetKey
  } else {
    if (!cwd) throw new ToolArgsError(['缺少当前项目目录，拒绝写入 output_path'])
    const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(cwd, trimmed)
    const canonicalRoot = await resolveDeepestCanonicalPath(cwd)
    const canonicalTarget = await resolveDeepestCanonicalPath(candidate)
    if (!isStrictlyInsideRoot(canonicalRoot, canonicalTarget)) {
      throw new ToolArgsError([`output_path 必须位于当前项目目录内：${outputPath}`])
    }
    const existing = await stat(canonicalTarget).catch(() => null)
    if (existing?.isDirectory()) {
      throw new ToolArgsError([`output_path 不能指向已有目录：${outputPath}`])
    }
    await writeFile(canonicalTarget, data)
    writtenPath = canonicalTarget
  }
  const session = exec?.agent?.session
  const agents = ctx.get('agents')
  if (
    session &&
    agents &&
    typeof session.append === 'function' &&
    typeof session.snapshotEvents === 'function'
  ) {
    const boundary = agents.turnBoundaryOf(session)
    if (boundary.openTurnStartSeq !== null) {
      ;(session.append as (type: string, data: unknown) => unknown)('deliverables/presented', {
        turn: boundary.lastTurn,
        callId: exec.callId,
        files: [{ path: writtenPath, ...(description ? { description } : {}) }],
      })
    }
  }
  return writtenPath
}

/** 构造动态挂载给纯文本主模型的 `inspect_image` 工具定义。 */
export function createInspectImageTool(
  ctx: Context,
  service: MultimodalHelperServiceApi,
  sessionRefs?: SessionImageRefCache,
): ToolDefinition {
  return defineTool({
    name: 'inspect_image',
    description:
      '查看图片内容的核心工具。当前主模型不支持原生看图，当消息或工具输出中出现「附带图片 ... | attachmentId=sha256:...」句柄，或需要核查本地图片文件细节、OCR 文字与报错截图时，请直接调用此工具并传入 attachmentId（或本地路径）与具体问题；支持一次传入 1～4 张图片。',
    parameters: {
      images: {
        type: 'array',
        required: true,
        description:
          '要检查的图片列表（每项为聊天附件 attachmentId 如 "sha256:..." 或本地图片路径），最多 4 张。',
        items: { type: 'string' },
      },
      question: {
        type: 'string',
        required: true,
        description: '需要视觉模型重点核查的具体问题。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          analysis: { type: 'string', required: true },
          attachmentIds: { type: 'array', items: { type: 'string' }, required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.analysis }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if (!service.isVisionConfigured()) {
        throw new ToolContextUnavailableError('视觉识图辅助当前未启用或未配置模型')
      }
      if (!Array.isArray(args.images) || args.images.length === 0 || args.images.length > 4) {
        throw new ToolArgsError(['images 必须提供 1 到 4 张图片引用'])
      }
      if (typeof args.question !== 'string' || !args.question.trim()) {
        throw new ToolArgsError(['question 不能为空'])
      }
      const refs: ImageAttachmentRef[] = []
      for (const raw of args.images) {
        // oxlint-disable-next-line no-await-in-loop -- 保持图片顺序与入参一致。
        const loaded = await resolveInputImageBytes({ ctx, rawRef: raw, exec, sessionRefs })
        refs.push(loaded.ref)
      }
      const analysis = await service.analyzeImages({
        images: refs,
        question: args.question.trim(),
        signal: exec.signal,
        ...(exec.agent?.id ? { sessionId: String(exec.agent.id) } : {}),
      })
      return {
        analysis,
        attachmentIds: refs.map(item => String(item.attachmentId)),
      }
    },
  })
}

const GENERATED_IMAGE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: true,
  properties: {
    attachmentId: { type: 'string', required: true },
    mediaType: {
      type: 'string',
      enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
      required: true,
    },
    bytes: { type: 'integer', required: true },
    width: { type: 'integer', required: true },
    height: { type: 'integer', required: true },
    name: { type: 'string', required: true },
    path: { type: 'string' },
    originalDimensions: {
      type: 'object',
      additionalProperties: false,
      properties: {
        width: { type: 'integer', required: true },
        height: { type: 'integer', required: true },
      },
    },
  },
} as const

function renderGenerateImageOutput(value: GenerateImageResult): ContentBlock[] {
  const lines = [
    `已生成图片「${value.image.name}」（${String(value.image.width)}x${String(value.image.height)}px，attachmentId=${value.image.attachmentId}）。`,
  ]
  if (value.path) lines.push(`文件路径：${value.path}`)
  if (value.caption) lines.push(`模型说明：${value.caption}`)
  lines.push(value.markdown)
  const artifact: GeneratedImageArtifact = value.image
  return [
    { type: 'text', text: lines.join('\n') },
    {
      type: 'image',
      attachment: {
        attachmentId: AttachmentId(artifact.attachmentId),
        mediaType: artifact.mediaType,
        bytes: artifact.bytes,
        width: artifact.width,
        height: artifact.height,
        name: artifact.name,
        ...(artifact.originalDimensions ? { originalDimensions: artifact.originalDimensions } : {}),
      },
    },
  ]
}

/** 构造按需挂载的 `generate_image` 生图与参考图修图工具定义。 */
export function createGenerateImageTool(service: MultimodalHelperServiceApi): ToolDefinition {
  return defineTool({
    name: 'generate_image',
    description:
      '使用配置的多模态生图/修图模型生成新图片，或基于 1～4 张参考图（本地路径或聊天附件 attachmentId）进行局部修改与风格微调。',
    parameters: {
      prompt: {
        type: 'string',
        required: true,
        description: '详细的中文或英文生图/修图提示词。',
      },
      reference_images: {
        type: 'array',
        description:
          '可选参考图列表（每项为本地图片路径或聊天附件 attachmentId），传入后进入修图/改图模式。',
        items: { type: 'string' },
      },
      aspect_ratio: {
        type: 'string',
        description: '可选画幅比例，如 "1:1"、"16:9"、"9:16"、"4:3"、"3:4"。',
      },
      output_path: {
        type: 'string',
        description:
          '可选保存路径（相对于当前项目目录），传入后同时落盘到工作区并标记为本轮交付文件。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          image: GENERATED_IMAGE_SCHEMA,
          path: { type: 'string' },
          caption: { type: 'string' },
          markdown: { type: 'string', required: true },
        },
      },
      render: (_args, value) => renderGenerateImageOutput(value as GenerateImageResult),
    },
    async execute(args, exec) {
      if (!service.isImageGenerationConfigured()) {
        throw new ToolContextUnavailableError('生图/修图辅助当前未启用或未配置模型')
      }
      if (typeof args.prompt !== 'string' || !args.prompt.trim()) {
        throw new ToolArgsError(['prompt 不能为空'])
      }
      if (args.reference_images !== undefined && args.reference_images.length > 4) {
        throw new ToolArgsError(['reference_images 最多支持 4 张参考图'])
      }
      return service.generateImage(
        {
          prompt: args.prompt.trim(),
          referenceImages: args.reference_images,
          aspectRatio: args.aspect_ratio,
          outputPath: args.output_path,
        },
        exec,
      )
    },
  })
}
