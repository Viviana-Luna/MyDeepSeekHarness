/**
 * 对话视图投影状态机。
 *
 * 作为 `src/shared/session-projection.ts` 的核心对话投影入口，协调轮次/步骤边界、用户与助手消息、
 * 流式草稿结算、重试等待占位与后置引用回填；具体草稿拼接与命令/工具规约由
 * `session-conversation-helpers.ts` 承担；本模块仅在单次调用内维护临时投影状态。
 */
import {
  applyChunkToDraft,
  assistantDraftKey,
  buildAssistantItem,
  hasVisibleAssistantContent,
  materializeDraftContent,
  parseLlmRetryCursor,
  reduceCompactionOrCommandEvent,
  reduceToolEvent,
  type AssistantDraftState,
  type MutableConversationSlot,
  type PendingRetryCursor,
} from './session-conversation-helpers.ts'
import { normalizeSessionEvents } from './session-event-normalizer.ts'
import { projectSessionFileReferences } from './session-file-references.ts'
import {
  buildContextItem,
  extractAssistantMessageContent,
  extractAssistantMessageId,
  extractDeliverableImages,
  extractTurnEndNotice,
  extractUserAttachments,
  isSubmittedUserMessage,
  mergeAssistantImages,
  messageText,
  stepFromData,
  turnFromData,
} from './session-projection-parsers.ts'
import type {
  CanonicalSessionEvent,
  ConversationAssistantImage,
  ConversationAssistantStatus,
  ConversationProjectionItem,
  ConversationProjectionOptions,
} from './session-projection-types.ts'
import { isRecord } from './validation.ts'

interface ActiveStepCursor {
  readonly turn: number
  readonly step: number
  readonly seq: number
  readonly time: number
}

interface EventCoordinates {
  readonly explicitTurn: number | null
  readonly explicitStep: number | null
  readonly turn: number | null
  readonly step: number | null
}

class ConversationProjector {
  private readonly items: MutableConversationSlot[] = []
  private readonly toolNames = new Map<string, string>()
  private readonly toolItemIndexes = new Map<string, number>()
  private readonly commandItemIndexes = new Map<string, number>()
  private readonly autoCompactionItemIndexes = new Map<string, number>()
  private readonly eventBySeq: ReadonlyMap<number, CanonicalSessionEvent>
  private readonly assistantDrafts = new Map<string, AssistantDraftState>()
  private readonly submittedUsers = new Map<number, CanonicalSessionEvent>()
  private readonly turnDeliverableImages = new Map<number, ConversationAssistantImage[]>()
  private readonly events: readonly CanonicalSessionEvent[]
  private readonly running: boolean

  private currentTurn: number | null
  private currentStep: ActiveStepCursor | null
  private pendingRetry: PendingRetryCursor | undefined

  constructor(events: readonly CanonicalSessionEvent[], running: boolean) {
    this.events = events
    this.running = running
    this.eventBySeq = new Map(events.map(event => [event.seq, event]))

    // 尾页切片可能缺少 turn/start 或 step/start，先用首个携带坐标的事件初始化游标。
    const opening = events.find(event => turnFromData(event.data) !== null)
    const openingTurn = turnFromData(opening?.data)
    const openingStep = stepFromData(opening?.data)
    this.currentTurn = openingTurn
    this.currentStep =
      opening !== undefined && openingTurn !== null && openingStep !== null
        ? { turn: openingTurn, step: openingStep, seq: opening.seq, time: opening.time }
        : null
  }

  project(): ConversationProjectionItem[] {
    for (const event of this.events) {
      this.consumeEvent(event)
    }
    this.flushOpenAssistantDrafts()
    this.appendWaitingAssistantIfNeeded()
    this.finalizeItems()
    return this.items.filter((item): item is ConversationProjectionItem => item !== null)
  }

  private getOrCreateDraft(
    turn: number,
    step: number,
    event: CanonicalSessionEvent,
  ): AssistantDraftState {
    const key = assistantDraftKey(turn, step)
    const existing = this.assistantDrafts.get(key)
    if (existing !== undefined) return existing
    const created: AssistantDraftState = {
      turn,
      step,
      firstSeq: event.seq,
      firstTime: event.time,
      latestSeq: event.seq,
      order: [],
      blocks: new Map(),
      itemIndex: null,
      final: false,
    }
    this.assistantDrafts.set(key, created)
    return created
  }

