/**
 * `@mydsh/multimodal-helper` 主服务入口：管理多模态辅助配置（识图补盲 & 生图/修图）、
 * 原生多模态主模型 0-Token 硬隔离的动态工具挂载（`inspect_image` / `generate_image`），
 * 以及纯文本模型请求图像转译与远端生图执行。
 * 运行在后台 Runtime；在 Cordis `ctx.effect` 中追踪全部活动 Agent 并在停用时完整卸载动态工具。
 */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context, Service, type Volatile } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AttachmentStore, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { RequestMessage } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition, ToolExecution } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import {
  invokeRemoteImageGeneration,
  resolveImageProviderConnection,
  type FetchLike,
} from './provider-connection.ts'
import {
  createGenerateImageTool,
  createInspectImageTool,
  loadReferenceImages,
  persistGeneratedImageOutputPath,
  SessionImageRefCache,
  validateGeneratedImageOutputPath,
} from './tools.ts'
import type {
  GenerateImageRequest,
  GenerateImageResult,
  ImageGenerationHelperConfig,
  ImageGenerationProtocol,
  MultimodalHelperConfig,
  MultimodalHelperServiceApi,
  VisionHelperConfig,
} from './types.ts'
import {
  analyzeImagesWithVisionModel,
  describeRequestMessagesForTextModel,
  projectRequestMessagesWithImageHandles,
  VisionDescriptionCache,
} from './vision-analyzer.ts'

export type * from './types.ts'
export type { FetchLike } from './provider-connection.ts'
export { formatImageHandleForTextModel, VisionDescriptionCache } from './vision-analyzer.ts'

interface RawConfig {
  readonly vision: Volatile<VisionHelperConfig>
  readonly imageGeneration: Volatile<ImageGenerationHelperConfig>
}

interface AgentToolBinding {
  disposeInspect?: (() => void) | undefined
  disposeGenerate?: (() => void) | undefined
}

/** 可选依赖注入（供单测拦截生图 HTTP 请求或自定义识图缓存路径）。 */
export interface MultimodalHelperInternals {
  readonly fetchImpl?: FetchLike | undefined
  /** 覆盖磁盘识图缓存文件路径；传入 `null` 禁用磁盘持久化。 */
  readonly visionCachePath?: string | null | undefined
}

const DEFAULT_VISION_CONFIG: VisionHelperConfig = {
  enabled: false,
  provider: '',
  model: '',
}

const DEFAULT_IMAGE_GEN_CONFIG: ImageGenerationHelperConfig = {
  enabled: false,
  provider: '',
  model: '',
  protocol: 'gemini-native',
}

function normalizeVisionConfig(raw: Partial<VisionHelperConfig> | undefined): VisionHelperConfig {
  return {
    enabled: raw?.enabled === true,
    provider: typeof raw?.provider === 'string' ? raw.provider.trim() : '',
    model: typeof raw?.model === 'string' ? raw.model.trim() : '',
  }
}

function normalizeImageGenConfig(
  raw: Partial<ImageGenerationHelperConfig> | undefined,
): ImageGenerationHelperConfig {
  const protocol: ImageGenerationProtocol =
    raw?.protocol === 'openai-images' ? 'openai-images' : 'gemini-native'
  return {
    enabled: raw?.enabled === true,
    provider: typeof raw?.provider === 'string' ? raw.provider.trim() : '',
    model: typeof raw?.model === 'string' ? raw.model.trim() : '',
    protocol,
  }
}

function extensionForMime(mediaType: string): string {
  if (mediaType === 'image/jpeg') return 'jpg'
  if (mediaType === 'image/webp') return 'webp'
  if (mediaType === 'image/gif') return 'gif'
  return 'png'
}

/** Cordis 插件标识。 */
export const name = 'multimodal-helper'

/** 内置多模态辅助路由服务。 */
export class MultimodalHelperService extends Service implements MultimodalHelperServiceApi {
  static inject = ['llm', 'tools']

  static Config = z.object({
    vision: z
      .object({
        enabled: z.boolean().default(false),
        provider: z.string().default(''),
        model: z.string().default(''),
      })
      .default(DEFAULT_VISION_CONFIG)
      .volatile(),
    imageGeneration: z
      .object({
        enabled: z.boolean().default(false),
        provider: z.string().default(''),
        model: z.string().default(''),
        protocol: z
          .union([z.const('gemini-native'), z.const('openai-images')])
          .default('gemini-native'),
      })
      .default(DEFAULT_IMAGE_GEN_CONFIG)
      .volatile(),
  })

