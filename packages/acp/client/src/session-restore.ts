/**
 * ACP 会话模型、推理强度与模式选型状态机及主动恢复控制器：运行在后台 Runtime。
 * 统一维护远端 configId、远端最近上报值、用户切换代次与启动/重绑遮蔽态，
 * 在 `session/resume`、`session/load` 或工作区重绑后按“先模型、后推理强度”同步回远端引擎。
 */
import type { AcpSessionSummary } from '../types.d.ts'
import type { CreateAcpSessionClientOptions } from './client-types.ts'
import type { ParsedSessionMetadata } from './update-normalizer.ts'

/** 会话启动或工作区重绑期间用于遮蔽远端中间默认值的目标选型。 */
export interface AcpSelectionMask {
  readonly modelId: string | null
  readonly thoughtLevelId: string | null
  readonly modelVersion: number
  readonly thoughtVersion: number
}

/** ACP 模型、推理强度或模式切换的标准化远端 RPC 描述。 */
export interface AcpControlRpcRequest {
  readonly method: string
  readonly params: Record<string, unknown>
}

/** 执行主动恢复时向 `LiveAcpSessionClient` 借用的最小底层操作集合。 */
export interface AcpSelectionRestoreHost {
  readonly isClosed: () => boolean
  readonly getSummary: () => AcpSessionSummary
  readonly sendControlDirect: (
    request: AcpControlRpcRequest,
    signal: AbortSignal,
  ) => Promise<ParsedSessionMetadata>
  readonly applyMetadataSilent: (meta: ParsedSessionMetadata) => void
  readonly setSummarySilent: (patch: Partial<AcpSessionSummary>) => void
  readonly signal: AbortSignal
}

function isModelSupported(summary: AcpSessionSummary, modelId: string): boolean {
  return (
    summary.availableModels.length === 0 ||
    summary.availableModels.some(item => item.id === modelId)
  )
}

function isThoughtLevelSupported(
  summary: AcpSessionSummary,
  thoughtLevelId: string,
  hasThoughtLevelControl: boolean,
): boolean {
  const availableLevels = summary.availableThoughtLevels ?? []
  if (availableLevels.length > 0) {
    return availableLevels.some(item => item.id === thoughtLevelId)
  }
  const activeModel = summary.availableModels.find(item => item.id === summary.currentModelId)
  if (activeModel?.efforts !== undefined) {
    return activeModel.efforts.some(item => item.id === thoughtLevelId)
  }
  return hasThoughtLevelControl
}

/** 维护单个活动 ACP 会话的远端选项配置标识、持久化目标选型与启动/重绑恢复状态。 */
export class AcpSelectionState {
  private modelConfigId: string | null = null
  private thoughtLevelConfigId: string | null = null
  private modeConfigId: string | null = null
  private remoteReportedModelId: string | null = null
  private remoteReportedThoughtLevelId: string | null = null
  private readonly persistedModelId: string | null
  private readonly persistedThoughtLevelId: string | null
  private modelChangeVersion = 0
  private thoughtChangeVersion = 0
  private mask: AcpSelectionMask | null = null

  /** 从历史恢复构造选项提取初始持久化模型与推理强度目标。 */
  constructor(
    options: Pick<
      CreateAcpSessionClientOptions,
      'resumeRemoteSessionId' | 'initialModelId' | 'initialThoughtLevelId' | 'cachedSnapshot'
    >,
  ) {
    if (!options.resumeRemoteSessionId) {
      this.persistedModelId = null
      this.persistedThoughtLevelId = null
      return
    }
    this.persistedModelId = options.initialModelId ?? options.cachedSnapshot?.currentModelId ?? null
    this.persistedThoughtLevelId =
      options.initialThoughtLevelId !== undefined
        ? options.initialThoughtLevelId
        : (options.cachedSnapshot?.currentThoughtLevelId ?? null)
  }

  /** 返回当前是否处于启动或重绑遮蔽窗口（期间远端中间默认值不得对外广播或落盘）。 */
  isMasked(): boolean {
    return this.mask !== null
  }

  /** 返回启动阶段是否需要执行持久化模型或推理强度恢复，并在需要时立即启用遮蔽。 */
  beginInitialRestore(): AcpSelectionMask | null {
    if (this.persistedModelId === null && this.persistedThoughtLevelId === null) return null
    const target: AcpSelectionMask = {
      modelId: this.persistedModelId,
      thoughtLevelId: this.persistedThoughtLevelId,
      modelVersion: 0,
      thoughtVersion: 0,
    }
    this.mask = target
    return target
  }

  /** 捕获工作区重绑前的当前会话选型快照，供重绑后恢复与中间态遮蔽使用。 */
  captureRebindTarget(summary: AcpSessionSummary): AcpSelectionMask | null {
    const modelId = summary.currentModelId
    const thoughtLevelId = summary.currentThoughtLevelId ?? null
    if (modelId === null && thoughtLevelId === null) return null
    return {
      modelId,
      thoughtLevelId,
      modelVersion: this.modelChangeVersion,
      thoughtVersion: this.thoughtChangeVersion,
    }
  }

  /** 在单次工作区重绑尝试前重置远端最近上报值并激活目标选型遮蔽。 */
  armRebindAttempt(target: AcpSelectionMask | null): void {
    this.remoteReportedModelId = null
    this.remoteReportedThoughtLevelId = null
    this.mask = target
  }

  /** 解除启动或重绑期间的中间态遮蔽。 */
  clearMask(): void {
    this.mask = null
  }

  /** 登记用户主动触发的模型切换代次，确保抢先操作优先于后台历史恢复。 */
  noteModelChange(): void {
    this.modelChangeVersion += 1
  }

