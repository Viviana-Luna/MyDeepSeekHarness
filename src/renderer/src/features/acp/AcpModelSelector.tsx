/**
 * ACP 模型与推理等级选择器：复用公共星云滑块 `ReasoningEffortSlider`，
 * 以单层直选列表切换模型并在弹窗底部内嵌滑块调节当前模型的推理等级。
 * 运行在 renderer；无持久副作用。
 */
import { Check, ChevronUp, Sparkles } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AnchoredMenu } from '../../shared/ui/AnchoredMenu.tsx'
import { ElasticPress } from '../../shared/ui/ElasticPress.tsx'
import {
  ReasoningEffortSlider,
  type ReasoningEffortChoice,
} from '../../shared/ui/ReasoningEffortSlider.tsx'
import styles from '../composer/ComposerControls.module.css'
import {
  formatAcpQuotaBadge,
  formatAcpQuotaTooltip,
  localizeAcpThoughtLevel,
  resolveAcpModelEfforts,
  type AcpOptionItem,
} from './acp-types.ts'

function pickEffortForModel(input: {
  readonly preferCurrent: boolean
  readonly currentThoughtLevelId: string | null
  readonly defaultThoughtLevelId: string | null
  readonly efforts: readonly AcpOptionItem[]
}): AcpOptionItem | null {
  const { preferCurrent, currentThoughtLevelId, defaultThoughtLevelId, efforts } = input
  if (efforts.length === 0) return null
  if (preferCurrent && currentThoughtLevelId) {
    const matched = efforts.find(item => item.id === currentThoughtLevelId)
    if (matched) return matched
  }
  if (defaultThoughtLevelId) {
    const fallback = efforts.find(item => item.id === defaultThoughtLevelId)
    if (fallback) return fallback
  }
  return efforts[0] ?? null
}

function AcpModelRows(props: {
  readonly models: readonly AcpOptionItem[]
  readonly currentModelId: string
  readonly currentThoughtLevelId: string | null
  readonly defaultThoughtLevelId: string | null
  readonly thoughtLevels: readonly AcpOptionItem[]
  readonly disabled: boolean
  readonly onSelect: (modelId: string, thoughtLevelId: string | null) => void
}) {
  const {
    models,
    currentModelId,
    currentThoughtLevelId,
    defaultThoughtLevelId,
    thoughtLevels,
    disabled,
    onSelect,
  } = props

  return (
    <div className={styles.modelList}>
      {models.map(model => {
        const selected = model.id === currentModelId
        const efforts = resolveAcpModelEfforts(model, thoughtLevels)
        const previewEffort = pickEffortForModel({
          preferCurrent: selected,
          currentThoughtLevelId,
          defaultThoughtLevelId,
          efforts,
        })
        const nextEffort = pickEffortForModel({
          preferCurrent: true,
          currentThoughtLevelId,
          defaultThoughtLevelId,
          efforts,
        })
        const quotaBadge = formatAcpQuotaBadge(model.quota)
        const quotaTip = formatAcpQuotaTooltip(model.quota)
        const rowTitle = quotaTip
          ? `${model.description ?? model.name}（${quotaTip}）`
          : (model.description ?? model.name)
        return (
          <button
            key={model.id}
            type="button"
            role="menuitemradio"
            aria-label={model.name}
            aria-checked={selected}
            title={rowTitle}
            disabled={disabled}
            className={styles.modelOption}
            onClick={() => onSelect(model.id, nextEffort?.id ?? null)}
          >
            <span className={styles.modelName}>{model.name}</span>
            {quotaBadge && <span className="acp-model-quota">{quotaBadge}</span>}
            {previewEffort && (
              <span className={styles.rowEffort}>{localizeAcpThoughtLevel(previewEffort)}</span>
            )}
            <Check
              size={14}
              aria-hidden="true"
              className={selected ? styles.selectedCheck : styles.hiddenCheck}
            />
          </button>
        )
      })}
    </div>
  )
}

