/**
 * ChatGPT Responses 输出解析、私有回放编码与请求报文装配。
 * 运行在后台 Runtime 进程；纯数据转换模块，不持有持久句柄。
 */
import {
  LlmError,
  ToolCallId,
  contentHasImage,
  offloadedImageText,
  requestImageHandleText,
} from '@deepseek-ai/dsh-llm'
import type {
  ContentBlock,
  GenerateOptions,
  ImageAttachmentAccessResolver,
  Message,
  ReplayEnvelope,
  RequestMessage,
} from '@deepseek-ai/dsh-llm'
import {
  PROVIDER,
  TOOL_NAMESPACE,
  buildChatGPTError,
  failInvalidResponse,
  isRecord,
  requireIdentifier,
  requireText,
} from './protocol.ts'
import type { ChatGPTModel, RecordValue } from './protocol.ts'

/** 私有回放中记录的单条可见块元数据。 */
export type ReplayBlockMeta =
  | {
      type: 'message'
      id: string
      phase?: 'commentary' | 'final_answer'
      parts: { type: 'output_text' | 'refusal'; length: number }[]
    }
  | {
      type: 'reasoning'
      id: string
      encrypted_content?: string
      lengths: number[]
    }
  | {
      type: 'function_call'
      id: string
    }

/** 服务端返回的加密原生压缩条目。 */
export interface NativeCompactionItem {
  type: 'compaction'
  id: string
  encrypted_content: string
}

interface ReplayCompactionEntry {
  before: number
  item: NativeCompactionItem
}

interface ReplayResponseMeta {
  kind: 'mydsh-chatgpt'
  version: 1
  accountId: string
  model: string
  compactions?: ReplayCompactionEntry[]
}

/** 单个已完成输出条目的解析结果；原生压缩不产生可见内容块。 */
export type CompletedOutputItem =
  { block: ContentBlock; replay: ReplayBlockMeta } | { block: null; replay: NativeCompactionItem }

/** 单次请求中已核验并编码的图片附件表，二进制内容仅存在于当次请求作用域。 */
export interface RequestImages {
  urls: ReadonlyMap<string, string>
  access?: ImageAttachmentAccessResolver
}

/** 装配 Responses 请求正文所需的全部参数。 */
export interface BuildRequestPayloadOptions {
  options: GenerateOptions
  model: ChatGPTModel
  accountId: string
  onReplayDegrade?: () => void
  images?: RequestImages
}

function parseMessageItem(item: RecordValue, id: string): CompletedOutputItem {
  if (item.role !== 'assistant' || !Array.isArray(item.content)) {
    failInvalidResponse('ChatGPT 消息结构无效')
  }
  const parts = item.content.map(
    (entry: unknown): { type: 'output_text' | 'refusal'; value: string } => {
      if (!isRecord(entry) || (entry.type !== 'output_text' && entry.type !== 'refusal')) {
        failInvalidResponse('ChatGPT 返回了尚未支持的消息内容')
      }
      const raw = entry.type === 'refusal' ? entry.refusal : entry.text
      return { type: entry.type, value: requireText(raw) }
    },
  )
  const phase = item.phase
  if (phase !== undefined && phase !== 'commentary' && phase !== 'final_answer') {
    failInvalidResponse('ChatGPT 消息阶段无效')
  }
  return {
    block: { type: 'text', text: parts.map(part => part.value).join('') },
    replay: {
      type: 'message',
      id,
      ...(phase === undefined ? {} : { phase }),
      parts: parts.map(part => ({ type: part.type, length: part.value.length })),
    },
  }
}

function parseReasoningItem(item: RecordValue, id: string): CompletedOutputItem {
  if (!Array.isArray(item.summary)) {
    failInvalidResponse('ChatGPT 推理摘要结构无效')
  }
  const summaries = item.summary.map((entry: unknown) => {
    if (!isRecord(entry) || entry.type !== 'summary_text') {
      failInvalidResponse('ChatGPT 推理摘要类型无效')
    }
    return requireText(entry.text)
  })
  const encrypted = item.encrypted_content == null ? undefined : requireText(item.encrypted_content)
  return {
    block: { type: 'reasoning', text: summaries.join('') },
    replay: {
      type: 'reasoning',
      id,
      lengths: summaries.map(value => value.length),
      ...(encrypted === undefined ? {} : { encrypted_content: encrypted }),
    },
  }
}