  private consumeEvent(event: CanonicalSessionEvent): void {
    const explicitTurn = turnFromData(event.data)
    if (this.consumeBoundaryEvent(event, explicitTurn)) return

    const turn = explicitTurn ?? this.currentTurn
    const explicitStep = stepFromData(event.data)
    const step = explicitStep ?? (this.currentStep?.turn === turn ? this.currentStep.step : null)

    const handledCommand = reduceCompactionOrCommandEvent(
      {
        items: this.items,
        commandItemIndexes: this.commandItemIndexes,
        autoCompactionItemIndexes: this.autoCompactionItemIndexes,
        eventBySeq: this.eventBySeq,
      },
      event,
      turn,
    )
    if (handledCommand) return

    if (this.consumeMessageOrRetryEvent(event, { explicitTurn, explicitStep, turn, step })) return
    reduceToolEvent(
      {
        items: this.items,
        toolNames: this.toolNames,
        toolItemIndexes: this.toolItemIndexes,
      },
      event,
      turn,
    )
  }

  private consumeBoundaryEvent(event: CanonicalSessionEvent, explicitTurn: number | null): boolean {
    if (event.type === 'turn/start') {
      this.currentTurn = explicitTurn
      this.currentStep = null
      this.pendingRetry = undefined
      return true
    }
    if (event.type === 'turn/end') {
      const notice = extractTurnEndNotice(event)
      if (notice !== null) {
        this.items.push({
          ...notice,
          seq: event.seq,
          time: event.time,
          turn: explicitTurn ?? this.currentTurn,
        })
      }
      if (explicitTurn === null || explicitTurn === this.currentTurn) {
        this.currentTurn = null
        this.currentStep = null
        this.pendingRetry = undefined
      }
      return true
    }
    if (event.type === 'step/start') {
      const step = stepFromData(event.data)
      if (explicitTurn !== null && step !== null) {
        this.currentStep = { turn: explicitTurn, step, seq: event.seq, time: event.time }
        this.pendingRetry = undefined
      }
      return true
    }
    if (event.type === 'step/end') {
      const step = stepFromData(event.data)
      if (
        this.currentStep !== null &&
        (explicitTurn === null || explicitTurn === this.currentStep.turn) &&
        (step === null || step === this.currentStep.step)
      ) {
        this.currentStep = null
      }
      return true
    }
    return false
  }

  private consumeMessageOrRetryEvent(
    event: CanonicalSessionEvent,
    coords: EventCoordinates,
  ): boolean {
    if (event.type === 'user/message') {
      this.applyUserMessage(event, coords.turn, coords.step)
      return true
    }
    if (
      event.type === 'llm/retry' &&
      coords.explicitTurn !== null &&
      coords.explicitStep !== null
    ) {
      this.applyLlmRetry(event, coords.explicitTurn, coords.explicitStep)
      return true
    }
    if (event.type === 'llm/retry-started') {
      this.applyLlmRetryStarted(event, coords.explicitTurn, coords.explicitStep)
      return true
    }
    if (
      event.type === 'assistant/chunk' &&
      coords.explicitTurn !== null &&
      coords.explicitStep !== null
    ) {
      this.applyAssistantChunk(event, coords.explicitTurn, coords.explicitStep)
      return true
    }
    if (event.type === 'deliverables/presented' && coords.turn !== null) {
      const images = extractDeliverableImages(event)
      if (images.length > 0) {
        this.turnDeliverableImages.set(
          coords.turn,
          mergeAssistantImages(this.turnDeliverableImages.get(coords.turn), images),
        )
      }
      return true
    }
    if (event.type === 'assistant/message') {
      this.applyAssistantMessage(event, coords)
      return true
    }
    return false
  }

  private applyUserMessage(
    event: CanonicalSessionEvent,
    turn: number | null,
    step: number | null,
  ): void {
    const text = messageText(event)
    const content = isRecord(event.data) ? event.data.content : undefined
    const { images, fileAttachments } = extractUserAttachments(content)
    if (text.length === 0 && images.length === 0 && fileAttachments.length === 0) return

    if (isSubmittedUserMessage(event.data)) {
      if (turn !== null) this.submittedUsers.set(turn, event)
      this.items.push({
        type: 'user',
        seq: event.seq,
        time: event.time,
        turn,
        step,
        text,
        status: 'settled',
        ...(images.length === 0 ? {} : { images }),
        ...(fileAttachments.length === 0 ? {} : { fileAttachments }),
      })
      return
    }
    const context = buildContextItem(event, turn, step, text)
    if (context !== null) this.items.push(context)
  }