  private readonly cache: VisionDescriptionCache
  private readonly sessionRefs = new SessionImageRefCache()
  private readonly agentBindings = new Map<Agent, AgentToolBinding>()
  private readonly syncVersions = new WeakMap<Agent, number>()
  private readonly inspectTool: ToolDefinition
  private readonly generateTool: ToolDefinition
  private readonly fetchImpl?: FetchLike | undefined
  private disposeCliBridgeGenerate?: (() => void) | undefined
  private lastVisionKey = ''
  private disposed = false

  constructor(
    private readonly ownerContext: Context,
    private readonly pluginConfig: RawConfig,
    internals: MultimodalHelperInternals = {},
  ) {
    super(ownerContext, 'multimodalHelper')
    this.fetchImpl = internals.fetchImpl
    const cacheFilePath =
      internals.visionCachePath === null
        ? undefined
        : (internals.visionCachePath ??
          (!process.env.VITEST && process.env.MYDSH_HOME
            ? join(process.env.MYDSH_HOME, 'cache', 'vision-cache.json')
            : undefined))
    this.cache = new VisionDescriptionCache(cacheFilePath)
    const initialVision = this.getConfig().vision
    this.lastVisionKey = `${initialVision.provider}/${initialVision.model}`
    this.inspectTool = createInspectImageTool(ownerContext, this, this.sessionRefs)
    this.generateTool = createGenerateImageTool(this)
    ownerContext.inject(['settings' as never], child => {
      const settingsService = child.get('settings' as never) as
        { configure?: (presentation: { auto?: boolean }, owner: unknown) => () => void } | undefined
      if (settingsService?.configure) {
        child.effect(() => settingsService.configure!({ auto: false }, ownerContext.fiber))
      }
    })
    this.installLifecycleListeners(ownerContext)
  }

  private runSafeBackgroundSync(task: Promise<void>): void {
    void task.catch(error => {
      this.ownerContext.logger?.warn?.('多模态辅助动态工具同步失败：', error)
    })
  }

  private installLifecycleListeners(ctx: Context): void {
    ctx.effect(() => () => {
      this.disposed = true
      for (const agent of Array.from(this.agentBindings.keys())) this.disposeAgentBinding(agent)
      this.disposeCliBridgeGenerate?.()
      this.disposeCliBridgeGenerate = undefined
      this.cache.dispose()
      this.sessionRefs.clear()
    })
    const onConfigReload = () => {
      const nextVisionKey = `${this.getConfig().vision.provider}/${this.getConfig().vision.model}`
      if (nextVisionKey !== this.lastVisionKey) {
        this.lastVisionKey = nextVisionKey
        this.cache.clear()
      }
      this.runSafeBackgroundSync(this.syncAllAgents())
    }
    ctx.on('settings/document-updated' as never, onConfigReload as never)
    ctx.on('app-boot/config-reload' as never, onConfigReload as never)
    ctx.on('loader/volatile-update' as never, onConfigReload as never)
    ctx.on(
      'llm/models-updated' as never,
      (() => this.runSafeBackgroundSync(this.syncAllAgents())) as never,
    )
    ctx.on(
      'llm/adapters-updated' as never,
      (() => this.runSafeBackgroundSync(this.syncAllAgents())) as never,
    )
    ctx.on(
      'agent/created' as never,
      (({ agent }: { agent: Agent }) => {
        this.runSafeBackgroundSync(this.syncAgentTools(agent))
      }) as never,
    )
    ctx.on(
      'agent/disposed' as never,
      (({ agent }: { agent: Agent }) => {
        this.disposeAgentBinding(agent)
      }) as never,
    )
    ctx.on(
      'session/event' as never,
      ((session: { id: string }, event: { type: string }) => {
        if (event.type !== 'model/selection' && event.type !== 'request/header') return
        const agents = ctx.get('agents')
        const liveAgent = agents?.get(session.id as never)
        if (liveAgent) this.runSafeBackgroundSync(this.syncAgentTools(liveAgent))
      }) as never,
    )
    ctx.inject(['mydshCliBridge' as never], () => {
      this.syncCliBridgeMediaTool()
    })
    this.runSafeBackgroundSync(this.syncAllAgents())
  }

  getConfig(): MultimodalHelperConfig {
    return {
      vision: normalizeVisionConfig(this.pluginConfig.vision?.get?.()),
      imageGeneration: normalizeImageGenConfig(this.pluginConfig.imageGeneration?.get?.()),
    }
  }