function parseFunctionCallItem(item: RecordValue, id: string): CompletedOutputItem {
  if (item.namespace !== TOOL_NAMESPACE) {
    failInvalidResponse('ChatGPT 工具命名空间不匹配')
  }
  const serializedArgs = requireText(item.arguments)
  let parsedArgs: unknown
  try {
    parsedArgs = JSON.parse(serializedArgs)
  } catch {
    failInvalidResponse('ChatGPT 工具参数不是完整 JSON')
  }
  if (!isRecord(parsedArgs)) {
    failInvalidResponse('ChatGPT 工具参数必须是对象')
  }
  return {
    block: {
      type: 'tool-call',
      id: ToolCallId(requireIdentifier(item.call_id)),
      name: requireIdentifier(item.name),
      arguments: serializedArgs,
    },
    replay: { type: 'function_call', id },
  }
}

/**
 * 解析并校验 Responses 单个已完成输出条目。
 * 文本、推理与工具调用映射为通用 `ContentBlock`，同时提取对应的私有回放元数据。
 * @throws 条目类型不受支持或字段不合法时抛出 `INVALID_RESPONSE`。
 */
export function parseCompletedOutputItem(item: RecordValue): CompletedOutputItem {
  const id = requireIdentifier(item.id)
  if (item.type === 'compaction') {
    const encrypted = requireText(item.encrypted_content)
    if (encrypted.length === 0) {
      failInvalidResponse('ChatGPT 原生压缩结果缺少加密内容')
    }
    return {
      block: null,
      replay: { type: 'compaction', id, encrypted_content: encrypted },
    }
  }
  if (item.type === 'message') return parseMessageItem(item, id)
  if (item.type === 'reasoning') return parseReasoningItem(item, id)
  if (item.type === 'function_call') return parseFunctionCallItem(item, id)
  failInvalidResponse('ChatGPT 返回了尚未支持的输出条目')
}

/**
 * 将单轮完整输出列表组装为供 Session 持久化的私有 `ReplayEnvelope`。
 * 原生压缩条目按其在可见块序列中的插入位置单独索引。
 */
export function buildReplayEnvelope(
  accountId: string,
  model: string,
  items: readonly CompletedOutputItem[],
): ReplayEnvelope {
  const blocks: ReplayBlockMeta[] = []
  const compactions: ReplayCompactionEntry[] = []

  for (const item of items) {
    if (item.block === null) {
      compactions.push({ before: blocks.length, item: item.replay })
    } else {
      blocks.push(item.replay)
    }
  }

  const response: ReplayResponseMeta = {
    kind: 'mydsh-chatgpt',
    version: 1,
    accountId,
    model,
    ...(compactions.length > 0 ? { compactions } : {}),
  }
  return { response, blocks }
}

function sliceByLengths(fullText: string, lengths: unknown): string[] {
  if (!Array.isArray(lengths)) {
    failInvalidResponse('ChatGPT 回放内容与元数据不匹配')
  }
  let total = 0
  for (const length of lengths) {
    if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) {
      failInvalidResponse('ChatGPT 回放内容与元数据不匹配')
    }
    total += length
  }
  if (total !== fullText.length) {
    failInvalidResponse('ChatGPT 回放内容与元数据不匹配')
  }
  const segments: string[] = []
  let offset = 0
  for (const length of lengths as number[]) {
    segments.push(fullText.slice(offset, offset + length))
    offset += length
  }
  return segments
}

function rebuildMessageReplay(
  block: Extract<ContentBlock, { type: 'text' }>,
  metadata: RecordValue,
  id: string,
): RecordValue {
  if (!Array.isArray(metadata.parts)) {
    failInvalidResponse('ChatGPT 回放文本分段无效')
  }
  const partSpecs = metadata.parts.map((entry: unknown) => {
    if (!isRecord(entry) || (entry.type !== 'output_text' && entry.type !== 'refusal')) {
      failInvalidResponse('ChatGPT 回放文本类型无效')
    }
    return entry
  })
  const slices = sliceByLengths(
    block.text,
    partSpecs.map(spec => spec.length),
  )
  const phase = metadata.phase
  if (phase !== undefined && phase !== 'commentary' && phase !== 'final_answer') {
    failInvalidResponse('ChatGPT 回放阶段无效')
  }
  return {
    type: 'message',
    id,
    role: 'assistant',
    status: 'completed',
    ...(phase === undefined ? {} : { phase }),
    content: partSpecs.map((spec, index) =>
      spec.type === 'refusal'
        ? { type: 'refusal', refusal: slices[index] }
        : { type: 'output_text', text: slices[index], annotations: [] },
    ),
  }
}

