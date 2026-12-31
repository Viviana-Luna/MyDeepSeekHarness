/**
 * ACP 单会话轮次与选项切换 Hook：负责发送提示词、中止轮次、双通道审批答复，以及模型/推理强度/模式切换。
 * 运行在 renderer；仅调用 `acp-client.ts` 与传入的状态写入器，不独立持有订阅资源。
 */
import { useCallback, useMemo, useRef, type Dispatch, type SetStateAction } from 'react'
import {
  cancelAcpTurn,
  readAcpQueueItem,
  respondAcpInteraction,
  respondAcpPermission,
  selectAcpMode,
  selectAcpModel,
  selectAcpThoughtLevel,
  sendAcpPrompt,
  setAcpTurbo,
  updateAcpQueue,
} from './acp-client.ts'
import type { AcpSessionStore } from './acp-session-store.ts'
import {
  formatAcpError,
  resolveAcpModelEfforts,
  type AcpImageAttachment,
  type AcpInteractionAnswerItem,
  type AcpQueueAction,
  type AcpQueuedPromptPayload,
  type AcpSendPromptOptions,
} from './acp-types.ts'

interface ThoughtLevelPendingState {
  readonly generations: Map<string, number>
  readonly baselines: Map<string, string | null>
  readonly modelGenerations: Map<string, number>
}

function invalidatePendingThoughtLevel(state: ThoughtLevelPendingState, sessionId: string): void {
  state.generations.set(sessionId, (state.generations.get(sessionId) ?? 0) + 1)
  state.baselines.delete(sessionId)
}

async function applyOptimisticThoughtLevel(
  sessionStore: AcpSessionStore,
  state: ThoughtLevelPendingState,
  sessionId: string,
  thoughtLevelId: string,
): Promise<void> {
  const current = sessionStore.getSession(sessionId)?.summary
  const generation = (state.generations.get(sessionId) ?? 0) + 1
  state.generations.set(sessionId, generation)
  if (current !== undefined && !state.baselines.has(sessionId)) {
    state.baselines.set(sessionId, current.currentThoughtLevelId ?? null)
  }
  if (current !== undefined && current.currentThoughtLevelId !== thoughtLevelId) {
    sessionStore.patchSummary(sessionId, { ...current, currentThoughtLevelId: thoughtLevelId })
  }
  try {
    const finalSummary = await selectAcpThoughtLevel(sessionId, thoughtLevelId)
    if (state.generations.get(sessionId) !== generation) return
    state.baselines.delete(sessionId)
    sessionStore.patchSummary(sessionId, finalSummary)
  } catch (cause) {
    // 过期代次的失败不再覆盖已提交的新选择，也不弹误导性错误提示。
    if (state.generations.get(sessionId) !== generation) return
    const rollbackLevel = state.baselines.get(sessionId)
    state.baselines.delete(sessionId)
    const latest = sessionStore.getSession(sessionId)?.summary
    if (latest !== undefined && rollbackLevel !== undefined) {
      sessionStore.patchSummary(sessionId, { ...latest, currentThoughtLevelId: rollbackLevel })
    }
    throw cause
  }
}

async function applyModelSelectionStep(options: {
  readonly sessionStore: AcpSessionStore
  readonly state: ThoughtLevelPendingState
  readonly sessionId: string
  readonly modelId: string
  readonly thoughtLevelId?: string | null | undefined
}): Promise<void> {
  const { sessionStore, state, sessionId, modelId, thoughtLevelId } = options
  const modelGen = (state.modelGenerations.get(sessionId) ?? 0) + 1
  state.modelGenerations.set(sessionId, modelGen)
  let next = sessionStore.getSession(sessionId)?.summary
  if (!next || next.currentModelId !== modelId) {
    invalidatePendingThoughtLevel(state, sessionId)
    next = await selectAcpModel(sessionId, modelId)
    if (state.modelGenerations.get(sessionId) !== modelGen) return
    sessionStore.patchSummary(sessionId, next)
  }
  if (thoughtLevelId && next.currentThoughtLevelId !== thoughtLevelId) {
    const activeModel = next.availableModels.find(item => item.id === next!.currentModelId)
    const supported = resolveAcpModelEfforts(activeModel, next.availableThoughtLevels ?? [])
    if (supported.some(item => item.id === thoughtLevelId)) {
      await applyOptimisticThoughtLevel(sessionStore, state, sessionId, thoughtLevelId)
    }
  }
}

