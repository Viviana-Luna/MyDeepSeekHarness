/**
 * `@mydsh/multimodal-helper` 公开配置、工具输入输出与服务契约定义。
 * 运行在后台 Runtime；仅承载多模态辅助元数据与接口声明，不包含密钥明文。
 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import type { RequestMessage } from '@deepseek-ai/dsh-llm'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'

/** 生图/修图辅助接口协议类型。 */
export type ImageGenerationProtocol = 'gemini-native' | 'openai-images'

/** 纯文本模型识图补盲辅助配置。 */
export interface VisionHelperConfig {
  readonly enabled: boolean
  readonly provider: string
  readonly model: string
}

/** 生图与参考图修图辅助配置。 */
export interface ImageGenerationHelperConfig {
  readonly enabled: boolean
  readonly provider: string
  readonly model: string
  readonly protocol: ImageGenerationProtocol
}

/** 多模态辅助路由完整配置快照。 */
export interface MultimodalHelperConfig {
  readonly vision: VisionHelperConfig
  readonly imageGeneration: ImageGenerationHelperConfig
}

/** `generate_image` 内部执行请求参数。 */
export interface GenerateImageRequest {
  readonly prompt: string
  readonly referenceImages?: readonly string[] | undefined
  readonly aspectRatio?: string | undefined
  readonly outputPath?: string | undefined
}

/** 持久化后的生成图片附件摘要。 */
export interface GeneratedImageArtifact {
  readonly attachmentId: string
  readonly mediaType: ImageMediaType
  readonly bytes: number
  readonly width: number
  readonly height: number
  readonly name: string
  readonly path?: string
  readonly originalDimensions?: { readonly width: number; readonly height: number }
}

/** `generate_image` 结构化结果。 */
export interface GenerateImageResult {
  readonly image: GeneratedImageArtifact
  readonly path?: string
  readonly caption?: string
  readonly markdown: string
}

/** 挂载在 Cordis `ctx.multimodalHelper` 上的多模态辅助路由服务接口。 */
export interface MultimodalHelperServiceApi {
  /** 返回当前生效的多模态辅助配置快照。 */
  getConfig(): MultimodalHelperConfig
  /** 是否已启用并配置好有效的识图补盲模型。 */
  isVisionConfigured(): boolean
  /** 是否已启用并配置好有效的生图/修图模型。 */
  isImageGenerationConfigured(): boolean
  /** 查询指定模型路由是否原生声明支持 `image` 输入模态。 */
  modelSupportsVision(provider: string, model: string, signal?: AbortSignal): Promise<boolean>
  /** 调用识图补盲模型对一张或多张附件图片生成高密度视觉分析文本（带 `attachmentId` 缓存）。 */
  analyzeImages(input: {
    readonly images: readonly ImageAttachmentRef[]
    readonly question?: string | undefined
    readonly signal?: AbortSignal | undefined
    readonly sessionId?: string | undefined
  }): Promise<string>
  /** 为纯文本主模型翻译请求消息中的图片块；不修改会话日志，仅产出本次请求投影副本。 */
  describeImagesForTextModel(
    messages: readonly RequestMessage[],
    signal?: AbortSignal,
    sessionId?: string,
  ): Promise<readonly RequestMessage[]>
  /**
   * 为纯文本主模型同步投影请求消息中的图片块为轻量句柄文本（零阻塞），
   * 引导模型按需调用 `inspect_image` 工具识图，同时保持压缩前缀与主对话一致。
   */
  formatImageHandlesForTextModel(
    messages: readonly RequestMessage[],
    options?: {
      readonly sessionId?: string | undefined
      readonly purpose?: string | undefined
    },
  ): readonly RequestMessage[]
  /** 调用配置的生图/修图模型产出图片，落盘会话附件与可选项目路径。 */
  generateImage(request: GenerateImageRequest, exec?: ToolExecution): Promise<GenerateImageResult>
  /** 立即按当前模型视觉能力与配置同步指定 Agent 的动态一级工具集合。 */
  syncAgentTools(agent: Agent): Promise<void>
  /** 同步全部活动 Agent 及二级 CLI 桥上的动态工具集合。 */
  syncAllAgents(): Promise<void>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    multimodalHelper: MultimodalHelperServiceApi
  }
}