function reconstructReplayBlock(block: ContentBlock, metadata: unknown): RecordValue {
  if (!isRecord(metadata)) {
    failInvalidResponse('ChatGPT 回放元数据无效')
  }
  const id = requireIdentifier(metadata.id)
  if (block.type === 'text' && metadata.type === 'message') {
    return rebuildMessageReplay(block, metadata, id)
  }
  if (block.type === 'reasoning' && metadata.type === 'reasoning') {
    return {
      type: 'reasoning',
      id,
      summary: sliceByLengths(block.text, metadata.lengths).map(value => ({
        type: 'summary_text',
        text: value,
      })),
      ...(metadata.encrypted_content === undefined
        ? {}
        : { encrypted_content: requireText(metadata.encrypted_content) }),
    }
  }
  if (block.type === 'tool-call' && metadata.type === 'function_call') {
    return {
      type: 'function_call',
      namespace: TOOL_NAMESPACE,
      id,
      call_id: block.id,
      name: block.name,
      arguments: block.arguments,
    }
  }
  failInvalidResponse('ChatGPT 回放块类型不匹配')
}

function spliceReplayCompactions(
  items: RecordValue[],
  compactions: unknown,
  blockCount: number,
): void {
  if (!Array.isArray(compactions)) {
    failInvalidResponse('ChatGPT 原生压缩回放格式无效')
  }
  let previousPosition = -1
  let inserted = 0
  for (const entry of compactions) {
    if (
      !isRecord(entry) ||
      typeof entry.before !== 'number' ||
      !Number.isSafeInteger(entry.before) ||
      entry.before < 0 ||
      entry.before < previousPosition ||
      entry.before > blockCount ||
      !isRecord(entry.item) ||
      entry.item.type !== 'compaction'
    ) {
      failInvalidResponse('ChatGPT 原生压缩回放位置无效')
    }
    const parsed = parseCompletedOutputItem(entry.item)
    if (parsed.block !== null) {
      failInvalidResponse('ChatGPT 原生压缩回放条目无效')
    }
    items.splice(entry.before + inserted, 0, { ...parsed.replay })
    previousPosition = entry.before
    inserted += 1
  }
}

function projectDegradedAssistant(message: Message): RecordValue[] {
  const projected: RecordValue[] = []
  for (const block of message.content) {
    if (block.type === 'reasoning') continue
    if (block.type === 'text') {
      projected.push({ role: 'assistant', content: [{ type: 'output_text', text: block.text }] })
      continue
    }
    if (block.type === 'tool-call') {
      projected.push({
        type: 'function_call',
        namespace: TOOL_NAMESPACE,
        call_id: block.id,
        name: block.name,
        arguments: block.arguments,
      })
      continue
    }
    throw new LlmError('ChatGPT 不支持该历史消息类型', 'UNSUPPORTED_CONTENT')
  }
  return projected
}

function projectAssistantHistory(
  message: Message,
  model: string,
  accountId: string,
  onReplayDegrade?: () => void,
): RecordValue[] {
  if (
    message.source.kind === 'model' &&
    message.source.provider === PROVIDER &&
    message.source.replayState !== undefined
  ) {
    const state = message.source.replayState
    if (
      !isRecord(state) ||
      !isRecord(state.response) ||
      state.response.kind !== 'mydsh-chatgpt' ||
      state.response.version !== 1 ||
      state.response.model !== message.source.model ||
      !Array.isArray(state.blocks) ||
      state.blocks.length !== message.content.length
    ) {
      failInvalidResponse('ChatGPT 私有回放格式无效')
    }
    if (state.response.accountId === accountId && state.response.model === model) {
      const rebuilt = message.content.map((block, index) =>
        reconstructReplayBlock(block, (state.blocks as unknown[])[index]),
      )
      if (state.response.compactions !== undefined) {
        spliceReplayCompactions(rebuilt, state.response.compactions, message.content.length)
      }
      return rebuilt
    }
    // 账号或模型变化后禁止将旧密文发往新目标，仅降级回放可见正文与工具调用。
    onReplayDegrade?.()
  }
  return projectDegradedAssistant(message)
}

/**
 * 截取最新有效原生压缩检查点之后仍需准备附件和序列化的消息子集。
 * 原始会话日志不受影响；截断前会完整核验检查点消息的私有回放元数据。
 */
export function sliceFromLatestCompaction(
  messages: readonly RequestMessage[],
  model: string,
  accountId: string,
): RequestMessage[] {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const candidate = messages[index]!
    if (candidate.role !== 'assistant' || candidate.source.provider !== PROVIDER) continue
    const state = candidate.source.replayState
    if (
      !isRecord(state) ||
      !isRecord(state.response) ||
      state.response.accountId !== accountId ||
      state.response.model !== model ||
      !Array.isArray(state.response.compactions) ||
      state.response.compactions.length === 0
    ) {
      continue
    }
    // 丢弃前缀之前先完整校验检查点条目，防止损坏的元数据掩盖历史。
    projectAssistantHistory(candidate, model, accountId)
    const leadingSystem = index > 0 && messages[0]?.role === 'system' ? [messages[0]] : []
    return [...leadingSystem, ...messages.slice(index)]
  }
  return [...messages]
}