  isVisionConfigured(): boolean {
    const { vision } = this.getConfig()
    return vision.enabled && vision.provider.length > 0 && vision.model.length > 0
  }

  isImageGenerationConfigured(): boolean {
    const { imageGeneration } = this.getConfig()
    return (
      imageGeneration.enabled &&
      imageGeneration.provider.length > 0 &&
      imageGeneration.model.length > 0
    )
  }

  async modelSupportsVision(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    try {
      const info = await this.ctx.llm.resolveModelInfo(provider, model, signal)
      return info.inputModalities?.includes('image') === true
    } catch {
      return false
    }
  }

  private async isExplicitlyTextOnlyModel(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    try {
      const info = await this.ctx.llm.resolveModelInfo(provider, model, signal)
      return info.inputModalities !== undefined && !info.inputModalities.includes('image')
    } catch {
      return false
    }
  }

  analyzeImages(input: {
    readonly images: readonly ImageAttachmentRef[]
    readonly question?: string | undefined
    readonly signal?: AbortSignal | undefined
    readonly sessionId?: string | undefined
  }): Promise<string> {
    this.sessionRefs.remember(input.sessionId, input.images)
    return analyzeImagesWithVisionModel({
      ctx: this.ctx,
      vision: this.getConfig().vision,
      cache: this.cache,
      images: input.images,
      question: input.question,
      signal: input.signal,
      sessionId: input.sessionId,
    })
  }

  describeImagesForTextModel(
    messages: readonly RequestMessage[],
    signal?: AbortSignal,
    sessionId?: string,
  ): Promise<readonly RequestMessage[]> {
    this.rememberMessageImageRefs(messages, sessionId)
    return describeRequestMessagesForTextModel({
      ctx: this.ctx,
      vision: this.getConfig().vision,
      cache: this.cache,
      messages,
      signal,
      sessionId,
    })
  }

  formatImageHandlesForTextModel(
    messages: readonly RequestMessage[],
    options?: {
      readonly sessionId?: string | undefined
      readonly purpose?: string | undefined
    },
  ): readonly RequestMessage[] {
    this.rememberMessageImageRefs(messages, options?.sessionId)
    return projectRequestMessagesWithImageHandles(messages)
  }

  /** 将内存中的识图缓存立即刷入磁盘（主要供关闭收口与自动化测试调用）。 */
  flushVisionCache(): Promise<void> {
    return this.cache.flush()
  }

  private rememberMessageImageRefs(messages: readonly RequestMessage[], sessionId?: string): void {
    if (!sessionId) return
    const refs: ImageAttachmentRef[] = []
    for (const message of messages) {
      for (const block of message.content) {
        if (block.type === 'image') refs.push(block.attachment)
      }
    }
    this.sessionRefs.remember(sessionId, refs)
  }

  async generateImage(
    request: GenerateImageRequest,
    exec?: ToolExecution,
  ): Promise<GenerateImageResult> {
    const { imageGeneration } = this.getConfig()
    if (!this.isImageGenerationConfigured()) {
      throw new Error('生图/修图辅助未启用，请先在「设置 → 模型」中配置')
    }
    const attachments = this.ctx.get('attachments') as AttachmentStore | undefined
    if (!attachments) throw new Error('当前运行时未挂载附件服务，无法保存生成的图片')
    // 先校验输出路径与沙箱可写性，避免调用远端计费生图接口后再因越界或只读拒绝落盘。
    await validateGeneratedImageOutputPath({
      ctx: this.ctx,
      exec,
      outputPath: request.outputPath,
    })
    const references =
      request.referenceImages && request.referenceImages.length > 0
        ? await loadReferenceImages(this.ctx, request.referenceImages, exec, this.sessionRefs)
        : []
    const connection = await resolveImageProviderConnection(
      this.ctx,
      imageGeneration.provider,
      imageGeneration.protocol,
    )
    const raw = await invokeRemoteImageGeneration({
      protocol: imageGeneration.protocol,
      connection,
      model: imageGeneration.model,
      prompt: request.prompt,
      references,
      aspectRatio: request.aspectRatio,
      signal: exec?.signal,
      fetchImpl: this.fetchImpl,
    })
    const ext = extensionForMime(raw.mediaType)
    const fileName = `generated-${randomUUID().slice(0, 8)}.${ext}`
    const saved = await attachments.saveImage({
      data: raw.data,
      mediaType: raw.mediaType,
      name: fileName,
    })
    this.sessionRefs.remember(exec?.agent?.id ? String(exec.agent.id) : undefined, [saved])
    const writtenPath = await persistGeneratedImageOutputPath({
      ctx: this.ctx,
      exec,
      outputPath: request.outputPath,
      data: raw.data,
      description: request.prompt.slice(0, 120),
    })
    const markdown = writtenPath
      ? `![${saved.name ?? fileName}](${pathToFileURL(writtenPath).toString()})`
      : `![${saved.name ?? fileName}](attachment://${String(saved.attachmentId)})`
    return {
      image: {
        attachmentId: String(saved.attachmentId),
        mediaType: saved.mediaType,
        bytes: saved.bytes,
        width: saved.width,
        height: saved.height,
        name: saved.name ?? fileName,
        ...(writtenPath ? { path: writtenPath } : {}),
        ...(saved.originalDimensions ? { originalDimensions: saved.originalDimensions } : {}),
      },
      ...(writtenPath ? { path: writtenPath } : {}),
      ...(raw.caption ? { caption: raw.caption } : {}),
      markdown,
    }
  }

