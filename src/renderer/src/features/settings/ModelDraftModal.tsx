/**
 * 单条模型草稿弹窗：在 renderer 以厚玻璃对话框形式新增或编辑模型基础容量、多模态输入与思考程度。
 * 通过深拷贝保留未在弹窗中暴露的扩展字段，仅维护本地临时草稿，不直接写入运行时设置。
 */
import { Checkbox, Modal, Segmented } from 'antd'
import { ChevronRight } from 'lucide-react'
import { GlassForm } from 'my-liquid-glass-ui'
import { useState } from 'react'
import type { ModelDraft } from './ModelCatalogEditor.tsx'
import {
  DEFAULT_CUSTOM_THINKING_LEVELS,
  THINKING_FORMAT_OPTIONS,
  THINKING_LEVEL_OPTIONS,
  buildValidatedModelDraft,
  parseInitialReasoning,
  type InitialReasoningState,
  type ReasoningMode,
  type ThinkingLevelKey,
} from './model-provider-meta.ts'
import { SettingsButton, SettingsInput, SettingsSelect } from './SettingsPrimitives.tsx'

/** 单条模型编辑弹窗组件属性。 */
export interface ModelDraftModalProps {
  readonly open: boolean
  readonly mode: 'add' | 'edit'
  readonly initialModel: ModelDraft | null
  readonly existingIds: readonly string[]
  readonly inputField: 'input' | 'inputModalities'
  readonly providerApi?: string
  readonly disabled: boolean
  onCancel(): void
  onSave(model: ModelDraft): void
}

function formatInitialCapacity(value: unknown): string {
  return value === undefined ? '' : String(value)
}

function useModelDraftForm(props: Omit<ModelDraftModalProps, 'open'>) {
  const { initialModel, existingIds, inputField, onSave } = props
  const [baseModel] = useState<ModelDraft>(() =>
    initialModel === null ? { id: '' } : structuredClone(initialModel),
  )
  const [initialReasoning] = useState<InitialReasoningState>(() => parseInitialReasoning(baseModel))
  const [id, setId] = useState(() => baseModel.id)
  const [name, setName] = useState(() => (typeof baseModel.name === 'string' ? baseModel.name : ''))
  const [contextText, setContextText] = useState(() =>
    formatInitialCapacity(baseModel.contextWindow),
  )
  const [maxTokensText, setMaxTokensText] = useState(() =>
    formatInitialCapacity(baseModel.maxTokens),
  )
  const [modalities, setModalities] = useState<readonly string[] | undefined>(() =>
    Array.isArray(baseModel[inputField]) ? [...(baseModel[inputField] as string[])] : undefined,
  )
  const [reasoningMode, setReasoningMode] = useState<ReasoningMode>(() => initialReasoning.mode)
  const [reasoningLevels, setReasoningLevels] = useState<readonly ThinkingLevelKey[]>(
    () => initialReasoning.levels,
  )
  const [wireValues, setWireValues] = useState<Partial<Record<ThinkingLevelKey, string>>>(() => ({
    ...initialReasoning.wireValues,
  }))
  const [thinkingFormat, setThinkingFormat] = useState<string | null>(
    () => initialReasoning.thinkingFormat,
  )
  const [error, setError] = useState<string | null>(null)

  const toggleModality = (kind: 'text' | 'image', checked: boolean) => {
    const active = modalities ?? ['text']
    const next = checked ? [...new Set([...active, kind])] : active.filter(item => item !== kind)
    if (next.length > 0) setModalities(next)
  }

  const changeReasoningMode = (nextMode: ReasoningMode) => {
    setReasoningMode(nextMode)
    if (nextMode !== 'custom' || reasoningLevels.length > 0) return
    setReasoningLevels([...DEFAULT_CUSTOM_THINKING_LEVELS])
    setWireValues(current => {
      const next = { ...current }
      for (const level of DEFAULT_CUSTOM_THINKING_LEVELS) {
        if (next[level] === undefined) next[level] = level
      }
      return next
    })
  }

  const toggleThinkingLevel = (level: ThinkingLevelKey) => {
    if (reasoningLevels.includes(level)) {
      setReasoningLevels(current => current.filter(item => item !== level))
      return
    }
    setReasoningLevels(current => [...current, level])
    setWireValues(current => {
      if (current[level] !== undefined) return current
      return { ...current, [level]: level === 'off' ? '' : level }
    })
  }

  const updateWireValue = (level: ThinkingLevelKey, value: string) => {
    setWireValues(current => ({ ...current, [level]: value }))
  }

  const submit = () => {
    setError(null)
    const built = buildValidatedModelDraft({
      baseModel,
      id,
      name,
      contextText,
      maxTokensText,
      modalities,
      reasoningMode,
      reasoningLevels,
      wireValues,
      thinkingFormat,
      existingIds,
      inputField,
    })
    if ('error' in built) {
      setError(built.error)
      return
    }
    onSave(built.draft)
  }

  return {
    id,
    name,
    contextText,
    maxTokensText,
    modalities,
    reasoningMode,
    reasoningLevels,
    wireValues,
    thinkingFormat,
    error,
    setId,
    setName,
    setContextText,
    setMaxTokensText,
    toggleModality,
    resetModalities: () => {
      setModalities(undefined)
    },
    changeReasoningMode,
    toggleThinkingLevel,
    updateWireValue,
    setThinkingFormat,
    submit,
  }
}