function extractPlainText(blocks: readonly ContentBlock[]): string {
  return blocks
    .map(block => {
      if (block.type === 'text') return block.text
      throw new LlmError('ChatGPT 的系统指令只接收文本', 'UNSUPPORTED_CONTENT')
    })
    .join('')
}

function buildInputParts(blocks: readonly ContentBlock[], images?: RequestImages): RecordValue[] {
  const parts: RecordValue[] = []
  for (const block of blocks) {
    if (block.type === 'text') {
      parts.push({ type: 'input_text', text: block.text })
      continue
    }
    if (block.type !== 'image') {
      throw new LlmError('ChatGPT 不支持此输入内容', 'UNSUPPORTED_CONTENT')
    }
    const ref = block.attachment
    const access = images?.access?.(ref)
    if (block.offloaded === true) {
      parts.push({ type: 'input_text', text: offloadedImageText(ref, access) })
      continue
    }
    const dataUrl = images?.urls.get(ref.attachmentId)
    if (!dataUrl) {
      throw buildChatGPTError('ChatGPT 图片附件未准备完成，请重新添加图片', 'INVALID_ATTACHMENT')
    }
    parts.push(
      { type: 'input_text', text: requestImageHandleText(ref, ref, access) },
      { type: 'input_image', image_url: dataUrl, detail: 'auto' },
    )
  }
  return parts
}

function validateGenerationOptions(options: GenerateOptions, model: ChatGPTModel): void {
  if (
    options.stop !== undefined ||
    options.temperature !== undefined ||
    options.maxTokens !== undefined
  ) {
    throw new LlmError(
      '本阶段未开放订阅端点的 stop、temperature 或 maxTokens 参数',
      'UNSUPPORTED_OPTION',
    )
  }
  if (
    options.reasoningEffort !== undefined &&
    !model.reasoningEfforts.includes(options.reasoningEffort)
  ) {
    throw new LlmError('当前 ChatGPT 模型不支持所选推理档位', 'UNSUPPORTED_REASONING_EFFORT')
  }
}

function buildNamespacedTools(tools: GenerateOptions['tools']): RecordValue[] | undefined {
  if (!tools || tools.length === 0) return undefined
  return [
    {
      type: 'namespace',
      name: TOOL_NAMESPACE,
      description: 'MyDSH 当前任务可用的工具',
      tools: tools.map(tool => ({ type: 'function', ...tool, strict: false })),
    },
  ]
}

/**
 * 将 MyDSH 生成请求与历史消息序列化为 OpenAI Responses 无状态流式请求正文。
 * 若输入序列中存在原生压缩条目，仅保留最新压缩条目及其之后的全部内容。
 * @throws 包含订阅端点不支持的参数、推理档位或消息内容时抛出 `LlmError`。
 */
export function buildRequestPayload(params: BuildRequestPayloadOptions): RecordValue {
  const { options, model, accountId, onReplayDegrade, images } = params
  validateGenerationOptions(options, model)

  let instructions = options.system ?? ''
  const input: RecordValue[] = []

  for (const [index, message] of options.messages.entries()) {
    if (message.role === 'assistant') {
      input.push(...projectAssistantHistory(message, model.id, accountId, onReplayDegrade))
      continue
    }
    if (message.role === 'system') {
      const contentText = extractPlainText(message.content)
      if (index === 0 && options.system === undefined) {
        instructions = contentText
      } else {
        input.push({ role: 'developer', content: [{ type: 'input_text', text: contentText }] })
      }
      continue
    }
    if (message.role === 'tool') {
      const output = contentHasImage(message.content)
        ? buildInputParts(message.content, images)
        : extractPlainText(message.content)
      input.push({ type: 'function_call_output', call_id: message.toolCallId, output })
      continue
    }
    const role = message.role === 'developer' ? 'developer' : 'user'
    const parts = buildInputParts(message.content, images)
    if (parts.length > 0) input.push({ role, content: parts })
  }

  // 服务端压缩条目已承载此前上下文状态，后续请求从最新压缩条目起续接。
  const compactionIndex = input.findLastIndex(item => item.type === 'compaction')
  if (compactionIndex >= 0) input.splice(0, compactionIndex)

  const namespacedTools = buildNamespacedTools(options.tools)
  return {
    model: model.id,
    instructions,
    input,
    store: false,
    stream: true,
    include: ['reasoning.encrypted_content'],
    parallel_tool_calls: true,
    tool_choice: 'auto',
    ...(namespacedTools ? { tools: namespacedTools } : {}),
    ...(options.reasoningEffort === undefined
      ? {}
      : { reasoning: { effort: options.reasoningEffort, summary: 'auto' } }),
    ...(options.sessionId === undefined ? {} : { prompt_cache_key: String(options.sessionId) }),
  }
}