  private applyLlmRetry(event: CanonicalSessionEvent, turn: number, step: number): void {
    const key = assistantDraftKey(turn, step)
    const previous = this.assistantDrafts.get(key)
    if (previous?.itemIndex !== null && previous?.itemIndex !== undefined) {
      this.items[previous.itemIndex] = null
    }
    this.assistantDrafts.delete(key)
    this.pendingRetry = parseLlmRetryCursor(event, turn, step)
  }

  private applyLlmRetryStarted(
    event: CanonicalSessionEvent,
    explicitTurn: number | null,
    explicitStep: number | null,
  ): void {
    if (
      this.pendingRetry === undefined ||
      !isRecord(event.data) ||
      event.data.retryId !== this.pendingRetry.state.retryId ||
      event.data.retry !== this.pendingRetry.state.attempt ||
      explicitTurn !== this.pendingRetry.turn ||
      explicitStep !== this.pendingRetry.step
    ) {
      return
    }
    this.pendingRetry = {
      ...this.pendingRetry,
      seq: event.seq,
      state: { ...this.pendingRetry.state, started: true },
    }
  }

  private applyAssistantChunk(event: CanonicalSessionEvent, turn: number, step: number): void {
    if (this.pendingRetry?.turn === turn && this.pendingRetry.step === step) {
      this.pendingRetry = undefined
    }
    const draft = this.getOrCreateDraft(turn, step, event)
    if (draft.final) return
    applyChunkToDraft(draft, event)

    // 首次出现可见分片时仅占位，待遍历结束后统一组装正文，避免对每片重复拼接全量前缀。
    if (draft.itemIndex !== null) return
    const hasVisibleChunk = [...draft.blocks.values()].some(
      block =>
        block.kind === 'reasoning' || (block.kind === 'text' && block.text.trim().length > 0),
    )
    if (!hasVisibleChunk) return
    draft.itemIndex = this.items.length
    draft.firstSeq = event.seq
    draft.firstTime = event.time
    this.items.push(null)
  }

  private applyAssistantMessage(event: CanonicalSessionEvent, coords: EventCoordinates): void {
    const content = extractAssistantMessageContent(event)
    const visible = hasVisibleAssistantContent(content)
    const status: ConversationAssistantStatus =
      isRecord(event.data) && event.data.interrupted === true ? 'interrupted' : 'settled'

    if (coords.explicitTurn === null || coords.explicitStep === null) {
      if (!visible) return
      const messageId = status === 'settled' ? extractAssistantMessageId(event) : undefined
      const hasReasoning = content.blocks.some(block => block.type === 'reasoning')
      this.items.push({
        type: 'assistant',
        seq: event.seq,
        latestSeq: event.seq,
        time: event.time,
        turn: coords.turn,
        step: coords.step,
        text: content.text,
        ...(hasReasoning ? { blocks: content.blocks } : {}),
        ...(content.images.length > 0 ? { images: content.images } : {}),
        ...(messageId === undefined ? {} : { messageId }),
        status,
      })
      return
    }

    const draft = this.getOrCreateDraft(coords.explicitTurn, coords.explicitStep, event)
    draft.latestSeq = Math.max(draft.latestSeq, event.seq)
    draft.final = true
    if (!visible) {
      if (draft.itemIndex !== null) this.items[draft.itemIndex] = null
      return
    }
    if (draft.itemIndex === null) {
      draft.itemIndex = this.items.length
      draft.firstSeq = event.seq
      draft.firstTime = event.time
      this.items.push(buildAssistantItem(draft, content, status, event))
    } else {
      this.items[draft.itemIndex] = buildAssistantItem(draft, content, status, event)
    }
  }

  private flushOpenAssistantDrafts(): void {
    const activeKey =
      this.currentTurn !== null && this.currentStep?.turn === this.currentTurn
        ? assistantDraftKey(this.currentStep.turn, this.currentStep.step)
        : null
    for (const [key, draft] of this.assistantDrafts) {
      if (draft.final || draft.itemIndex === null) continue
      const status: ConversationAssistantStatus =
        this.running && key === activeKey ? 'streaming' : 'interrupted'
      this.items[draft.itemIndex] = buildAssistantItem(
        draft,
        materializeDraftContent(draft),
        status,
      )
    }
  }

