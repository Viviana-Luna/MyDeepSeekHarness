/**
 * Orca 风格「在新会话中继续」多选交接弹窗：运行在 renderer。
 * - 支持多选交接上下文要素（会话摘要、最近关键对话轮次、Plan 文档、未提交 Git Diff、源会话 ID 引用与补充指令）；
 * - 支持单选或多选目标执行器（原生 Agent Preset/模型与多个 ACP 代理），确认后并行创建并派发交接会话。
 */
import { Checkbox, Modal } from 'antd'
import { Bot, Copy, Sparkles } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type {
  DesktopHandoffContextElements,
  DesktopSessionSnapshotRead,
} from '../../../../shared/session-handoff.ts'
import { writeClipboard } from '../conversation/clipboard.ts'
import {
  SettingsButton,
  SettingsSelect,
  SettingsTextarea,
} from '../settings/SettingsPrimitives.tsx'
import styles from './SessionHandoffDialog.module.css'

/** 发起「在新会话中继续」时的源会话元数据。 */
export interface HandoffSourceDescriptor {
  readonly refId: string
  readonly kind: 'native' | 'acp'
  readonly title: string
  readonly projectId: string | null
  readonly cwd?: string | null
}

/** 弹窗中可供单选/多选的目标执行器条目。 */
export interface HandoffTargetOption {
  readonly id: string
  readonly kind: 'native' | 'acp'
  readonly label: string
  readonly badge: string
  readonly agentPreset?: string
  readonly profileId?: string
}

/** 可供原生目标指定的模型候选项。 */
export interface HandoffModelOption {
  readonly key: string
  readonly provider: string
  readonly model: string
  readonly label: string
}

/** 用户确认交接后上抛的执行载荷。 */
export interface HandoffSubmitPayload {
  readonly source: HandoffSourceDescriptor
  readonly elements: DesktopHandoffContextElements
  readonly instructions: string
  readonly targets: readonly (HandoffTargetOption & {
    readonly modelSelection?: { readonly provider: string; readonly model: string }
  })[]
}

interface SessionHandoffDialogProps {
  readonly open: boolean
  readonly source: HandoffSourceDescriptor | null
  readonly targets: readonly HandoffTargetOption[]
  readonly nativeModels: readonly HandoffModelOption[]
  readonly defaultModelKey: string
  readonly onCancel: () => void
  readonly onLaunch: (payload: HandoffSubmitPayload) => Promise<void>
}

const DEFAULT_ELEMENTS: DesktopHandoffContextElements = {
  includeSummary: true,
  includeRecentTurns: true,
  recentTurnCount: 8,
  includePlan: true,
  includeGitDiff: false,
  includeSourceRef: true,
}

const TURN_COUNT_OPTIONS = [
  { value: '4', label: '近 4 条' },
  { value: '8', label: '近 8 条' },
  { value: '16', label: '近 16 条' },
] as const

function formatScanHint(loadingPreview: boolean, totalTurns: number | null): string {
  if (loadingPreview) return '正在扫描源会话…'
  if (totalTurns !== null) return `源会话共 ${String(totalTurns)} 条对话`
  return '按预算自动裁剪防溢出'
}

function joinClasses(...parts: readonly (string | false | undefined)[]): string {
  return parts.filter(Boolean).join(' ')
}