function ModelIdentityFields({
  id,
  name,
  contextText,
  maxTokensText,
  disabled,
  onChangeId,
  onChangeName,
  onChangeContext,
  onChangeMaxTokens,
}: {
  readonly id: string
  readonly name: string
  readonly contextText: string
  readonly maxTokensText: string
  readonly disabled: boolean
  onChangeId(value: string): void
  onChangeName(value: string): void
  onChangeContext(value: string): void
  onChangeMaxTokens(value: string): void
}) {
  return (
    <>
      <div className="models-field-grid">
        <div className="models-field">
          <label className="models-field__label" htmlFor="model-draft-id">
            <span>模型 ID</span>
            <span className="models-field__required">必填</span>
          </label>
          <SettingsInput
            id="model-draft-id"
            className="models-mono-input"
            autoFocus
            aria-label="模型 ID"
            disabled={disabled}
            value={id}
            placeholder="例如 deepseek-chat 或 gpt-4.1"
            onValueChange={onChangeId}
          />
        </div>
        <div className="models-field">
          <label className="models-field__label" htmlFor="model-draft-name">
            <span>显示名称</span>
            <span className="models-field__optional">可选</span>
          </label>
          <SettingsInput
            id="model-draft-name"
            aria-label="模型显示名称"
            disabled={disabled}
            value={name}
            placeholder="留空时默认使用模型 ID"
            onValueChange={onChangeName}
          />
        </div>
      </div>

      <div className="models-field-grid">
        <div className="models-field">
          <label className="models-field__label" htmlFor="model-draft-context">
            <span>上下文窗口</span>
          </label>
          <SettingsInput
            id="model-draft-context"
            aria-label="上下文窗口"
            disabled={disabled}
            value={contextText}
            placeholder="默认，如 128K / 1M"
            onValueChange={onChangeContext}
          />
        </div>
        <div className="models-field">
          <label className="models-field__label" htmlFor="model-draft-max-tokens">
            <span>最大输出</span>
          </label>
          <SettingsInput
            id="model-draft-max-tokens"
            aria-label="最大输出"
            disabled={disabled}
            value={maxTokensText}
            placeholder="默认，如 8K / 64K"
            onValueChange={onChangeMaxTokens}
          />
        </div>
      </div>
    </>
  )
}

function ModelModalityEditor({
  modalities,
  disabled,
  onToggle,
  onReset,
}: {
  readonly modalities: readonly string[] | undefined
  readonly disabled: boolean
  onToggle(modality: 'text' | 'image', checked: boolean): void
  onReset(): void
}) {
  const effective = modalities ?? ['text']
  return (
    <div className="models-field">
      <div className="models-field__label">
        <span>输入能力</span>
        {modalities !== undefined && (
          <SettingsButton
            variant="ghost"
            className="models-inline-reset"
            disabled={disabled}
            onClick={onReset}
          >
            恢复默认能力
          </SettingsButton>
        )}
      </div>
      <div className="models-modality-box">
        <div className="models-modality-checks">
          <Checkbox
            disabled={disabled}
            checked={effective.includes('text')}
            onChange={event => {
              onToggle('text', event.target.checked)
            }}
          >
            文本
          </Checkbox>
          <Checkbox
            disabled={disabled}
            checked={effective.includes('image')}
            onChange={event => {
              onToggle('image', event.target.checked)
            }}
          >
            图片
          </Checkbox>
        </div>
        <small className="models-field__hint">
          {modalities === undefined
            ? '当前继承提供商默认输入能力。'
            : '已自定义输入能力；至少保留一种输入类型。'}
        </small>
      </div>
    </div>
  )
}