  private appendWaitingAssistantIfNeeded(): void {
    if (!this.running || this.currentTurn === null) return
    const turn = this.currentTurn
    const step = this.currentStep?.turn === turn ? this.currentStep : null
    const draft =
      step === null ? undefined : this.assistantDrafts.get(assistantDraftKey(step.turn, step.step))
    const submitted = this.submittedUsers.get(turn)
    const last = this.items.findLast(item => item?.turn === turn)
    const hasRunningActivity = this.items.some(
      item =>
        item?.turn === turn &&
        (item.type === 'tool' || item.type === 'command') &&
        item.status === 'running',
    )
    const hasFinalAnswer =
      last?.type === 'assistant' && (last.text.trim() !== '' || (last.images?.length ?? 0) > 0)

    if (
      submitted === undefined ||
      hasRunningActivity ||
      hasFinalAnswer ||
      draft?.final === true ||
      draft?.itemIndex != null
    ) {
      return
    }
    const retry =
      step !== null && this.pendingRetry?.turn === step.turn && this.pendingRetry.step === step.step
        ? this.pendingRetry
        : undefined
    const latestSeq = Math.max(
      submitted.seq,
      draft?.latestSeq ?? step?.seq ?? last?.seq ?? submitted.seq,
      retry?.seq ?? 0,
    )
    this.items.push({
      type: 'assistant',
      seq: step?.seq ?? submitted.seq,
      latestSeq,
      time: step?.time ?? submitted.time,
      turn,
      step: step?.step ?? null,
      text: '',
      status: 'waiting',
      ...(retry === undefined ? {} : { retry: retry.state }),
    })
  }

  private isRedundantCompactContext(seq: number): boolean {
    const data = this.eventBySeq.get(seq)?.data
    const source = isRecord(data) && isRecord(data.source) ? data.source : null
    if (source?.kind !== 'plugin' || source.plugin !== 'compact') return false
    let commandIndex: number | undefined
    if (typeof source.sourceCommandId === 'string') {
      commandIndex = this.commandItemIndexes.get(source.sourceCommandId)
    } else if (typeof source.compactionId === 'string') {
      commandIndex = this.autoCompactionItemIndexes.get(source.compactionId)
    }
    const command = commandIndex === undefined ? undefined : this.items[commandIndex]
    return command?.type === 'command' && command.status === 'success'
  }

  private isLastAssistantInTurn(index: number, turn: number): boolean {
    for (let cursor = index + 1; cursor < this.items.length; cursor += 1) {
      const candidate = this.items[cursor]
      if (candidate?.type === 'assistant' && candidate.turn === turn) return false
    }
    return true
  }

  private finalizeItems(): void {
    const fileReferences = projectSessionFileReferences(this.events)
    for (let index = 0; index < this.items.length; index += 1) {
      const item = this.items[index]
      if (item === null || item === undefined) continue

      if (item.type === 'context' && this.isRedundantCompactContext(item.seq)) {
        this.items[index] = null
        continue
      }
      if (
        item.type === 'command' &&
        item.name === 'compact' &&
        item.status === 'running' &&
        !this.running &&
        this.autoCompactionItemIndexes.get(item.commandId) === index
      ) {
        this.items[index] = { ...item, status: 'error', summary: '上下文压缩已中断' }
        continue
      }
      if (item.type === 'assistant' && item.status === 'settled') {
        const files = fileReferences.get(item.latestSeq)
        const turnImages =
          item.turn === null ? undefined : this.turnDeliverableImages.get(item.turn)
        const mergedImages =
          item.turn !== null &&
          turnImages !== undefined &&
          turnImages.length > 0 &&
          this.isLastAssistantInTurn(index, item.turn)
            ? mergeAssistantImages(item.images, turnImages)
            : item.images
        if (files !== undefined || mergedImages !== item.images) {
          this.items[index] = {
            ...item,
            ...(files === undefined ? {} : { files }),
            ...(mergedImages === undefined ? {} : { images: mergedImages }),
          }
        }
        continue
      }
      if (item.type === 'tool' && item.status === 'running') {
        if (this.running && this.currentTurn !== null && item.turn === this.currentTurn) continue
        this.items[index] = { ...item, status: 'interrupted' }
      }
    }
  }
}

/**
 * 从同一份规范化会话日志生成面向对话阅读的结构化条目序列。
 */
export function projectConversation(
  input: unknown,
  options: ConversationProjectionOptions = {},
): ConversationProjectionItem[] {
  const events = normalizeSessionEvents(input)
  return new ConversationProjector(events, options.running === true).project()
}
