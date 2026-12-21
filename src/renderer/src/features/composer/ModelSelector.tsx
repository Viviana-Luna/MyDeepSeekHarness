/**
 * 输入区模型菜单：单层直选模型，并在弹窗底部通过共用星云滑块调节当前模型的推理等级。
 * 运行在 renderer；不持有持久化资源，关闭或卸载时自动清理弹窗状态。
 */
import { Check, ChevronUp, LoaderCircle, RefreshCw, Sparkles } from 'lucide-react'
import { GlassTextSwap } from 'my-liquid-glass-ui'
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type {
  ModelCatalogModel,
  ModelSelection,
  SessionModels,
} from '../../domain/session-controls.ts'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { AnchoredMenu } from '../../shared/ui/AnchoredMenu.tsx'
import { GlassControlLayer } from '../../shared/ui/GlassControlSurface.tsx'
import type { ReasoningEffortChoice } from '../../shared/ui/ReasoningEffortSlider.tsx'
import { ProviderBrandIcon } from '../settings/ProviderBrandIcon.tsx'
import { GlassModelReasoningCard } from './GlassModelReasoningCard.tsx'
import styles from './ComposerControls.module.css'

function isCurrent(
  current: ModelSelection | undefined,
  provider: string,
  model: ModelCatalogModel,
): boolean {
  return current?.provider === provider && current.model === model.id
}

function effortName(model: ModelCatalogModel, effort: string | undefined): string {
  return model.reasoning?.efforts.find(option => option.id === effort)?.name ?? effort ?? '默认'
}

function selectionFor(
  provider: string,
  model: ModelCatalogModel,
  effort: string | undefined,
): ModelSelection {
  return { provider, model: model.id, ...(effort === undefined ? {} : { reasoningEffort: effort }) }
}

/** 为指定模型生成供星云滑块使用的有序推理档位；不支持推理等级时返回空数组。 */
function buildModelEffortChoices(model: ModelCatalogModel): readonly ReasoningEffortChoice[] {
  const reasoning = model.reasoning
  if (!reasoning || reasoning.efforts.length === 0) return []
  const items: ReasoningEffortChoice[] = reasoning.efforts.map(option => ({
    id: option.id,
    label: option.name,
    description: option.description,
  }))
  if (reasoning.defaultEffort !== undefined) return items
  // 仅当同组档位本身携带说明文案时才为「默认」附带说明，避免滑过默认档时滑块卡片高度突增引起弹窗上下跳动。
  const hasPeerDescription = items.some(
    item => item.description !== undefined && item.description !== '',
  )
  return [
    {
      id: undefined,
      label: '默认',
      ...(hasPeerDescription ? { description: '使用提供商的默认推理等级' } : {}),
    },
    ...items,
  ]
}

/** 切换目标模型时优先保留当前兼容的推理等级，否则落回目标模型默认档位。 */
function resolveTargetEffort(
  model: ModelCatalogModel,
  currentEffort: string | undefined,
): string | undefined {
  const reasoning = model.reasoning
  if (!reasoning || reasoning.efforts.length === 0) return undefined
  if (
    currentEffort !== undefined &&
    reasoning.efforts.some(option => option.id === currentEffort)
  ) {
    return currentEffort
  }
  return reasoning.defaultEffort
}

function ModelRows({
  directory,
  blocked,
  onSelect,
}: {
  readonly directory: SessionModels
  readonly blocked: boolean
  readonly onSelect: (selection: ModelSelection) => void
}) {
  return (
    <div className={styles.modelList}>
      {directory.failures.map(failure => (
        <p className={styles.menuError} role="alert" key={failure.id}>
          {failure.name}：{failure.message}
        </p>
      ))}
      {directory.groups.map(provider => (
        <section
          className={styles.modelGroup}
          role="group"
          aria-label={provider.name}
          key={provider.id}
        >
          <h3>
            <ProviderBrandIcon providerId={provider.id} displayName={provider.name} size="sm" />
            <span className={styles.providerGroupName}>{provider.name}</span>
          </h3>
          {provider.models.map(model => {
            const current = isCurrent(directory.current, provider.id, model)
            const hasEfforts = (model.reasoning?.efforts.length ?? 0) > 0
            const displayEffort =
              (current ? directory.current.reasoningEffort : undefined) ??
              model.reasoning?.defaultEffort
            return (
              <button
                className={styles.modelOption}
                type="button"
                role="menuitemradio"
                aria-label={model.name}
                aria-checked={current}
                title={model.description ?? model.name}
                disabled={blocked}
                key={model.id}
                onClick={() => {
                  const targetEffort = current
                    ? displayEffort
                    : resolveTargetEffort(model, directory.current.reasoningEffort)
                  onSelect(selectionFor(provider.id, model, targetEffort))
                }}
              >
                <span className={styles.modelName}>{model.name}</span>
                {hasEfforts && (
                  <span className={styles.rowEffort}>{effortName(model, displayEffort)}</span>
                )}
                <Check
                  size={14}
                  aria-hidden="true"
                  className={current ? styles.selectedCheck : styles.hiddenCheck}
                />
              </button>
            )
          })}
        </section>
      ))}
      {directory.groups.every(provider => provider.models.length === 0) && (
        <p className={styles.empty}>暂无可选模型，请先在设置中配置提供商。</p>
      )}
    </div>
  )
}

