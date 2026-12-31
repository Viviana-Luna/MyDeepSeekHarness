/**
 * 原生会话投影引用稳定器：按条目稳定键比对新旧 `ConversationProjectionItem`，
 * 内容未变化的历史消息、工具调用与命令项沿用原对象引用，让 `React.memo` 在流式分片期间真正命中。
 * 运行在 renderer；仅维护组件级上次投影映射，无外部副作用。
 */
import { useMemo, useRef } from 'react'
import type {
  ConversationAssistantContentBlock,
  ConversationContextCatalogEntry,
  ConversationContextSection,
  ConversationProjectionItem,
  ConversationRetryState,
} from '../../../../shared/session-projection.js'

/** 计算单条原生会话投影项的稳定渲染键。 */
export function conversationItemKey(item: ConversationProjectionItem): string {
  if (item.type === 'assistant' && item.turn !== null && item.step !== null) {
    return `assistant-${String(item.turn)}-${String(item.step)}`
  }
  if (item.type === 'tool' && item.callId !== null) return `tool-${item.callId}`
  if (item.type === 'command') return `command-${item.commandId}`
  return `${item.type}-${String(item.seq)}`
}

function stringArraysEqual(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined || left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

function retryEqual(
  left: ConversationRetryState | undefined,
  right: ConversationRetryState | undefined,
): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined) return false
  return (
    left.retryId === right.retryId &&
    left.attempt === right.attempt &&
    left.maxAttempts === right.maxAttempts &&
    left.nextAt === right.nextAt &&
    left.started === right.started &&
    left.message === right.message
  )
}

function assistantBlocksEqual(
  left: readonly ConversationAssistantContentBlock[] | undefined,
  right: readonly ConversationAssistantContentBlock[] | undefined,
): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined || left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!
    const b = right[index]!
    if (
      a.type !== b.type ||
      a.index !== b.index ||
      a.text !== b.text ||
      a.complete !== b.complete
    ) {
      return false
    }
  }
  return true
}

function contextEntriesEqual(
  left: readonly ConversationContextCatalogEntry[] | undefined,
  right: readonly ConversationContextCatalogEntry[] | undefined,
): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined || left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (
      left[index]!.name !== right[index]!.name ||
      left[index]!.description !== right[index]!.description
    ) {
      return false
    }
  }
  return true
}

function contextSectionsEqual(
  left: readonly ConversationContextSection[] | undefined,
  right: readonly ConversationContextSection[] | undefined,
): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined || left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index]!.name !== right[index]!.name || left[index]!.text !== right[index]!.text) {
      return false
    }
  }
  return true
}

function attachmentsEqual<T extends { readonly attachmentId: string; readonly name: string }>(
  left: readonly T[] | undefined,
  right: readonly T[] | undefined,
): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined || left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (
      left[index]!.attachmentId !== right[index]!.attachmentId ||
      left[index]!.name !== right[index]!.name
    ) {
      return false
    }
  }
  return true
}

function isProjectionItemEqual(
  prev: ConversationProjectionItem,
  next: ConversationProjectionItem,
): boolean {
  if (prev === next) return true
  if (
    prev.type !== next.type ||
    prev.seq !== next.seq ||
    prev.time !== next.time ||
    prev.turn !== next.turn
  ) {
    return false
  }
  if (prev.type === 'tool' && next.type === 'tool') {
    return (
      prev.latestSeq === next.latestSeq &&
      prev.endTime === next.endTime &&
      prev.callId === next.callId &&
      prev.name === next.name &&
      prev.summary === next.summary &&
      prev.argumentsText === next.argumentsText &&
      prev.resultText === next.resultText &&
      prev.status === next.status &&
      prev.isError === next.isError
    )
  }
  if (prev.type === 'command' && next.type === 'command') {
    return (
      prev.commandId === next.commandId &&
      prev.name === next.name &&
      prev.latestSeq === next.latestSeq &&
      prev.status === next.status &&
      prev.summary === next.summary &&
      prev.details === next.details
    )
  }
  if (prev.type === 'assistant' && next.type === 'assistant') {
    return (
      prev.step === next.step &&
      prev.latestSeq === next.latestSeq &&
      prev.status === next.status &&
      prev.text === next.text &&
      prev.messageId === next.messageId &&
      retryEqual(prev.retry, next.retry) &&
      assistantBlocksEqual(prev.blocks, next.blocks) &&
      stringArraysEqual(prev.files, next.files)
    )
  }
  if (prev.type === 'user' && next.type === 'user') {
    return (
      prev.step === next.step &&
      prev.text === next.text &&
      attachmentsEqual(prev.images, next.images) &&
      attachmentsEqual(prev.fileAttachments, next.fileAttachments)
    )
  }
  if (prev.type === 'context' && next.type === 'context') {
    return (
      prev.role === next.role &&
      prev.sourceLabel === next.sourceLabel &&
      prev.form === next.form &&
      prev.summary === next.summary &&
      prev.text === next.text &&
      stringArraysEqual(prev.paths, next.paths) &&
      contextEntriesEqual(prev.entries, next.entries) &&
      contextSectionsEqual(prev.sections, next.sections)
    )
  }
  if ((prev.type === 'error' || prev.type === 'warning') && prev.type === next.type) {
    return prev.message === next.message && prev.code === next.code
  }
  return false
}

/** 保持内容未变的投影项沿用既有对象引用，避免流式更新击穿历史行的 `React.memo`。 */
export function useStableConversationProjection(
  items: readonly ConversationProjectionItem[],
): readonly ConversationProjectionItem[] {
  const prevByKeyRef = useRef<Map<string, ConversationProjectionItem>>(new Map())
  return useMemo(() => {
    const prevByKey = prevByKeyRef.current
    const nextByKey = new Map<string, ConversationProjectionItem>()
    const stable: ConversationProjectionItem[] = []
    for (const item of items) {
      const key = conversationItemKey(item)
      const previous = prevByKey.get(key)
      const chosen =
        previous !== undefined && isProjectionItemEqual(previous, item) ? previous : item
      nextByKey.set(key, chosen)
      stable.push(chosen)
    }
    prevByKeyRef.current = nextByKey
    return stable
  }, [items])
}
