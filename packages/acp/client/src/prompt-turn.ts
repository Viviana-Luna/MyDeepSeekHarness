/**
 * ACP 单轮 `session/prompt` 执行器：负责组装文本、图片、文件与文件夹附件协议块、
 * 记录用户时间轴项、派发远端提示词并处理成功/认证失败结算。
 * 运行在后台 Runtime；不独立持有子进程或长连接，状态更新全部通过回调委派给会话客户端。
 */
import { randomUUID } from 'node:crypto'
import type {
  AcpAuthMethod,
  AcpEngineProfile,
  AcpFileAttachment,
  AcpFolderAttachment,
  AcpImageAttachment,
  AcpSessionSummary,
} from '../types.d.ts'
import { buildAcpFilePromptBlocks, type AcpFileAttachmentStore } from './file-attachments.ts'
import { buildAcpPromptBlocks, summarizeTitleFromAcpPrompt } from './image-attachments.ts'
import { buildAcpFolderPromptBlocks } from './media-extractor.ts'
import { formatAcpAuthRequiredMessage, isAcpAuthenticationError } from './probe.ts'
import type { JsonRpcStdioTransport } from './protocol.ts'
import type { AcpTimelineStore } from './timeline-store.ts'
import {
  mergeSessionUsage,
  parseSessionUsage,
  type ParsedInitializeResult,
} from './update-normalizer.ts'

/** 单轮 ACP `session/prompt` 执行所需上下文与回调集合。 */
export interface RunSingleAcpPromptInput {
  readonly profile: Pick<AcpEngineProfile, 'name' | 'builtin'>
  readonly text: string
  readonly images: readonly AcpImageAttachment[]
  readonly files?: readonly AcpFileAttachment[] | undefined
  readonly folders?: readonly AcpFolderAttachment[] | undefined
  readonly fileStore?: AcpFileAttachmentStore | undefined
  readonly hasMoreQueued: () => boolean
  readonly ensureReady: () => Promise<void>
  readonly beforePrompt?: () => Promise<void>
  readonly isClosed: () => boolean
  readonly getTransport: () => JsonRpcStdioTransport | undefined
  readonly getInitInfo?: () => ParsedInitializeResult | undefined
  readonly getSummary: () => AcpSessionSummary
  readonly getAuthMethods?: () => readonly AcpAuthMethod[] | undefined
  readonly timeline: AcpTimelineStore
  readonly bridgeAgent: { setStatus(status: 'idle' | 'running'): void } | undefined
  readonly markPromptSubmitted: () => void
  readonly updateSummary: (
    patch: Partial<AcpSessionSummary>,
    options?: { readonly persist?: boolean; readonly touchUpdatedAt?: boolean },
  ) => void
  readonly onAuthFailure?: () => void
  readonly onSnapshotDirty: () => void
  readonly signal?: AbortSignal
}

async function assemblePromptBlocks(
  input: RunSingleAcpPromptInput,
): Promise<Record<string, unknown>[]> {
  const baseBlocks = buildAcpPromptBlocks(input.text, input.images)
  const files = input.files ?? []
  const folders = input.folders ?? []
  const supportsEmbeddedContext = input.getInitInfo?.()?.promptCapabilities.embeddedContext === true
  const fileBlocks = await buildAcpFilePromptBlocks({
    files,
    store: input.fileStore,
    supportsEmbeddedContext,
  })
  const folderBlocks = buildAcpFolderPromptBlocks(folders)
  return [...baseBlocks, ...fileBlocks, ...folderBlocks]
}

function recordSubmittedPrompt(
  input: RunSingleAcpPromptInput,
  initialSummary: AcpSessionSummary,
): void {
  const files = input.files ?? []
  const folders = input.folders ?? []
  input.timeline.finishStreaming()
  input.markPromptSubmitted()
  if (initialSummary.title === '新 ACP 会话') {
    input.updateSummary(
      { title: summarizeTitleFromAcpPrompt(input.text, input.images, files, folders) },
      { touchUpdatedAt: true },
    )
  }
  const folderSummaries = folders.map(folder => ({
    name: folder.name,
    entryCount: folder.entryCount,
    truncated: folder.truncated,
  }))
  input.timeline.append({
    kind: 'user',
    id: randomUUID(),
    text: input.text,
    ...(input.images.length > 0 ? { images: [...input.images] } : {}),
    ...(files.length > 0 ? { files: [...files] } : {}),
    ...(folderSummaries.length > 0 ? { folders: folderSummaries } : {}),
    createdAt: Date.now(),
  })
  input.updateSummary({ status: 'running', error: null }, { touchUpdatedAt: true })
  input.bridgeAgent?.setStatus('running')
}

function handlePromptTurnError(input: RunSingleAcpPromptInput, error: unknown): void {
  input.timeline.finishStreaming()
  if (input.isClosed()) return
  const authRequired = isAcpAuthenticationError(error)
  let message = error instanceof Error ? error.message : String(error)
  if (authRequired) {
    input.onAuthFailure?.()
    message = formatAcpAuthRequiredMessage(input.profile, input.getAuthMethods?.())
  }
  input.timeline.append({
    kind: 'notice',
    id: randomUUID(),
    tone: 'error',
    text: message,
    ...(authRequired ? { authRequired: true } : {}),
    createdAt: Date.now(),
  })
  input.updateSummary(
    { status: input.hasMoreQueued() ? 'running' : 'idle', error: message },
    { touchUpdatedAt: true },
  )
}

/** 执行单轮 ACP `session/prompt` 请求，维护时间轴追加、运行状态流转与快照脏标记。 */
export async function runSingleAcpPromptTurn(input: RunSingleAcpPromptInput): Promise<void> {
  try {
    await input.ensureReady()
    await input.beforePrompt?.()
    const transport = input.getTransport()
    const initialSummary = input.getSummary()
    if (input.isClosed() || !transport || !initialSummary.remoteSessionId) {
      throw new Error('ACP 会话尚未就绪或已关闭')
    }
    const promptBlocks = await assemblePromptBlocks(input)
    if (promptBlocks.length === 0) throw new Error('ACP 消息内容与附件不能同时为空')
    recordSubmittedPrompt(input, initialSummary)
    const promptResult = await transport.request(
      'session/prompt',
      { sessionId: initialSummary.remoteSessionId, prompt: promptBlocks },
      input.signal ? { signal: input.signal } : {},
    )
    const promptUsage = parseSessionUsage(promptResult)
    input.timeline.finishStreaming()
    if (!input.isClosed()) {
      const current = input.getSummary()
      input.updateSummary(
        {
          status: input.hasMoreQueued() ? 'running' : 'idle',
          error: null,
          ...(promptUsage ? { usage: mergeSessionUsage(current.usage, promptUsage) } : {}),
        },
        { touchUpdatedAt: true },
      )
    }
  } catch (error) {
    handlePromptTurnError(input, error)
  } finally {
    if (!input.hasMoreQueued()) input.bridgeAgent?.setStatus('idle')
    input.onSnapshotDirty()
  }
}