  private resolveAgentRoute(
    agent: Agent,
  ): { readonly provider: string; readonly model: string } | null {
    const selected = agent.model?.current?.()
    if (selected?.provider && selected?.model) {
      return { provider: selected.provider, model: selected.model }
    }
    const header = agent.session.requestHeader?.()?.config
    if (header?.provider && header?.model) {
      return { provider: header.provider, model: header.model }
    }
    if (agent.options?.provider && agent.options?.model) {
      return { provider: agent.options.provider, model: agent.options.model }
    }
    return null
  }

  async syncAgentTools(agent: Agent): Promise<void> {
    if (this.disposed) return
    const version = (this.syncVersions.get(agent) ?? 0) + 1
    this.syncVersions.set(agent, version)
    let wantInspect = false
    if (this.isVisionConfigured()) {
      const route = this.resolveAgentRoute(agent)
      if (route) {
        // 硬隔离铁律：仅在明确声明不含 image 模态的纯文本主模型上挂载 inspect_image，
        // 模态未知或适配器尚未就绪时保持 0 字节 / 0 Token 增量。
        wantInspect = await this.isExplicitlyTextOnlyModel(route.provider, route.model)
      }
    }
    if (this.disposed || this.syncVersions.get(agent) !== version) return
    const agents = this.ownerContext.get('agents')
    if (agents && typeof agents.get === 'function' && agents.get(agent.id) !== agent) return
    const wantGenerate = this.isImageGenerationConfigured()
    const binding = this.agentBindings.get(agent) ?? {}
    if (wantInspect && !binding.disposeInspect) {
      binding.disposeInspect = agent.ctx.tools.register(this.inspectTool)
    } else if (!wantInspect && binding.disposeInspect) {
      binding.disposeInspect()
      binding.disposeInspect = undefined
    }
    if (wantGenerate && !binding.disposeGenerate) {
      binding.disposeGenerate = agent.ctx.tools.register(this.generateTool)
    } else if (!wantGenerate && binding.disposeGenerate) {
      binding.disposeGenerate()
      binding.disposeGenerate = undefined
    }
    if (binding.disposeInspect || binding.disposeGenerate) {
      this.agentBindings.set(agent, binding)
    } else {
      this.agentBindings.delete(agent)
    }
  }

  async syncAllAgents(): Promise<void> {
    if (this.disposed) return
    this.syncCliBridgeMediaTool()
    const agents = this.ownerContext.get('agents')
    if (!agents || typeof agents.list !== 'function') return
    await Promise.all(agents.list().map(agent => this.syncAgentTools(agent)))
  }

  private syncCliBridgeMediaTool(): void {
    const bridge = this.ownerContext.get('mydshCliBridge' as never) as
      { registerTool?: (definition: ToolDefinition) => () => void } | undefined
    if (!bridge?.registerTool) return
    if (!this.disposed && this.isImageGenerationConfigured()) {
      this.disposeCliBridgeGenerate ??= bridge.registerTool(this.generateTool)
    } else if (this.disposeCliBridgeGenerate) {
      this.disposeCliBridgeGenerate()
      this.disposeCliBridgeGenerate = undefined
    }
  }

  private disposeAgentBinding(agent: Agent): void {
    this.syncVersions.set(agent, (this.syncVersions.get(agent) ?? 0) + 1)
    const binding = this.agentBindings.get(agent)
    if (!binding) return
    binding.disposeInspect?.()
    binding.disposeGenerate?.()
    this.agentBindings.delete(agent)
  }
}

/** 默认导出多模态辅助路由 Cordis 服务类。 */
export default MultimodalHelperService