  /** 登记用户主动触发的推理强度切换代次，确保抢先操作优先于后台历史恢复。 */
  noteThoughtLevelChange(): void {
    this.thoughtChangeVersion += 1
  }

  /** 吸收远端元数据中的配置项标识与远端实际生效的模型/推理强度。 */
  absorbMetadata(meta: ParsedSessionMetadata): void {
    if (meta.modelConfigId) this.modelConfigId = meta.modelConfigId
    if (meta.thoughtLevelConfigId) this.thoughtLevelConfigId = meta.thoughtLevelConfigId
    if (meta.modeConfigId) this.modeConfigId = meta.modeConfigId
    if (meta.currentModelId) this.remoteReportedModelId = meta.currentModelId
    if (meta.currentThoughtLevelId) {
      this.remoteReportedThoughtLevelId = meta.currentThoughtLevelId
    } else if (
      meta.hasConfigOptions &&
      meta.availableModels.length > 0 &&
      meta.availableThoughtLevels.length === 0
    ) {
      this.remoteReportedThoughtLevelId = null
    }
  }

  /** 在遮蔽窗口内对外呈现预期的模型与推理强度，避免界面与首帧快照闪现引擎默认值。 */
  maskSummary(summary: AcpSessionSummary): AcpSessionSummary {
    const mask = this.mask
    if (!mask) return summary
    const userChangedModel = this.modelChangeVersion > mask.modelVersion
    const userChangedThought = this.thoughtChangeVersion > mask.thoughtVersion
    const nextModelId =
      !userChangedModel && mask.modelId !== null ? mask.modelId : summary.currentModelId
    const nextThoughtLevelId =
      !userChangedModel && !userChangedThought && mask.thoughtLevelId !== null
        ? mask.thoughtLevelId
        : summary.currentThoughtLevelId
    if (
      nextModelId === summary.currentModelId &&
      nextThoughtLevelId === summary.currentThoughtLevelId
    ) {
      return summary
    }
    return {
      ...summary,
      currentModelId: nextModelId,
      currentThoughtLevelId: nextThoughtLevelId ?? null,
    }
  }

  /** 构造切换远端模型的 JSON-RPC 请求参数（优先 `session/set_config_option`，兼容旧 `session/set_model`）。 */
  buildModelRequest(modelId: string): AcpControlRpcRequest {
    return {
      method: this.modelConfigId ? 'session/set_config_option' : 'session/set_model',
      params: this.modelConfigId ? { configId: this.modelConfigId, value: modelId } : { modelId },
    }
  }

  /** 构造切换远端推理强度的 JSON-RPC 请求参数。 */
  buildThoughtLevelRequest(thoughtLevelId: string): AcpControlRpcRequest {
    return {
      method: 'session/set_config_option',
      params: { configId: this.thoughtLevelConfigId ?? 'thought_level', value: thoughtLevelId },
    }
  }

  /** 构造切换远端操作模式的 JSON-RPC 请求参数。 */
  buildModeRequest(modeId: string): AcpControlRpcRequest {
    return {
      method: this.modeConfigId ? 'session/set_config_option' : 'session/set_mode',
      params: this.modeConfigId ? { configId: this.modeConfigId, value: modeId } : { modeId },
    }
  }

  /** 按“先模型、后推理强度”的顺序向远端同步目标选型，不支持或失败时安静回退为远端默认值。 */
  async restore(target: AcpSelectionMask, host: AcpSelectionRestoreHost): Promise<void> {
    if (host.isClosed() || host.signal.aborted) return
    await this.restoreModelStep(target, host)
    if (host.isClosed() || host.signal.aborted) return
    await this.restoreThoughtLevelStep(target, host)
  }

  private async restoreModelStep(
    target: AcpSelectionMask,
    host: AcpSelectionRestoreHost,
  ): Promise<void> {
    if (
      !target.modelId ||
      this.modelChangeVersion > target.modelVersion ||
      this.remoteReportedModelId === target.modelId
    ) {
      return
    }
    if (!isModelSupported(host.getSummary(), target.modelId)) return
    try {
      const parsed = await host.sendControlDirect(
        this.buildModelRequest(target.modelId),
        host.signal,
      )
      host.applyMetadataSilent(parsed)
      if (!parsed.currentModelId) {
        this.remoteReportedModelId = target.modelId
        host.setSummarySilent({ currentModelId: target.modelId })
      }
    } catch {
      if (host.signal.aborted) throw host.signal.reason
    }
  }

  private async restoreThoughtLevelStep(
    target: AcpSelectionMask,
    host: AcpSelectionRestoreHost,
  ): Promise<void> {
    if (
      !target.thoughtLevelId ||
      this.modelChangeVersion > target.modelVersion ||
      this.thoughtChangeVersion > target.thoughtVersion ||
      this.remoteReportedThoughtLevelId === target.thoughtLevelId
    ) {
      return
    }
    const supported = isThoughtLevelSupported(
      host.getSummary(),
      target.thoughtLevelId,
      this.thoughtLevelConfigId !== null,
    )
    if (!supported) return
    try {
      const parsed = await host.sendControlDirect(
        this.buildThoughtLevelRequest(target.thoughtLevelId),
        host.signal,
      )
      host.applyMetadataSilent(parsed)
      if (!parsed.currentThoughtLevelId) {
        this.remoteReportedThoughtLevelId = target.thoughtLevelId
        host.setSummarySilent({ currentThoughtLevelId: target.thoughtLevelId })
      }
    } catch {
      if (host.signal.aborted) throw host.signal.reason
    }
  }
}