function useAcpOptionActions(
  runGuarded: (
    work: () => Promise<unknown>,
    fallback: string,
    clearPrevious?: boolean,
  ) => Promise<boolean>,
  sessionStore: AcpSessionStore,
) {
  const pendingThoughtRef = useRef<ThoughtLevelPendingState>({
    generations: new Map(),
    baselines: new Map(),
    modelGenerations: new Map(),
  })

  const changeModel = useCallback(
    (sessionId: string, modelId: string) =>
      runGuarded(async () => {
        const modelGen = (pendingThoughtRef.current.modelGenerations.get(sessionId) ?? 0) + 1
        pendingThoughtRef.current.modelGenerations.set(sessionId, modelGen)
        invalidatePendingThoughtLevel(pendingThoughtRef.current, sessionId)
        const updated = await selectAcpModel(sessionId, modelId)
        if (pendingThoughtRef.current.modelGenerations.get(sessionId) !== modelGen) return
        sessionStore.patchSummary(sessionId, updated)
      }, '切换 ACP 模型失败').then(() => undefined),
    [runGuarded, sessionStore],
  )

  const changeThoughtLevel = useCallback(
    (sessionId: string, thoughtLevelId: string) =>
      runGuarded(
        () =>
          applyOptimisticThoughtLevel(
            sessionStore,
            pendingThoughtRef.current,
            sessionId,
            thoughtLevelId,
          ),
        '切换 ACP 推理强度失败',
      ).then(() => undefined),
    [runGuarded, sessionStore],
  )

  const changeModelSelection = useCallback(
    (sessionId: string, modelId: string, thoughtLevelId?: string | null) =>
      runGuarded(
        () =>
          applyModelSelectionStep({
            sessionStore,
            state: pendingThoughtRef.current,
            sessionId,
            modelId,
            thoughtLevelId,
          }),
        '切换 ACP 模型或推理强度失败',
      ).then(() => undefined),
    [runGuarded, sessionStore],
  )

  const changeMode = useCallback(
    (sessionId: string, modeId: string) =>
      runGuarded(async () => {
        if (sessionStore.getSession(sessionId)?.summary.turbo) {
          sessionStore.patchSummary(sessionId, await setAcpTurbo(sessionId, false))
        }
        sessionStore.patchSummary(sessionId, await selectAcpMode(sessionId, modeId))
      }, '切换 ACP 模式失败').then(() => undefined),
    [runGuarded, sessionStore],
  )

  const changeTurbo = useCallback(
    (sessionId: string, enabled: boolean) =>
      runGuarded(async () => {
        sessionStore.patchSummary(sessionId, await setAcpTurbo(sessionId, enabled))
      }, '切换 ACP Turbo 模式失败').then(() => undefined),
    [runGuarded, sessionStore],
  )

  return useMemo(
    () => ({ changeModel, changeThoughtLevel, changeModelSelection, changeMode, changeTurbo }),
    [changeMode, changeModel, changeModelSelection, changeThoughtLevel, changeTurbo],
  )
}

function useAcpQueueActions(setError: Dispatch<SetStateAction<string | null>>) {
  const updateQueue = useCallback(
    async (input: {
      readonly sessionId: string
      readonly itemId: string
      readonly action: AcpQueueAction
      readonly text?: string | null
      readonly targetIndex?: number | null
    }): Promise<boolean> => {
      try {
        return await updateAcpQueue(input)
      } catch (cause) {
        setError(formatAcpError(cause, '更新排队消息失败'))
        return false
      }
    },
    [setError],
  )

  const readQueueItem = useCallback(
    async (input: {
      readonly sessionId: string
      readonly itemId: string
    }): Promise<AcpQueuedPromptPayload | null> => {
      try {
        return await readAcpQueueItem(input)
      } catch (cause) {
        setError(formatAcpError(cause, '读取排队消息附件失败'))
        return null
      }
    },
    [setError],
  )

  return useMemo(() => ({ updateQueue, readQueueItem }), [readQueueItem, updateQueue])
}

/** 构造单会话内的发送、停止、双通道审批与模型/推理强度/模式切换动作。 */
export function useAcpTurnActions(
  sessionStore: AcpSessionStore,
  setError: Dispatch<SetStateAction<string | null>>,
) {
  const runGuarded = useCallback(
    async (
      work: () => Promise<unknown>,
      fallback: string,
      clearPrevious = false,
    ): Promise<boolean> => {
      if (clearPrevious) setError(null)
      try {
        await work()
        return true
      } catch (cause) {
        setError(formatAcpError(cause, fallback))
        return false
      }
    },
    [setError],
  )

  const sendPrompt = useCallback(
    (
      sessionId: string,
      text: string,
      images?: readonly AcpImageAttachment[],
      options?: boolean | AcpSendPromptOptions,
    ) =>
      runGuarded(() => sendAcpPrompt(sessionId, text, images, options), '发送 ACP 消息失败', true),
    [runGuarded],
  )

  const queueActions = useAcpQueueActions(setError)

  const cancelTurn = useCallback(
    (sessionId: string) =>
      runGuarded(() => cancelAcpTurn(sessionId), '中止 ACP 轮次失败').then(() => undefined),
    [runGuarded],
  )

  const answerPermission = useCallback(
    (sessionId: string, requestId: string, optionId: string | null) =>
      runGuarded(
        () => respondAcpPermission({ sessionId, requestId, optionId }),
        '提交 ACP 权限答复失败',
      ).then(() => undefined),
    [runGuarded],
  )

  const answerInteraction = useCallback(
    (input: {
      readonly sessionId: string
      readonly interactionId: string
      readonly cancelled: boolean
      readonly answers: readonly AcpInteractionAnswerItem[]
    }) =>
      runGuarded(() => respondAcpInteraction(input), '提交工具确认卡答复失败').then(
        () => undefined,
      ),
    [runGuarded],
  )

  const optionActions = useAcpOptionActions(runGuarded, sessionStore)

  return useMemo(
    () => ({
      sendPrompt,
      ...queueActions,
      cancelTurn,
      answerPermission,
      answerInteraction,
      ...optionActions,
    }),
    [sendPrompt, queueActions, cancelTurn, answerPermission, answerInteraction, optionActions],
  )
}