function ModelMenuStatus({
  error,
  canRetry,
  loading,
  onRetry,
}: {
  readonly error: string | null
  readonly canRetry: boolean
  readonly loading: boolean
  readonly onRetry: () => void
}) {
  return (
    <>
      {error !== null && (
        <div className={styles.menuError} role="alert">
          <span>{error}</span>
          {canRetry && (
            <button
              type="button"
              role="menuitem"
              onClick={event => {
                // 请求开始后重试项会卸载，先把焦点交给仍在的菜单。
                event.currentTarget.closest<HTMLElement>('[role="menu"]')?.focus()
                onRetry()
              }}
            >
              <RefreshCw size={13} aria-hidden="true" />
              重试
            </button>
          )}
        </div>
      )}
      {loading && (
        <p className={styles.empty} role="status">
          正在读取模型列表…
        </p>
      )}
    </>
  )
}

function useModelSelectorDraft(options: {
  readonly disabled: boolean
  readonly dismiss: () => void
  readonly openRef: { current: boolean }
  readonly pendingOpenRef: { current: boolean }
  readonly setOpen: (open: boolean) => void
  readonly setDraftError: (error: string | null) => void
}) {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const [preparingSession, setPreparingSession] = useState(false)
  const { disabled, dismiss, openRef, pendingOpenRef, setOpen, setDraftError } = options

  useEffect(() => {
    if (disabled) {
      dismiss()
      return
    }
    if (pendingOpenRef.current && snapshot.selectedSessionId !== null) {
      pendingOpenRef.current = false
      setDraftError(null)
      return
    }
    dismiss()
  }, [dismiss, snapshot.selectedSessionId, disabled, pendingOpenRef, setDraftError])

  const openDraftModels = useCallback(async () => {
    if (preparingSession || snapshot.creatingSession) return
    openRef.current = true
    pendingOpenRef.current = true
    setDraftError(null)
    setPreparingSession(true)
    setOpen(true)
    try {
      const sessionId = await store.ensureComposerSession?.()
      if (!openRef.current) return
      if (sessionId === null || sessionId === undefined) {
        pendingOpenRef.current = false
        setDraftError(store.getSnapshot?.()?.error ?? '无法创建新会话以读取模型列表')
        return
      }
      void store.loadSessionModels(false, sessionId)
    } finally {
      setPreparingSession(false)
    }
  }, [
    openRef,
    pendingOpenRef,
    preparingSession,
    setDraftError,
    setOpen,
    snapshot.creatingSession,
    store,
  ])

  return { preparingSession, openDraftModels }
}

function renderModelTriggerIcon(
  busy: boolean,
  providerId: string | undefined,
  providerName: string | undefined,
) {
  if (busy) return <LoaderCircle className="spin" size={14} aria-hidden="true" />
  if (providerId !== undefined && providerId !== '') {
    return (
      <ProviderBrandIcon
        providerId={providerId}
        displayName={providerName ?? providerId}
        size="sm"
      />
    )
  }
  return <Sparkles size={14} aria-hidden="true" />
}

function ModelTriggerButton({
  triggerRef,
  open,
  busy,
  disabled,
  providerId,
  providerName,
  label,
  modelLabel,
  effort,
  onClick,
}: {
  readonly triggerRef: RefObject<HTMLButtonElement | null>
  readonly open: boolean
  readonly busy: boolean
  readonly disabled: boolean
  readonly providerId: string | undefined
  readonly providerName: string | undefined
  readonly label: string
  readonly modelLabel: string
  readonly effort: string | undefined
  readonly onClick: () => void
}) {
  return (
    <button
      ref={triggerRef}
      data-glass-host=""
      className={`${styles.trigger} ${styles.modelTrigger} ${styles.glassModelTrigger}`}
      type="button"
      aria-haspopup="menu"
      aria-expanded={open}
      aria-busy={busy}
      aria-label={`模型：${label}`}
      disabled={disabled}
      title={`模型：${label}`}
      onClick={onClick}
    >
      <GlassControlLayer disabled={disabled} active={open} />
      {renderModelTriggerIcon(busy, providerId, providerName)}
      <span className={styles.glassTriggerLabel} data-model-label="">
        <GlassTextSwap text={modelLabel} className={styles.glassTriggerSwap ?? ''} />
        {effort !== undefined && (
          <>
            <span className={styles.triggerDot} aria-hidden="true">
              ·
            </span>
            <span className={styles.triggerEffort}>{effort}</span>
          </>
        )}
      </span>
      <ChevronUp className={open ? styles.chevronOpen : undefined} size={13} aria-hidden="true" />
    </button>
  )
}