function ContextElementsSection({
  elements,
  hasPlan,
  hasCwd,
  loadingPreview,
  totalTurns,
  disabled,
  onChange,
}: {
  readonly elements: DesktopHandoffContextElements
  readonly hasPlan: boolean
  readonly hasCwd: boolean
  readonly loadingPreview: boolean
  readonly totalTurns: number | null
  readonly disabled: boolean
  readonly onChange: (next: DesktopHandoffContextElements) => void
}) {
  return (
    <section className={styles.section} aria-label="选择交接上下文要素">
      <div className={styles.sectionHeader}>
        <h3 className={styles.sectionTitle}>交接上下文要素</h3>
        <span className={styles.sectionHint}>{formatScanHint(loadingPreview, totalTurns)}</span>
      </div>
      <div className={styles.optionGrid}>
        <div className={joinClasses(styles.checkCard, elements.includeSummary && styles.isChecked)}>
          <Checkbox
            checked={elements.includeSummary}
            disabled={disabled}
            onChange={event => onChange({ ...elements, includeSummary: event.target.checked })}
          >
            <span className={styles.checkBody}>
              <span className={styles.checkTitle}>会话摘要</span>
              <span className={styles.checkDesc}>提炼目标、最近指令与最新进展</span>
            </span>
          </Checkbox>
        </div>

        <div
          className={joinClasses(styles.checkCard, elements.includeRecentTurns && styles.isChecked)}
        >
          <div className={styles.checkBody}>
            <div className={styles.checkLabelRow}>
              <Checkbox
                checked={elements.includeRecentTurns}
                disabled={disabled}
                onChange={event =>
                  onChange({ ...elements, includeRecentTurns: event.target.checked })
                }
              >
                <span className={styles.checkTitle}>最近关键轮次</span>
              </Checkbox>
              <SettingsSelect
                className={styles.turnSelect}
                label="交接轮次数量"
                value={String(elements.recentTurnCount)}
                disabled={disabled || !elements.includeRecentTurns}
                options={TURN_COUNT_OPTIONS}
                onChange={value => onChange({ ...elements, recentTurnCount: Number(value) })}
              />
            </div>
            <span className={styles.checkDesc}>附带最近对话与使用的工具记录</span>
          </div>
        </div>

        <div
          className={joinClasses(
            styles.checkCard,
            elements.includePlan && hasPlan && styles.isChecked,
            !hasPlan && styles.isDisabled,
          )}
        >
          <Checkbox
            checked={elements.includePlan && hasPlan}
            disabled={disabled || !hasPlan}
            onChange={event => onChange({ ...elements, includePlan: event.target.checked })}
          >
            <span className={styles.checkBody}>
              <span className={styles.checkTitle}>Plan 文档</span>
              <span className={styles.checkDesc}>
                {hasPlan ? '携带源会话中的最新实施计划' : '当前源会话未检测到 Plan 文档'}
              </span>
            </span>
          </Checkbox>
        </div>

        <div
          className={joinClasses(
            styles.checkCard,
            elements.includeGitDiff && hasCwd && styles.isChecked,
            !hasCwd && styles.isDisabled,
          )}
        >
          <Checkbox
            checked={elements.includeGitDiff && hasCwd}
            disabled={disabled || !hasCwd}
            onChange={event => onChange({ ...elements, includeGitDiff: event.target.checked })}
          >
            <span className={styles.checkBody}>
              <span className={styles.checkTitle}>当前未提交 Git Diff</span>
              <span className={styles.checkDesc}>
                {hasCwd ? '附加工作区相对 HEAD 的受限改动' : '无绑定代码目录时不可用'}
              </span>
            </span>
          </Checkbox>
        </div>

        <div
          className={joinClasses(styles.checkCard, elements.includeSourceRef && styles.isChecked)}
        >
          <Checkbox
            checked={elements.includeSourceRef}
            disabled={disabled}
            onChange={event => onChange({ ...elements, includeSourceRef: event.target.checked })}
          >
            <span className={styles.checkBody}>
              <span className={styles.checkTitle}>源会话 ID 引用</span>
              <span className={styles.checkDesc}>新会话可随时用 read_session 按需补读</span>
            </span>
          </Checkbox>
        </div>
      </div>
    </section>
  )
}

function TargetExecutorsSection({
  targets,
  selectedIds,
  nativeModels,
  modelByTarget,
  disabled,
  onToggleTarget,
  onChangeModel,
}: {
  readonly targets: readonly HandoffTargetOption[]
  readonly selectedIds: ReadonlySet<string>
  readonly nativeModels: readonly HandoffModelOption[]
  readonly modelByTarget: Readonly<Record<string, string>>
  readonly disabled: boolean
  readonly onToggleTarget: (id: string) => void
  readonly onChangeModel: (targetId: string, modelKey: string) => void
}) {
  const modelOptions = [
    { value: '', label: '跟随默认模型' },
    ...nativeModels.map(option => ({ value: option.key, label: option.label })),
  ]

  return (
    <section className={styles.section} aria-label="选择目标执行器">
      <div className={styles.sectionHeader}>
        <h3 className={styles.sectionTitle}>目标执行器（支持多选并行启动）</h3>
        <span className={styles.sectionHint}>已选 {selectedIds.size} 个目标</span>
      </div>
      <div className={styles.targetList}>
        {targets.map(target => {
          const checked = selectedIds.has(target.id)
          return (
            <div
              key={target.id}
              className={joinClasses(styles.targetRow, checked && styles.isChecked)}
            >
              <Checkbox
                checked={checked}
                disabled={disabled}
                onChange={() => onToggleTarget(target.id)}
              >
                <span className={styles.targetLeft}>
                  {target.kind === 'acp' ? (
                    <Bot size={14} aria-hidden="true" />
                  ) : (
                    <Sparkles size={14} aria-hidden="true" />
                  )}
                  <span className={styles.targetName}>{target.label}</span>
                  <span className={styles.targetBadge}>{target.badge}</span>
                </span>
              </Checkbox>
              {target.kind === 'native' && nativeModels.length > 0 && (
                <SettingsSelect
                  className={styles.modelSelect}
                  label={`${target.label} 模型选择`}
                  value={modelByTarget[target.id] ?? ''}
                  disabled={disabled}
                  options={modelOptions}
                  onChange={value => onChangeModel(target.id, value)}
                />
              )}
            </div>
          )
        })}
      </div>
    </section>
  )
}

