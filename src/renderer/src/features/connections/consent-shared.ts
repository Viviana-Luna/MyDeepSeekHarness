/**
 * 交互授权卡片共用基础设施：运行在 renderer，提供 Base64URL 载荷解码、单选问题校验、
 * Markdown 元信息行解析、按钮语义归类与统一的授权提交状态机。
 * 通过 `useWorkspaceStore().respondPendingInteraction` 回传决定，不持有连接或原生资源。
 */
import { useState } from 'react'
import { useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import type { DesktopPendingInteraction, DesktopQuestionItem } from '../../platform/contracts.ts'

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/u
const LIST_BULLET_PREFIX = /^\s*-\s+/u

/** 授权按钮的视觉与行为语义分类。 */
export type ConsentOptionTone = 'deny' | 'session' | 'once'

/** 单次交互授权提交流程的状态与触发器。 */
export interface ConsentDecisionState {
  readonly pendingLabel: string | null
  readonly isBusy: boolean
  readonly error: string | null
  submitDecision(label: string): Promise<void>
}

/** 授权提交流程的配置参数。 */
export interface ConsentDecisionOptions {
  readonly sessionId: string
  readonly requestKey: string
  readonly questionId: string
  readonly invalidReasonMessage: string
  readonly expiredReasonMessage: string
}

/** 将受限字符集的 Base64URL 文本安全解码为 UTF-8 字符串；字符非法时返回空串。 */
export function decodeBase64UrlUtf8(encoded: string): string {
  if (!BASE64URL_PATTERN.test(encoded)) return ''
  const standard = encoded.replaceAll('-', '+').replaceAll('_', '/')
  const padded = standard.padEnd(Math.ceil(standard.length / 4) * 4, '=')
  const rawBinary = atob(padded)
  const bytes = new Uint8Array(rawBinary.length)
  for (let index = 0; index < rawBinary.length; index += 1) {
    bytes[index] = rawBinary.charCodeAt(index)
  }
  return new TextDecoder().decode(bytes)
}

/** 提取符合前缀约束的单题单选确认问题；格式或选项不合法时返回 null。 */
export function extractConsentQuestion(
  interaction: DesktopPendingInteraction,
  idPrefix: string,
): DesktopQuestionItem | null {
  if (interaction.kind !== 'question' || interaction.questions.length !== 1) return null
  const [question] = interaction.questions
  if (!question || !question.id.startsWith(idPrefix)) return null
  if (question.multiSelect === true || !question.options?.length) return null
  return question
}

/** 从 Markdown 详情头部剥离列表符号并过滤空行与指定前缀行，返回展示用元信息列表。 */
export function parseBulletMetaLines(
  sectionText: string,
  excludedPrefixes: readonly string[] = [],
): string[] {
  const result: string[] = []
  for (const rawLine of sectionText.split(/\r?\n/u)) {
    const cleaned = rawLine.replace(LIST_BULLET_PREFIX, '').trim()
    if (!cleaned) continue
    if (excludedPrefixes.some(prefix => cleaned.startsWith(prefix))) continue
    result.push(cleaned)
  }
  return result
}

/** 按按钮文案判定授权动作档位：拒绝、会话级放行或单次放行。 */
export function resolveConsentOptionTone(
  label: string,
  treatCancelAsDeny = false,
): ConsentOptionTone {
  if (label === '拒绝') return 'deny'
  if (treatCancelAsDeny && label.includes('取消')) return 'deny'
  if (label.includes('本次会话')) return 'session'
  return 'once'
}

/** 管理交互授权卡片的提交锁、点击态与失败反馈，防止重复提交。 */
export function useConsentDecision(options: ConsentDecisionOptions): ConsentDecisionState {
  const workspaceStore = useWorkspaceStore()
  const [pendingLabel, setPendingLabel] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const isBusy = pendingLabel !== null

  const submitDecision = async (label: string) => {
    if (isBusy) return
    setPendingLabel(label)
    setError(null)
    try {
      const receipt = await workspaceStore.respondPendingInteraction({
        kind: 'question',
        sessionId: options.sessionId,
        key: options.requestKey,
        answers: [{ id: options.questionId, selected: [label] }],
      })
      if (!receipt.accepted) {
        setPendingLabel(null)
        setError(
          receipt.reason === 'bad-response'
            ? options.invalidReasonMessage
            : options.expiredReasonMessage,
        )
      }
    } catch (caught) {
      setPendingLabel(null)
      setError(caught instanceof Error ? caught.message : '授权提交失败')
    }
  }

  return { pendingLabel, isBusy, error, submitDecision }
}