/** 底部输入框右侧的 ACP 模型与推理等级选择器（支持草稿新建与活动会话）。 */
export function AcpModelSelector(props: {
  readonly currentModelId: string | null
  readonly models: readonly AcpOptionItem[]
  readonly currentThoughtLevelId: string | null
  readonly defaultThoughtLevelId: string | null
  readonly thoughtLevels: readonly AcpOptionItem[]
  readonly disabled: boolean
  readonly onSelect: (modelId: string, thoughtLevelId: string | null) => void
}) {
  const {
    currentModelId,
    models,
    currentThoughtLevelId,
    defaultThoughtLevelId,
    thoughtLevels,
    disabled,
    onSelect,
  } = props
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)

  const dismiss = useCallback(() => {
    setOpen(false)
  }, [])

  useEffect(() => {
    if (disabled) dismiss()
  }, [disabled, dismiss])

  const current = models.find(item => item.id === currentModelId) ?? models[0]
  const currentEfforts = useMemo(
    () => (current ? resolveAcpModelEfforts(current, thoughtLevels) : []),
    [current, thoughtLevels],
  )
  const effortChoices = useMemo<readonly ReasoningEffortChoice[]>(
    () =>
      currentEfforts.map(effort => ({
        id: effort.id,
        label: localizeAcpThoughtLevel(effort),
        description: effort.description ?? undefined,
      })),
    [currentEfforts],
  )

  if (!current) return null

  const currentEffort = pickEffortForModel({
    preferCurrent: true,
    currentThoughtLevelId,
    defaultThoughtLevelId,
    efforts: currentEfforts,
  })
  const currentEffortLabel = currentEffort ? localizeAcpThoughtLevel(currentEffort) : null
  const currentQuotaTip = formatAcpQuotaTooltip(current.quota)
  const baseTitle = currentEffortLabel
    ? `模型：${current.name} · ${currentEffortLabel}`
    : `模型：${current.name}`
  const titleText = currentQuotaTip ? `${baseTitle} · ${currentQuotaTip}` : baseTitle

  const handleSelectModel = (modelId: string, thoughtLevelId: string | null): void => {
    onSelect(modelId, thoughtLevelId)
    dismiss()
    triggerRef.current?.focus()
  }

  const handleSelectEffort = (choice: ReasoningEffortChoice): void => {
    onSelect(current.id, choice.id ?? null)
  }

  return (
    <div className={`${styles.control} ${styles.modelControl}`}>
      <ElasticPress>
        <button
          ref={triggerRef}
          type="button"
          className={`${styles.trigger} ${styles.modelTrigger}`}
          aria-label="切换 ACP 模型"
          title={titleText}
          aria-haspopup="menu"
          aria-expanded={open}
          disabled={disabled}
          onClick={() => {
            if (open) dismiss()
            else setOpen(true)
          }}
        >
          <Sparkles size={14} aria-hidden="true" />
          <span>
            {current.name}
            {currentEffortLabel !== null && (
              <span className={styles.triggerEffort}> · {currentEffortLabel}</span>
            )}
          </span>
          <ChevronUp
            size={12}
            className={open ? styles.chevronOpen : undefined}
            aria-hidden="true"
          />
        </button>
      </ElasticPress>
      <AnchoredMenu
        open={open}
        anchorRef={triggerRef}
        align="end"
        motion="morph"
        onDismiss={dismiss}
        label="ACP 模型"
        className={`${styles.menu} ${styles.modelMenu}`}
      >
        <AcpModelRows
          models={models}
          currentModelId={current.id}
          currentThoughtLevelId={currentThoughtLevelId}
          defaultThoughtLevelId={defaultThoughtLevelId}
          thoughtLevels={thoughtLevels}
          disabled={disabled}
          onSelect={handleSelectModel}
        />
        {effortChoices.length > 0 && (
          <ReasoningEffortSlider
            choices={effortChoices}
            selectedId={currentEffort?.id}
            disabled={disabled}
            onChange={handleSelectEffort}
          />
        )}
      </AnchoredMenu>
    </div>
  )
}