function ReasoningWireEditor({
  selectedLevels,
  wireValues,
  disabled,
  onChangeWire,
}: {
  readonly selectedLevels: readonly ThinkingLevelKey[]
  readonly wireValues: Readonly<Partial<Record<ThinkingLevelKey, string>>>
  readonly disabled: boolean
  onChangeWire(level: ThinkingLevelKey, value: string): void
}) {
  const [expanded, setExpanded] = useState(false)
  const activeOptions = THINKING_LEVEL_OPTIONS.filter(option => selectedLevels.includes(option.key))
  if (activeOptions.length === 0) return null

  return (
    <div className="models-collapse">
      <button
        type="button"
        className="models-collapse__trigger"
        aria-expanded={expanded}
        onClick={() => {
          setExpanded(current => !current)
        }}
      >
        <ChevronRight
          size={14}
          className={expanded ? 'models-collapse__arrow is-open' : 'models-collapse__arrow'}
          aria-hidden="true"
        />
        <span>自定义参数映射值（高级）</span>
        <small className="models-collapse__summary">覆写各档位实际发送的参数值</small>
      </button>
      {expanded && (
        <div className="models-collapse__panel models-wire-grid">
          {activeOptions.map(option => (
            <label key={option.key} className="models-wire-row">
              <span className="models-wire-row__label">
                <span>{option.label}</span>
                <code>{option.key}</code>
              </span>
              <SettingsInput
                className="models-mono-input"
                aria-label={`${option.label}参数映射值`}
                disabled={disabled}
                value={wireValues[option.key] ?? ''}
                placeholder={option.key === 'off' ? '留空表示不传参数' : option.key}
                onValueChange={next => {
                  onChangeWire(option.key, next)
                }}
              />
            </label>
          ))}
        </div>
      )}
    </div>
  )
}

function ModelReasoningEditor({
  mode,
  levels,
  wireValues,
  thinkingFormat,
  providerApi,
  disabled,
  onModeChange,
  onToggleLevel,
  onChangeWire,
  onChangeFormat,
}: {
  readonly mode: ReasoningMode
  readonly levels: readonly ThinkingLevelKey[]
  readonly wireValues: Readonly<Partial<Record<ThinkingLevelKey, string>>>
  readonly thinkingFormat: string | null
  readonly providerApi: string | undefined
  readonly disabled: boolean
  onModeChange(mode: ReasoningMode): void
  onToggleLevel(level: ThinkingLevelKey): void
  onChangeWire(level: ThinkingLevelKey, value: string): void
  onChangeFormat(value: string | null): void
}) {
  const formatUnsupported =
    providerApi !== undefined && providerApi !== '' && providerApi !== 'openai-completions'
  const knownFormat =
    thinkingFormat !== null && THINKING_FORMAT_OPTIONS.some(item => item.value === thinkingFormat)
  const formatOptions =
    thinkingFormat !== null && !knownFormat
      ? [{ value: thinkingFormat, label: thinkingFormat }, ...THINKING_FORMAT_OPTIONS]
      : THINKING_FORMAT_OPTIONS

  return (
    <div className="models-field">
      <div className="models-field__label">
        <span>思考程度</span>
        <span className="models-field__optional">会话可选的推理档位</span>
      </div>
      <div className="models-reasoning-box">
        <Segmented<ReasoningMode>
          block
          size="small"
          aria-label="思考程度模式"
          value={mode}
          disabled={disabled}
          options={[
            { value: 'inherit', label: '默认' },
            { value: 'disabled', label: '不支持' },
            { value: 'custom', label: '自定义档位' },
          ]}
          onChange={onModeChange}
        />

        {mode === 'inherit' && (
          <small className="models-field__hint">沿用提供商默认推理配置。</small>
        )}
        {mode === 'disabled' && (
          <small className="models-field__hint">明确关闭思考能力，会话中不展示推理强度切换。</small>
        )}
        {mode === 'custom' && (
          <div className="models-reasoning-custom">
            <div className="models-effort-chips" role="group" aria-label="可选思考档位">
              {THINKING_LEVEL_OPTIONS.map(option => {
                const selected = levels.includes(option.key)
                return (
                  <button
                    key={option.key}
                    type="button"
                    className="models-effort-chip"
                    data-active={selected || undefined}
                    aria-pressed={selected}
                    disabled={disabled}
                    onClick={() => {
                      onToggleLevel(option.key)
                    }}
                  >
                    <span>{option.label}</span>
                    <code>{option.key}</code>
                  </button>
                )
              })}
            </div>

            <div className="models-field">
              <div className="models-field__label">
                <span>思考参数格式</span>
                <span className="models-field__optional">可选，留空自动识别</span>
              </div>
              <SettingsSelect
                allowClear
                clearLabel="自动识别（留空默认）"
                label="思考参数格式"
                placeholder="自动识别（留空默认）"
                value={thinkingFormat ?? ''}
                disabled={disabled || (formatUnsupported && thinkingFormat === null)}
                options={[...formatOptions]}
                onChange={value => {
                  onChangeFormat(value === '' ? null : value)
                }}
              />
              {formatUnsupported && (
                <small className="models-field__hint">
                  思考参数格式仅适用于 OpenAI 兼容对话协议（openai-completions）。
                </small>
              )}
            </div>

            <ReasoningWireEditor
              selectedLevels={levels}
              wireValues={wireValues}
              disabled={disabled}
              onChangeWire={onChangeWire}
            />
          </div>
        )}
      </div>
    </div>
  )
}

