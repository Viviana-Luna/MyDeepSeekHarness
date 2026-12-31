/**
 * AI 提交方案流式文本接收器：运行在后台 Runtime，按实际文本字节数计量唯一方案块，
 * 只保留待校验文本组装状态，绝不读取或缓存模型推理正文与私有回放内容。
 * 无外部句柄或定时器，随单次分析调用结束由垃圾回收释放。
 */
import { BlockAssembler, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { GitAiError } from '../../../src/runtime/workspace/git-ai-errors.ts'
import { MAX_GIT_AI_PLAN_BYTES } from '../../../src/runtime/workspace/git-ai-plan.ts'

// 足以覆盖逐字符输出与长推理流，同时防止空分片或大量块索引耗尽内存。
const MAX_STREAM_CHUNKS = 128 * 1024
const MAX_CONTENT_BLOCKS = 4096
const INVALID_OUTPUT_MESSAGE = 'AI 提交模型没有返回唯一文本方案，请重新分析'
const OVERSIZED_PLAN_MESSAGE = 'AI 提交方案文本超过大小上限（64 KiB），请缩小分析范围'

type NonTerminalChunk = Exclude<StreamChunk, { type: 'finish' }>
type ContentStreamChunk = Exclude<NonTerminalChunk, { type: 'usage' }>

function resolveBlockKind(chunk: ContentStreamChunk): string {
  switch (chunk.type) {
    case 'block-start':
      return chunk.blockType
    case 'block-end':
      return chunk.block.type
    case 'text-delta':
      return 'text'
    case 'reasoning-delta':
      return 'reasoning'
    default:
      return 'tool-call'
  }
}

function assertByteBudget(byteCount: number): void {
  if (byteCount > MAX_GIT_AI_PLAN_BYTES) {
    throw new GitAiError(OVERSIZED_PLAN_MESSAGE)
  }
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff
}

function isLowSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff
}

/**
 * 复用 `BlockAssembler` 收集 AI 提交分析的唯一文本输出块，严格限制流事件数、块数与 UTF-8 字节预算。
 * 调用方仍需自行检查结束事件、取消信号和超时。
 */
export class GitAiPlanOutput {
  private readonly assembler = new BlockAssembler()
  private readonly registeredBlocks = new Map<number, string>()
  private textBlockIndex: number | undefined
  private receivedChunks = 0
  private accumulatedBytes = 0
  private trailingCodeUnit = Number.NaN
  private isTextClosed = false

  private trackBlock(index: number, kind: string): void {
    if (!Number.isSafeInteger(index) || index < 0 || (kind !== 'text' && kind !== 'reasoning')) {
      throw new GitAiError(INVALID_OUTPUT_MESSAGE)
    }
    const existingKind = this.registeredBlocks.get(index)
    if (existingKind !== undefined) {
      if (existingKind !== kind) throw new GitAiError(INVALID_OUTPUT_MESSAGE)
      return
    }
    if (this.registeredBlocks.size >= MAX_CONTENT_BLOCKS) {
      throw new GitAiError('AI 提交模型返回过多内容块，请重新分析')
    }
    // 唯一方案块之后不得再出现新内容块，避免推理或多余正文混在方案尾部。
    if (this.textBlockIndex !== undefined) {
      throw new GitAiError(INVALID_OUTPUT_MESSAGE)
    }
    if (kind === 'text') this.textBlockIndex = index
    this.registeredBlocks.set(index, kind)
  }

  private accountTextDelta(text: string): void {
    if (text.length === 0) return
    const joinsSplitSurrogate =
      isHighSurrogate(this.trailingCodeUnit) && isLowSurrogate(text.charCodeAt(0))
    // 跨分片拆开的 UTF-16 代理对在合并后编码为 4 字节，需扣减两个孤立代理各自多算的 2 字节差额。
    const nextBytes =
      this.accumulatedBytes + Buffer.byteLength(text, 'utf8') - (joinsSplitSurrogate ? 2 : 0)
    assertByteBudget(nextBytes)
    this.accumulatedBytes = nextBytes
    this.trailingCodeUnit = text.charCodeAt(text.length - 1)
  }

  /**
   * 校验并写入单条流式事件；超限或块结构非法时抛出 `GitAiError`，由调用方立即关闭模型流。
   * 推理块仅登记索引而不读取 `.text` 内容。
   */
  push(chunk: NonTerminalChunk): void {
    this.receivedChunks += 1
    if (this.receivedChunks > MAX_STREAM_CHUNKS) {
      throw new GitAiError('AI 提交模型返回过多流式事件，请重新分析')
    }
    if (chunk.type === 'usage') return

    const kind = resolveBlockKind(chunk)
    this.trackBlock(chunk.index, kind)
    if (kind === 'reasoning' || this.isTextClosed) return

    if (chunk.type === 'text-delta') {
      this.accountTextDelta(chunk.text)
    } else if (chunk.type === 'block-end' && chunk.block.type === 'text') {
      // block-end 携带权威完整文本并替代此前增量；此后同一索引的迟到分片沿用忽略语义。
      assertByteBudget(Buffer.byteLength(chunk.block.text, 'utf8'))
      this.isTextClosed = true
    }
    this.assembler.push(chunk)
  }

  /**
   * 提取待解析的原始 JSON 方案文本；缺少唯一文本块时抛出 `GitAiError`。
   */
  text(): string {
    const firstBlock = this.assembler.blocks()[0]
    if (firstBlock?.type !== 'text') {
      throw new GitAiError(INVALID_OUTPUT_MESSAGE)
    }
    return firstBlock.text
  }
}
