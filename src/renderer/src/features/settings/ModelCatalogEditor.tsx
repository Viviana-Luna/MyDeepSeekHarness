/**
 * 提供商下属「模型配置」内联编辑器：
 * 还原行内直填「模型 ID + 显示名称 + 删除」的高效录入体验，同时支持一键从端点获取模型列表，
 * 并可通过每行左侧展开钮打开高级参数弹窗配置上下文窗口、图片多模态与思考档位。
 * 运行在 renderer；保存由外层提供商表单统一提交。
 */
import { Tooltip } from 'antd'
import { ChevronRight, Cpu, Download, Plus, RotateCcw, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { isRecord } from '../../../../shared/validation.ts'
import { ModelDiscoveryModal } from './ModelDiscoveryModal.tsx'
import { ModelDraftModal } from './ModelDraftModal.tsx'
import { SettingsButton, SettingsInput } from './SettingsPrimitives.tsx'
import {
  formatReasoningSummary,
  formatTokenCount,
  validateReasoningEfforts,
} from './model-provider-meta.ts'

/** 保留未编辑的模型能力字段，例如 reasoningEfforts、compat 和图片限制。 */
export type ModelDraft = Record<string, unknown> & { id: string }

/** 模型列表编辑器属性。 */
export interface ModelCatalogEditorProps {
  readonly models: readonly ModelDraft[]
  readonly inherited: boolean
  readonly canReset: boolean
  readonly inputField: 'input' | 'inputModalities'
  readonly providerApi?: string
  readonly disabled: boolean
  readonly compact?: boolean
  discover(): Promise<readonly ModelDraft[]>
  onChange(models: ModelDraft[]): void
  onReset(): void
}

/** 将配置或探测结果中的模型数组深拷贝为可编辑草稿，过滤掉缺少字符串 ID 的无效条目。 */
export function modelDrafts(value: unknown): ModelDraft[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((model): model is ModelDraft => isRecord(model) && typeof model.id === 'string')
    .map(model => structuredClone(model))
}

/** 校验模型列表草稿中的必填 ID、重复 ID、正整数容量与思考程度字段，通过时返回 null。 */
export function modelDraftError(models: readonly ModelDraft[]): string | null {
  const ids = new Set<string>()
  for (const [index, model] of models.entries()) {
    const trimmed = model.id.trim()
    if (!trimmed) return `请填写第 ${index + 1} 个模型的 ID。`
    if (ids.has(trimmed)) return `模型 ID 重复：${trimmed}`
    ids.add(trimmed)
    for (const field of ['contextWindow', 'maxTokens']) {
      const value = model[field]
      if (
        value !== undefined &&
        (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0)
      ) {
        return `第 ${index + 1} 个模型的容量必须是正整数，可使用 K 或 M。`
      }
    }
    const reasoningError = validateReasoningEfforts(
      model.reasoningEfforts,
      `第 ${index + 1} 个模型：`,
    )
    if (reasoningError !== null) return reasoningError
  }
  return null
}

function summarizeModelCapabilities(
  model: ModelDraft,
  inputField: 'input' | 'inputModalities',
): string | null {
  const parts: string[] = []
  const contextChip = formatTokenCount(model.contextWindow)
  if (contextChip !== null) parts.push(`${contextChip} 上下文`)
  const modalities = model[inputField]
  if (Array.isArray(modalities) && modalities.includes('image')) parts.push('视觉')
  const reasoning = inputField === 'input' ? formatReasoningSummary(model.reasoningEfforts) : null
  if (reasoning !== null) parts.push(reasoning)
  return parts.length > 0 ? parts.join(' · ') : null
}

function InlineModelRow({
  model,
  index,
  inputField,
  disabled,
  onUpdate,
  onOpenAdvanced,
  onRemove,
}: {
  readonly model: ModelDraft
  readonly index: number
  readonly inputField: 'input' | 'inputModalities'
  readonly disabled: boolean
  onUpdate(patch: Partial<ModelDraft>): void
  onOpenAdvanced(): void
  onRemove(): void
}) {
  const rawName = typeof model.name === 'string' ? model.name : ''
  const labelTarget = rawName.trim() || model.id.trim() || `第 ${String(index + 1)} 项`
  const capabilityHint = summarizeModelCapabilities(model, inputField)

  return (
    <li className="models-inline-row">
      <Tooltip
        title={
          capabilityHint === null
            ? '展开配置上下文、视觉与思考档位'
            : `高级能力（${capabilityHint}）`
        }
      >
        <button
          type="button"
          className={
            capabilityHint === null
              ? 'models-inline-row__expand'
              : 'models-inline-row__expand has-capabilities'
          }
          aria-label={`编辑模型高级参数 ${labelTarget}`}
          disabled={disabled}
          onClick={onOpenAdvanced}
        >
          <ChevronRight size={14} aria-hidden="true" />
        </button>
      </Tooltip>

      <SettingsInput
        className="models-mono-input"
        aria-label={`第 ${String(index + 1)} 个模型 ID`}
        value={model.id}
        disabled={disabled}
        placeholder="例如 deepseek-chat 或 gpt-4.1"
        onValueChange={next => {
          onUpdate({ id: next })
        }}
      />

      <SettingsInput
        aria-label={`第 ${String(index + 1)} 个模型显示名称`}
        value={rawName}
        disabled={disabled}
        placeholder={model.id.trim() || '显示名称（可选）'}
        onValueChange={next => {
          onUpdate({ name: next })
        }}
      />

      <Tooltip title="移除模型">
        <SettingsButton
          variant="danger"
          shape="circle"
          className="models-row-icon-btn"
          aria-label={`移除模型 ${labelTarget}`}
          disabled={disabled}
          icon={<Trash2 size={14} aria-hidden="true" />}
          onClick={onRemove}
        />
      </Tooltip>
    </li>
  )
}

function ModelCatalogHeader({
  count,
  inherited,
  canReset,
  blocked,
  busy,
  onReset,
  onFetch,
  onAdd,
}: {
  readonly count: number
  readonly inherited: boolean
  readonly canReset: boolean
  readonly blocked: boolean
  readonly busy: boolean
  onReset(): void
  onFetch(): void
  onAdd(): void
}) {
  return (
    <header className="models-config-block__header">
      <div className="models-catalog__title-row">
        <strong>模型配置</strong>
        <span className="settings-count-pill">{count} 个</span>
        {inherited && <span className="models-source-tag">默认目录</span>}
      </div>
      <div className="models-catalog__toolbar">
        {canReset && !inherited && (
          <SettingsButton
            variant="subtle"
            disabled={blocked}
            icon={<RotateCcw size={13} aria-hidden="true" />}
            onClick={onReset}
          >
            恢复默认
          </SettingsButton>
        )}
        <SettingsButton
          variant="subtle"
          disabled={blocked}
          loading={busy}
          icon={<Download size={13} aria-hidden="true" />}
          onClick={onFetch}
        >
          获取模型列表
        </SettingsButton>
        <SettingsButton
          variant="subtle"
          disabled={blocked}
          icon={<Plus size={13} aria-hidden="true" />}
          onClick={onAdd}
        >
          添加模型
        </SettingsButton>
      </div>
    </header>
  )
}

/** 展示并管理单个提供商下的内联模型配置列表，支持端点拉取、行内直改与高级参数弹窗。 */
export function ModelCatalogEditor({
  models,
  inherited,
  canReset,
  inputField,
  providerApi,
  disabled,
  discover,
  onChange,
  onReset,
}: ModelCatalogEditorProps) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [discovered, setDiscovered] = useState<readonly ModelDraft[] | null>(null)
  const [editingIndex, setEditingIndex] = useState<number | null>(null)

  const blocked = disabled || busy
  const existingIdSet = new Set(models.map(model => model.id))
  const editingModel = editingIndex === null ? null : (models[editingIndex] ?? null)
  const existingIdsForDraft =
    editingIndex === null
      ? models.map(model => model.id)
      : models.filter((_, index) => index !== editingIndex).map(model => model.id)

  const fetchModels = async () => {
    setBusy(true)
    setError(null)
    try {
      setDiscovered(await discover())
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : '获取模型列表失败，请检查地址、协议和 API Key。',
      )
    } finally {
      setBusy(false)
    }
  }

  const appendBlankModel = () => {
    onChange([...models, { id: '', name: '' }])
  }

  const updateRowAt = (targetIndex: number, patch: Partial<ModelDraft>) => {
    const next = models.map((item, index) => {
      if (index !== targetIndex) return item
      const copy: ModelDraft = { ...structuredClone(item), ...patch }
      return copy
    })
    onChange(next)
  }

  const handleSaveAdvanced = (saved: ModelDraft) => {
    if (editingIndex === null) return
    onChange(models.map((item, index) => (index === editingIndex ? saved : item)))
    setEditingIndex(null)
  }

  const handleAdoptDiscovered = (picked: ModelDraft[]) => {
    const known = new Set(models.map(model => model.id.trim()).filter(Boolean))
    const cleanedExisting = models.filter(model => model.id.trim().length > 0)
    const appended = picked.filter(model => !known.has(model.id))
    if (appended.length > 0) onChange([...cleanedExisting, ...appended])
    setDiscovered(null)
  }

  return (
    <section className="models-config-block" aria-label="模型">
      <ModelCatalogHeader
        count={models.length}
        inherited={inherited}
        canReset={canReset}
        blocked={blocked}
        busy={busy}
        onReset={onReset}
        onFetch={() => {
          void fetchModels()
        }}
        onAdd={appendBlankModel}
      />

      {error !== null && (
        <div className="models-catalog__error">
          <p className="settings-inline-error" role="alert">
            {error}
          </p>
        </div>
      )}

      {models.length === 0 ? (
        <div className="models-empty-box models-empty-box--inline" role="status">
          <Cpu size={17} aria-hidden="true" />
          <strong>暂未添加模型</strong>
          <small>点击右上角“获取模型列表”自动拉取，或点击“添加模型”直接填写模型 ID。</small>
        </div>
      ) : (
        <div className="models-inline-table">
          <div className="models-inline-table__head" aria-hidden="true">
            <span />
            <span>
              模型 ID <i>*</i>
            </span>
            <span>显示名称</span>
            <span />
          </div>
          <ul className="models-inline-list" aria-label="模型列表">
            {models.map((model, index) => (
              <InlineModelRow
                key={index}
                model={model}
                index={index}
                inputField={inputField}
                disabled={blocked}
                onUpdate={patch => {
                  updateRowAt(index, patch)
                }}
                onOpenAdvanced={() => {
                  setEditingIndex(index)
                }}
                onRemove={() => {
                  onChange(models.filter((_, at) => at !== index))
                }}
              />
            ))}
          </ul>
        </div>
      )}

      <ModelDraftModal
        open={editingIndex !== null && editingModel !== null}
        mode="edit"
        initialModel={editingModel}
        existingIds={existingIdsForDraft}
        inputField={inputField}
        {...(providerApi === undefined ? {} : { providerApi })}
        disabled={blocked}
        onCancel={() => {
          setEditingIndex(null)
        }}
        onSave={handleSaveAdvanced}
      />

      <ModelDiscoveryModal
        candidates={discovered}
        existingIds={existingIdSet}
        inputField={inputField}
        disabled={blocked}
        onCancel={() => {
          setDiscovered(null)
        }}
        onConfirm={handleAdoptDiscovered}
      />
    </section>
  )
}