function ModelDraftFormContent(props: Omit<ModelDraftModalProps, 'open'>) {
  const { mode, inputField, providerApi, disabled, onCancel } = props
  const draft = useModelDraftForm(props)

  return (
    <GlassForm surface="field" className="models-modal-form">
      <ModelIdentityFields
        id={draft.id}
        name={draft.name}
        contextText={draft.contextText}
        maxTokensText={draft.maxTokensText}
        disabled={disabled}
        onChangeId={draft.setId}
        onChangeName={draft.setName}
        onChangeContext={draft.setContextText}
        onChangeMaxTokens={draft.setMaxTokensText}
      />

      <ModelModalityEditor
        modalities={draft.modalities}
        disabled={disabled}
        onToggle={draft.toggleModality}
        onReset={draft.resetModalities}
      />

      {inputField === 'input' && (
        <ModelReasoningEditor
          mode={draft.reasoningMode}
          levels={draft.reasoningLevels}
          wireValues={draft.wireValues}
          thinkingFormat={draft.thinkingFormat}
          providerApi={providerApi}
          disabled={disabled}
          onModeChange={draft.changeReasoningMode}
          onToggleLevel={draft.toggleThinkingLevel}
          onChangeWire={draft.updateWireValue}
          onChangeFormat={draft.setThinkingFormat}
        />
      )}

      {draft.error !== null && (
        <p className="settings-inline-error" role="alert">
          {draft.error}
        </p>
      )}

      <div className="models-modal-footer">
        <SettingsButton variant="subtle" onClick={onCancel}>
          取消
        </SettingsButton>
        <SettingsButton variant="primary" disabled={disabled} onClick={draft.submit}>
          {mode === 'add' ? '添加模型' : '保存修改'}
        </SettingsButton>
      </div>
    </GlassForm>
  )
}

/** 渲染新增或编辑单个模型配置的厚玻璃弹窗。 */
export function ModelDraftModal(props: ModelDraftModalProps) {
  const { open, mode, initialModel, onCancel } = props
  const instanceKey = `${mode}:${initialModel?.id ?? 'new'}`

  return (
    <Modal
      open={open}
      centered
      destroyOnHidden
      width={540}
      footer={null}
      title={mode === 'add' ? '添加模型' : '编辑模型'}
      classNames={{
        container: 'mydsh-glass-dialog models-glass-modal',
        mask: 'mydsh-glass-mask',
      }}
      onCancel={onCancel}
    >
      {open && <ModelDraftFormContent key={instanceKey} {...props} />}
    </Modal>
  )
}
