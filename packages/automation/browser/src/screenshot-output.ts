/**
 * 浏览器多模态截图输出管理：核验模型图像输入模态（或识图辅助路由）、持久化截图至 `ctx.attachments`，
 * 并渲染标准 `{ type: 'image', attachment }` 或识图文本块，避免 base64 膨胀会话日志。
 * 运行在后台 Runtime，不持有文件描述符。
 */
import type { Context } from '@deepseek-ai/cordis'
import { AttachmentId, type AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type LlmRuntime from '@deepseek-ai/dsh-llm'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { sanitizeUntrustedWebText, sanitizeWebUrlForOutput } from './policy.ts'

/** 持久化至 `ctx.attachments` 的截图元数据引用。 */
export interface StoredScreenshotImage {
  readonly attachmentId: string
  readonly mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
  readonly bytes: number
  readonly width: number
  readonly height: number
  readonly name?: string
  readonly originalDimensions?: { readonly width: number; readonly height: number }
}

/** `browser_screenshot` 工具返回的结构化数据载荷。 */
export interface BrowserScreenshotToolValue {
  readonly target: 'embedded' | 'external'
  readonly tab_id: string
  readonly url: string
  readonly title: string
  readonly viewport_width: number
  readonly viewport_height: number
  readonly image: StoredScreenshotImage
  readonly vision_analysis?: string
}

/** `browser_screenshot` 的结构化输出 Schema 定义。 */
export const BROWSER_SCREENSHOT_OUTPUT_SCHEMA = {
  type: 'object' as const,
  additionalProperties: false,
  properties: {
    target: { type: 'string' as const, enum: ['embedded', 'external'], required: true },
    tab_id: { type: 'string' as const, required: true },
    url: { type: 'string' as const, required: true },
    title: { type: 'string' as const, required: true },
    viewport_width: { type: 'integer' as const, required: true },
    viewport_height: { type: 'integer' as const, required: true },
    vision_analysis: { type: 'string' as const },
    image: {
      type: 'object' as const,
      additionalProperties: false,
      required: true,
      properties: {
        attachmentId: { type: 'string' as const, required: true },
        mediaType: {
          type: 'string' as const,
          enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
          required: true,
        },
        bytes: { type: 'integer' as const, required: true },
        width: { type: 'integer' as const, required: true },
        height: { type: 'integer' as const, required: true },
        name: { type: 'string' as const },
        originalDimensions: {
          type: 'object' as const,
          additionalProperties: false,
          properties: {
            width: { type: 'integer' as const, required: true },
            height: { type: 'integer' as const, required: true },
          },
        },
      },
    },
  },
} as const

interface MultimodalVisionHelperView {
  isVisionConfigured?: () => boolean
  analyzeImages?: (input: {
    readonly images: readonly {
      readonly attachmentId: ReturnType<typeof AttachmentId>
      readonly mediaType: StoredScreenshotImage['mediaType']
      readonly bytes: number
      readonly width: number
      readonly height: number
      readonly name?: string
    }[]
    readonly signal?: AbortSignal
    readonly sessionId?: string
  }) => Promise<string>
}

const ACP_BRIDGE_AGENT_MARKER = Symbol.for('mydsh.acpBridgeAgent')

function isAcpBridgeAgent(agent: ToolRunContext['agent']): boolean {
  if (!agent) return false
  return (agent as unknown as Record<PropertyKey, unknown>)[ACP_BRIDGE_AGENT_MARKER] === true
}

function getOptionalVisionHelper(ctx: Context): MultimodalVisionHelperView | undefined {
  return ctx.get('multimodalHelper' as never) as MultimodalVisionHelperView | undefined
}

function toImageAttachment(image: StoredScreenshotImage) {
  return {
    attachmentId: AttachmentId(image.attachmentId),
    mediaType: image.mediaType,
    bytes: image.bytes,
    width: image.width,
    height: image.height,
    ...(image.name ? { name: image.name } : {}),
    ...(image.originalDimensions ? { originalDimensions: image.originalDimensions } : {}),
  }
}

/**
 * 确认当前运行时已挂载附件存储服务，避免截图完成后才因附件服务缺失而失败。
 * @throws 未挂载 `attachments` 服务时抛出中文错误。
 */
export function assertAttachmentsAvailableForBrowser(ctx: Context): AttachmentStore {
  const attachments = ctx.get('attachments') as AttachmentStore | undefined
  if (!attachments) {
    throw new Error('当前运行时未挂载附件服务，无法返回多模态截图，请改用 browser_snapshot')
  }
  return attachments
}

/**
 * 校验当前会话路由的模型是否支持 `image` 输入；若为纯文本模型但已配置识图辅助则返回 `'vision-helper'`。
 * @throws 无法解析模型信息或模型不支持视觉且未启用识图辅助时抛出错误。
 */
export async function assertVisionModelForBrowser(
  ctx: Context,
  exec: ToolRunContext,
): Promise<'native' | 'vision-helper'> {
  // 外部 ACP 代理不经宿主 llm 注册表路由，截图经 MCP 图片块直接回传外部多模态引擎。
  if (isAcpBridgeAgent(exec.agent)) return 'native'
  const headerConfig = exec.agent?.session.requestHeader?.()?.config
  const provider = headerConfig?.provider ?? exec.agent?.options.provider
  const model = headerConfig?.model ?? exec.agent?.options.model
  const llm = ctx.get('llm') as LlmRuntime | undefined
  if (!provider || !model || !llm) {
    throw new Error(
      'MODEL_VISION_UNAVAILABLE：无法解析当前模型视觉能力，请改用 browser_snapshot 读取页面结构',
    )
  }
  const modelInfo = await llm.resolveModelInfo(provider, model, exec.signal)
  if (modelInfo.inputModalities?.includes('image')) return 'native'
  if (getOptionalVisionHelper(ctx)?.isVisionConfigured?.()) return 'vision-helper'
  throw new Error(
    `MODEL_NO_VISION：当前模型「${model}」不支持图片输入，请优先使用 browser_snapshot 读取页面交互树，或切换到支持视觉的模型后再截图`,
  )
}

/** 调用可选识图辅助服务解析已落盘的浏览器截图并返回文本描述。 */
export async function analyzeBrowserScreenshotWithHelper(
  ctx: Context,
  image: StoredScreenshotImage,
  signal?: AbortSignal,
  sessionId?: string,
): Promise<string | undefined> {
  const helper = getOptionalVisionHelper(ctx)
  if (!helper?.analyzeImages) return undefined
  return helper.analyzeImages({
    images: [
      {
        attachmentId: AttachmentId(image.attachmentId),
        mediaType: image.mediaType,
        bytes: image.bytes,
        width: image.width,
        height: image.height,
        ...(image.name ? { name: image.name } : {}),
      },
    ],
    ...(signal ? { signal } : {}),
    ...(sessionId ? { sessionId } : {}),
  })
}

/** 将主进程传回的 base64 截图写入 `ctx.attachments` 并返回精简元数据。 */
export async function saveBrowserScreenshotAttachment(
  ctx: Context,
  input: { base64: string; mediaType: 'image/png' | 'image/jpeg'; name: string },
): Promise<StoredScreenshotImage> {
  const attachments = assertAttachmentsAvailableForBrowser(ctx)
  const saved = await attachments.saveImage({
    data: Buffer.from(input.base64, 'base64'),
    mediaType: input.mediaType,
    name: input.name,
  })
  return {
    attachmentId: String(saved.attachmentId),
    mediaType: saved.mediaType,
    bytes: saved.bytes,
    width: saved.width,
    height: saved.height,
    ...(saved.name ? { name: saved.name } : {}),
    ...(saved.originalDimensions ? { originalDimensions: saved.originalDimensions } : {}),
  }
}

/** 将浏览器截图结果渲染为脱敏元信息文本块及标准多模态图片附件块（或识图分析文本块）。 */
export function renderBrowserScreenshotOutput(value: BrowserScreenshotToolValue) {
  const headerJson = JSON.stringify({
    target: value.target,
    tab_id: value.tab_id,
    url: sanitizeWebUrlForOutput(value.url),
    title: sanitizeUntrustedWebText(value.title, 200, true),
    viewport_width: value.viewport_width,
    viewport_height: value.viewport_height,
    image_width: value.image.width,
    image_height: value.image.height,
    bytes: value.image.bytes,
    attachment_id: value.image.attachmentId,
  })
  if (value.vision_analysis) {
    return [
      {
        type: 'text' as const,
        text: `${headerJson}\n\n<visual_analysis attachment_id="${value.image.attachmentId}">\n${value.vision_analysis}\n</visual_analysis>`,
      },
    ]
  }
  return [
    { type: 'text' as const, text: headerJson },
    { type: 'image' as const, attachment: toImageAttachment(value.image) },
  ]
}
