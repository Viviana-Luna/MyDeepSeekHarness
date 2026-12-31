/**
 * 独立模型审核循环：与主 Agent 工具注册表完全隔离，在有界输入/输出预算内执行最多 3 轮只读取证并解析最终评估。
 * 运行在后台 Runtime 进程；响应流与外部取消信号在单轮结束后立即收敛，不接受迟到结果。
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  BlockAssembler,
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
} from '@deepseek-ai/dsh-llm'
import type { ContentBlock, Message, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ReviewContext } from './context.ts'
import { EVIDENCE_TOOLS, ReviewBudgetError } from './evidence.ts'
import type { ReviewEvidence } from './evidence.ts'
import {
  MAX_INPUT_BYTES,
  MAX_OUTPUT_BYTES,
  REVIEW_SYSTEM,
  assessmentSchema,
  parseObject,
} from './policy.ts'
import type { Assessment, ReviewPolicy } from './policy.ts'

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'approval-review': true
  }
  interface MessageSourceMap {
    'mydsh-auto-review': { kind: 'mydsh-auto-review' }
  }
}

const MAX_EVIDENCE_ROUNDS = 3
const ALLOWED_TOOL_ROUND_BLOCKS = new Set(['text', 'reasoning', 'tool-call'])

/** 调用独立审核模型所需的全部输入载荷。 */
export interface ReviewInput {
  provider: string
  model: string
  session: Session
  context: ReviewContext
  action: unknown
  policy: ReviewPolicy
}

async function runSingleReviewTurn(params: {
  ctx: Context
  input: ReviewInput
  messages: readonly Message[]
  tools: ToolSchema[]
  signal: AbortSignal
}): Promise<BlockAssembler> {
  const { ctx, input, messages, tools, signal } = params
  const totalInputBytes =
    Buffer.byteLength(JSON.stringify(messages)) + Buffer.byteLength(REVIEW_SYSTEM)
  if (totalInputBytes > MAX_INPUT_BYTES) {
    throw new ReviewBudgetError()
  }

  const assembler = new BlockAssembler()
  let hasFinished = false
  let outputBytes = 0
  const stream = ctx.llm.stream({
    provider: input.provider,
    model: input.model,
    system: REVIEW_SYSTEM,
    messages: [...messages],
    tools,
    purpose: 'approval-review',
    sessionId: input.session.id,
    signal,
  })

  for await (const chunk of stream) {
    signal.throwIfAborted()
    if (hasFinished) {
      throw new Error('审核结束后继续返回数据')
    }
    outputBytes += Buffer.byteLength(JSON.stringify(chunk))
    if (outputBytes > MAX_OUTPUT_BYTES) {
      throw new Error('审核输出超过预算')
    }
    assembler.push(chunk)
    if (chunk.type === 'finish') {
      hasFinished = true
      if (chunk.reason.kind !== 'stop' && chunk.reason.kind !== 'tool-calls') {
        throw new Error('审核输出没有正常结束')
      }
    }
  }

  signal.throwIfAborted()
  if (!hasFinished) {
    throw new Error('审核缺少结束标记')
  }
  return assembler
}

function parseFinalAssessmentBlocks(blocks: readonly ContentBlock[]): Assessment {
  const finalBlock = blocks.at(-1)
  const hasInvalidPrefix = blocks.slice(0, -1).some(block => block.type !== 'reasoning')
  if (finalBlock?.type !== 'text' || hasInvalidPrefix) {
    throw new Error('审核必须返回唯一最终答复')
  }
  return assessmentSchema.parse(parseObject(finalBlock.text))
}

async function runEvidenceToolCalls(params: {
  calls: readonly Extract<ContentBlock, { type: 'tool-call' }>[]
  seenCallIds: Set<string>
  evidence: ReviewEvidence
  signal: AbortSignal
}): Promise<Message[]> {
  const { calls, seenCallIds, evidence, signal } = params
  const results: Message[] = []
  for (const call of calls) {
    if (seenCallIds.has(call.id)) {
      throw new Error('审核重复使用工具调用标识')
    }
    seenCallIds.add(call.id)
    // 取证必须严格串行，防止并发请求穿透次数与字节预算或状态复核。
    // oxlint-disable-next-line no-await-in-loop
    const inspection = await evidence.inspect(call.name, call.arguments, signal)
    results.push(
      createToolResultMessage({
        callId: call.id,
        content: [{ type: 'text', text: JSON.stringify(inspection) }],
        isError: false,
      }),
    )
  }
  return results
}

/**
 * 发起独立审核模型会话，在允许的只读取证轮次内收集结构化评估结论。
 * @throws 预算超限抛出 `ReviewBudgetError`，输出非法或中止时抛出对应错误。
 */
export async function reviewWithModel(
  ctx: Context,
  input: ReviewInput,
  evidence: ReviewEvidence,
  signal: AbortSignal,
): Promise<Assessment> {
  const messages: Message[] = [
    createUserMessage({
      source: { kind: 'mydsh-auto-review' },
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            policy: input.policy,
            context: input.context.entries,
            action: input.action,
          }),
        },
      ],
    }),
  ]
  const seenCallIds = new Set<string>()

  for (let round = 0; round <= MAX_EVIDENCE_ROUNDS; round += 1) {
    signal.throwIfAborted()
    const tools = round < MAX_EVIDENCE_ROUNDS ? EVIDENCE_TOOLS : []
    // 多轮取证天然依赖上一轮返回的工具结果，必须按轮次顺序执行。
    // oxlint-disable-next-line no-await-in-loop
    const assembler = await runSingleReviewTurn({ ctx, input, messages, tools, signal })
    const blocks = assembler.blocks()

    if (assembler.finish.kind === 'stop') {
      return parseFinalAssessmentBlocks(blocks)
    }

    const toolCalls = blocks.filter(
      (block): block is Extract<ContentBlock, { type: 'tool-call' }> => block.type === 'tool-call',
    )
    const hasUnexpectedBlock = blocks.some(block => !ALLOWED_TOOL_ROUND_BLOCKS.has(block.type))
    if (toolCalls.length === 0 || hasUnexpectedBlock) {
      throw new Error('审核工具调用结构无效')
    }
    if (round === MAX_EVIDENCE_ROUNDS) {
      throw new ReviewBudgetError()
    }

    messages.push(
      createAssistantMessage({
        content: blocks,
        source: {
          provider: input.provider,
          model: input.model,
          ...(assembler.replayState ? { replayState: assembler.replayState } : {}),
        },
      }),
    )
    // oxlint-disable-next-line no-await-in-loop
    const toolMessages = await runEvidenceToolCalls({
      calls: toolCalls,
      seenCallIds,
      evidence,
      signal,
    })
    messages.push(...toolMessages)
  }

  throw new ReviewBudgetError()
}

/**
 * 为审核异步任务叠加即时取消竞态护栏：即使底层提供方延迟响应取消，外层也立即拒绝并忽略迟到结果。
 */
export async function withReviewCancellation<T>(
  signal: AbortSignal,
  task: () => Promise<T>,
): Promise<T> {
  signal.throwIfAborted()
  let onAbort: (() => void) | undefined
  try {
    const abortPromise = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new Error('自动审核已取消'))
      signal.addEventListener('abort', onAbort, { once: true })
    })
    return await Promise.race([task(), abortPromise])
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}