/** 打开单层模型列表并在底部提供推理等级滑块；点选模型即刻切换，拖动滑块留在菜单内实时调节。 */
export function ModelSelector({ disabled = false }: { readonly disabled?: boolean }) {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const [open, setOpen] = useState(false)
  const [draftError, setDraftError] = useState<string | null>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const openRef = useRef(false)
  const pendingOpenRef = useRef(false)
  const directory = snapshot.sessionModels
  const current = directory?.current
  const provider = directory?.groups.find(group => group.id === current?.provider)
  const model = provider?.models.find(option => option.id === current?.model)

  const dismiss = useCallback(() => {
    openRef.current = false
    pendingOpenRef.current = false
    setOpen(false)
    setDraftError(null)
  }, [])
  const { preparingSession, openDraftModels } = useModelSelectorDraft({
    disabled,
    dismiss,
    openRef,
    pendingOpenRef,
    setOpen,
    setDraftError,
  })
  const busyLoading = snapshot.loadingSessionModels || preparingSession
  const initialLoading = busyLoading && directory === null
  const modelLabel = model?.name ?? current?.model ?? (busyLoading ? '读取模型…' : '选择模型')
  const effectiveEffort = current?.reasoningEffort ?? model?.reasoning?.defaultEffort
  const effort = model?.reasoning ? effortName(model, effectiveEffort) : undefined
  const label = effort === undefined ? modelLabel : `${modelLabel} · ${effort}`
  const blocked =
    disabled || snapshot.selectingSessionModel || preparingSession || snapshot.creatingSession
  const effortChoices = useMemo(() => (model ? buildModelEffortChoices(model) : []), [model])

  const choose = async (selection: ModelSelection, closeOnSuccess: boolean) => {
    if (blocked) return
    const unchanged =
      current?.provider === selection.provider &&
      current.model === selection.model &&
      effectiveEffort === selection.reasoningEffort
    const ok = unchanged || (await store.selectSessionModel(selection, snapshot.selectedSessionId))
    if (ok && closeOnSuccess) {
      dismiss()
      triggerRef.current?.focus()
    }
  }
  const selectModel = (selection: ModelSelection) => {
    void choose(selection, true)
  }
  const selectEffort = (choice: ReasoningEffortChoice) => {
    if (!current || !model) return
    void choose(selectionFor(current.provider, model, choice.id), false)
  }
  const refresh = () => {
    if (snapshot.selectedSessionId === null) {
      void openDraftModels()
      return
    }
    void store.loadSessionModels(true, snapshot.selectedSessionId)
  }

  return (
    <div className={`${styles.control} ${styles.modelControl}`}>
      <ModelTriggerButton
        triggerRef={triggerRef}
        open={open}
        busy={initialLoading || snapshot.selectingSessionModel}
        disabled={disabled}
        providerId={current?.provider}
        providerName={provider?.name}
        label={label}
        modelLabel={modelLabel}
        effort={effort}
        onClick={() => {
          if (open) {
            dismiss()
            return
          }
          if (snapshot.selectedSessionId === null) {
            void openDraftModels()
            return
          }
          openRef.current = true
          setOpen(true)
          if (directory === null && !snapshot.loadingSessionModels) refresh()
        }}
      />
      <AnchoredMenu
        open={open}
        anchorRef={triggerRef}
        align="end"
        motion="morph"
        className={`${styles.menu} ${styles.modelMenu}`}
        label="选择模型"
        onDismiss={dismiss}
      >
        <ModelMenuStatus
          error={snapshot.sessionModelsError ?? draftError}
          canRetry={directory === null}
          loading={initialLoading}
          onRetry={refresh}
        />
        {directory && <ModelRows directory={directory} blocked={blocked} onSelect={selectModel} />}
        {directory && model && effortChoices.length > 0 && (
          <GlassModelReasoningCard
            choices={effortChoices}
            selectedId={effectiveEffort}
            disabled={blocked}
            onChange={selectEffort}
          />
        )}
        {directory !== null && !directory.routable && (
          <p className={styles.routeWarning} role="alert">
            当前提供商不可用，发送已暂停。
          </p>
        )}
      </AnchoredMenu>
    </div>
  )
}