function useHandoffDialogState(options: {
  readonly open: boolean
  readonly source: HandoffSourceDescriptor | null
  readonly targets: readonly HandoffTargetOption[]
  readonly defaultModelKey: string
}) {
  const { open, source, targets, defaultModelKey } = options
  const [elements, setElements] = useState<DesktopHandoffContextElements>(DEFAULT_ELEMENTS)
  const [instructions, setInstructions] = useState('')
  const [selectedTargetIds, setSelectedTargetIds] = useState<ReadonlySet<string>>(new Set())
  const [modelByTarget, setModelByTarget] = useState<Readonly<Record<string, string>>>({})
  const [preview, setPreview] = useState<DesktopSessionSnapshotRead | null>(null)
  const [loadingPreview, setLoadingPreview] = useState(false)
  const [copiedId, setCopiedId] = useState(false)
  const targetsRef = useRef(targets)
  targetsRef.current = targets
  const defaultModelKeyRef = useRef(defaultModelKey)
  defaultModelKeyRef.current = defaultModelKey
  const userTouchedTargetsRef = useRef(false)
  const userTouchedModelsRef = useRef(false)
  const sourceRefId = source?.refId ?? null

  useEffect(() => {
    if (!open || sourceRefId === null) return
    userTouchedTargetsRef.current = false
    userTouchedModelsRef.current = false
    setElements(DEFAULT_ELEMENTS)
    setInstructions('')
    setCopiedId(false)
    const firstTarget = targetsRef.current[0]?.id
    setSelectedTargetIds(firstTarget ? new Set([firstTarget]) : new Set())
    setModelByTarget(
      firstTarget && defaultModelKeyRef.current
        ? { [firstTarget]: defaultModelKeyRef.current }
        : {},
    )
    const api = window.dshDesktop?.sessionHandoff
    if (!api) {
      setPreview(null)
      return
    }
    let active = true
    setLoadingPreview(true)
    void api
      .readSnapshot(sourceRefId, { maxTurns: 4, includePlan: true })
      .then(result => {
        if (!active) return
        setPreview(result)
        setElements(current => ({ ...current, includePlan: Boolean(result.planMarkdown) }))
      })
      .catch(() => {
        if (active) setPreview(null)
      })
      .finally(() => {
        if (active) setLoadingPreview(false)
      })
    return () => {
      active = false
    }
  }, [open, sourceRefId])

  // 弹窗打开期间异步补齐目标执行器与默认模型时，仅在用户尚未手动调整时回填，避免冲掉正在编辑的指令与勾选。
  useEffect(() => {
    if (!open || sourceRefId === null) return
    const firstTarget = targets[0]?.id
    if (!firstTarget) return
    if (!userTouchedTargetsRef.current) {
      setSelectedTargetIds(current => (current.size === 0 ? new Set([firstTarget]) : current))
    }
    if (!userTouchedModelsRef.current && defaultModelKey) {
      setModelByTarget(current =>
        current[firstTarget] ? current : { ...current, [firstTarget]: defaultModelKey },
      )
    }
  }, [defaultModelKey, open, sourceRefId, targets])

  const toggleTarget = (id: string) => {
    userTouchedTargetsRef.current = true
    setSelectedTargetIds(current => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const updateModelForTarget = (targetId: string, modelKey: string) => {
    userTouchedModelsRef.current = true
    setModelByTarget(current => ({ ...current, [targetId]: modelKey }))
  }

  return {
    elements,
    setElements,
    instructions,
    setInstructions,
    selectedTargetIds,
    toggleTarget,
    modelByTarget,
    updateModelForTarget,
    preview,
    loadingPreview,
    copiedId,
    setCopiedId,
  }
}

/** 渲染 Orca 风格多选交接弹窗，允许单选或多选目标执行器并行承接上下文。 */
export function SessionHandoffDialog({
  open,
  source,
  targets,
  nativeModels,
  defaultModelKey,
  onCancel,
  onLaunch,
}: SessionHandoffDialogProps) {
  const state = useHandoffDialogState({ open, source, targets, defaultModelKey })
  const [launching, setLaunching] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (open) setError(null)
  }, [open, source])

  const selectedTargets = useMemo(
    () => targets.filter(item => state.selectedTargetIds.has(item.id)),
    [state.selectedTargetIds, targets],
  )
  const hasPlan = Boolean(state.preview?.planMarkdown)
  const hasCwd = Boolean(source?.cwd || state.preview?.cwd)
  const canSubmit = source !== null && selectedTargets.length > 0 && !launching

  const handleConfirm = async () => {
    if (!source || selectedTargets.length === 0 || launching) return
    setLaunching(true)
    setError(null)
    try {
      const enrichedTargets = selectedTargets.map(target => {
        const key = state.modelByTarget[target.id]
        const model = key ? nativeModels.find(item => item.key === key) : undefined
        return {
          ...target,
          ...(model ? { modelSelection: { provider: model.provider, model: model.model } } : {}),
        }
      })
      await onLaunch({
        source,
        elements: {
          ...state.elements,
          includePlan: state.elements.includePlan && hasPlan,
          includeGitDiff: state.elements.includeGitDiff && hasCwd,
        },
        instructions: state.instructions.trim(),
        targets: enrichedTargets,
      })
      onCancel()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLaunching(false)
    }
  }

  return (
    <Modal
      open={open && source !== null}
      title="在新会话中继续"
      width={620}
      centered
      destroyOnHidden
      classNames={{ container: 'mydsh-glass-dialog', mask: 'mydsh-glass-mask' }}
      focusable={{ trap: true, focusTriggerAfterClose: true }}
      closable={!launching}
      keyboard={!launching}
      mask={{ closable: !launching }}
      onCancel={() => {
        if (!launching) onCancel()
      }}
      footer={
        <div className={styles.footerActions}>
          <SettingsButton variant="subtle" disabled={launching} onClick={onCancel}>
            取消
          </SettingsButton>
          <SettingsButton
            variant="primary"
            loading={launching}
            disabled={!canSubmit}
            onClick={() => void handleConfirm()}
          >
            {selectedTargets.length > 1
              ? `并行启动 ${String(selectedTargets.length)} 个新会话`
              : '启动交接会话'}
          </SettingsButton>
        </div>
      }
    >
      {source !== null && (
        <div className={styles.body}>
          <div className={styles.sourceBanner}>
            <div className={styles.sourceMeta}>
              <span className={styles.sourceTitle}>{source.title}</span>
              <span className={styles.sourceId} title={source.refId}>
                {source.refId}
              </span>
            </div>
            <SettingsButton
              variant="subtle"
              icon={<Copy size={12} aria-hidden="true" />}
              onClick={() => {
                void writeClipboard(source.refId).then(copied => {
                  if (copied) state.setCopiedId(true)
                })
              }}
            >
              {state.copiedId ? '已复制 ID' : '复制 ID'}
            </SettingsButton>
          </div>

          <ContextElementsSection
            elements={state.elements}
            hasPlan={hasPlan}
            hasCwd={hasCwd}
            loadingPreview={state.loadingPreview}
            totalTurns={state.preview?.totalTurns ?? null}
            disabled={launching}
            onChange={state.setElements}
          />

          <TargetExecutorsSection
            targets={targets}
            selectedIds={state.selectedTargetIds}
            nativeModels={nativeModels}
            modelByTarget={state.modelByTarget}
            disabled={launching}
            onToggleTarget={state.toggleTarget}
            onChangeModel={state.updateModelForTarget}
          />

          <section className={styles.section}>
            <label className={styles.sectionTitle} htmlFor="handoff-extra-instructions">
              补充交接指令（可选）
            </label>
            <SettingsTextarea
              id="handoff-extra-instructions"
              aria-label="补充交接指令（可选）"
              rows={2}
              placeholder="例如：请基于已有进度继续实现第 2 步，并补齐单元测试…"
              value={state.instructions}
              disabled={launching}
              onValueChange={state.setInstructions}
            />
          </section>

          {error && (
            <div className={styles.errorText} role="alert">
              {error}
            </div>
          )}
        </div>
      )}
    </Modal>
  )
}
