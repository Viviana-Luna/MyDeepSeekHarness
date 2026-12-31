/**
 * 提供商高级配置区：自定义请求头（`headers`）、`pi-ai` 额外选项与双向同步配置 JSON 编辑器。
 * 运行在 renderer；与上方表单共享同一 `useModelProviderForm` 草稿状态，严格按 `pi-ai` schema 校验，
 * 且配置 JSON 仅保留 `apiKeyEnv` 凭据引用，绝不写入明文密钥。
 */
import { Braces, ChevronRight, Code2, Plus, SlidersHorizontal, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { isRecord } from '../../../../shared/validation.ts'
import { SettingsButton, SettingsInput, SettingsSelect } from './SettingsPrimitives.tsx'
import {
  PI_AI_EXTRA_OPTIONS,
  QUICK_COMPAT_BOOLEAN_SWITCHES,
  activeExtraOptionKeys,
  compileHeaderRows,
  formatExtraOptionValue,
  formatProviderProfileJson,
  parseAndValidateProviderProfileJson,
  parseExtraOptionInput,
  serializeProviderProfileJson,
  type CustomHeaderRow,
  type ProviderExtraOptionSpec,
} from './provider-advanced-config.ts'
import type { ModelProviderFormState } from './useModelProviderForm.ts'

/** 高级配置区属性。 */
export interface ProviderAdvancedConfigSectionProps {
  readonly form: ModelProviderFormState
}

function headerRowsFromDraft(rawHeaders: unknown): CustomHeaderRow[] {
  if (!isRecord(rawHeaders)) return []
  return Object.entries(rawHeaders).map(([key, value], index) => ({
    id: `hdr-${String(index)}-${key}`,
    key,
    value: typeof value === 'string' ? value : String(value ?? ''),
  }))
}

function CustomHeadersCard({ form }: { readonly form: ModelProviderFormState }) {
  const { setAdvancedError } = form
  const [rows, setRows] = useState<CustomHeaderRow[]>(() => headerRowsFromDraft(form.draft.headers))
  const [headerError, setHeaderError] = useState<string | null>(null)
  const localSignatureRef = useRef(JSON.stringify(form.draft.headers ?? null))

  // 当上方配置 JSON 编辑更新了 `form.draft.headers` 时，反向同步键值行并清除陈旧请求头校验错误。
  useEffect(() => {
    const incomingSignature = JSON.stringify(form.draft.headers ?? null)
    if (incomingSignature === localSignatureRef.current) return
    localSignatureRef.current = incomingSignature
    setRows(headerRowsFromDraft(form.draft.headers))
    setHeaderError(null)
    setAdvancedError('headers', null)
  }, [form.draft.headers, setAdvancedError])

  const commitRows = (nextRows: CustomHeaderRow[]) => {
    setRows(nextRows)
    const { headers, error } = compileHeaderRows(nextRows)
    setHeaderError(error)
    form.setAdvancedError('headers', error)
    if (error !== null) return
    localSignatureRef.current = JSON.stringify(headers ?? null)
    form.setField('headers', headers)
  }

  const addRow = () => {
    setRows(current => [...current, { id: crypto.randomUUID(), key: '', value: '' }])
  }

  const updateRow = (id: string, patch: Partial<Pick<CustomHeaderRow, 'key' | 'value'>>) => {
    const nextRows = rows.map(row => (row.id === id ? { ...row, ...patch } : row))
    commitRows(nextRows)
  }

  const removeRow = (id: string) => {
    commitRows(rows.filter(row => row.id !== id))
  }

  const configuredCount = isRecord(form.draft.headers) ? Object.keys(form.draft.headers).length : 0

  return (
    <section className="models-card models-advanced-card" aria-label="自定义请求头">
      <div className="models-card__header">
        <div>
          <div className="models-catalog__title-row">
            <strong>自定义请求头</strong>
            {configuredCount > 0 && (
              <span className="settings-count-pill">{configuredCount} 项</span>
            )}
          </div>
          <small>随模型请求与“获取模型列表”一并发送，适用于代理鉴权或自定义网关标记。</small>
        </div>
        <SettingsButton
          variant="subtle"
          disabled={form.blocked}
          icon={<Plus size={14} aria-hidden="true" />}
          onClick={addRow}
        >
          添加请求头
        </SettingsButton>
      </div>
      <div className="models-card__body">
        {rows.length === 0 ? (
          <p className="models-advanced-empty">尚未添加自定义请求头。</p>
        ) : (
          <div className="models-kv-list">
            {rows.map((row, index) => (
              <div key={row.id} className="models-kv-row">
                <SettingsInput
                  className="models-mono-input"
                  aria-label={`第 ${String(index + 1)} 个请求头名称`}
                  placeholder="例如：X-Custom-Header"
                  value={row.key}
                  disabled={form.blocked}
                  onValueChange={next => {
                    updateRow(row.id, { key: next })
                  }}
                />
                <SettingsInput
                  className="models-mono-input"
                  aria-label={`第 ${String(index + 1)} 个请求头值`}
                  placeholder="请求头值"
                  value={row.value}
                  disabled={form.blocked}
                  onValueChange={next => {
                    updateRow(row.id, { value: next })
                  }}
                />
                <SettingsButton
                  variant="ghost"
                  aria-label={`删除请求头 ${row.key || String(index + 1)}`}
                  disabled={form.blocked}
                  icon={<Trash2 size={14} aria-hidden="true" />}
                  onClick={() => {
                    removeRow(row.id)
                  }}
                />
              </div>
            ))}
          </div>
        )}
        {headerError !== null && (
          <p className="settings-inline-error" role="alert">
            {headerError}
          </p>
        )}
      </div>
    </section>
  )
}

function CompatQuickSwitches({
  compatValue,
  disabled,
  onChange,
}: {
  readonly compatValue: Record<string, unknown>
  readonly disabled: boolean
  readonly onChange: (next: Record<string, unknown>) => void
}) {
  const toggleFlag = (key: string) => {
    const next = { ...compatValue }
    const current = next[key]
    if (current === undefined) next[key] = true
    else if (current === true) next[key] = false
    else delete next[key]
    onChange(next)
  }

  return (
    <div className="models-compat-chips" role="group" aria-label="常用 compat 兼容开关">
      {QUICK_COMPAT_BOOLEAN_SWITCHES.map(item => {
        const value = compatValue[item.key]
        let stateLabel = '默认'
        if (value === true) stateLabel = '开'
        else if (value === false) stateLabel = '关'
        return (
          <button
            key={item.key}
            type="button"
            className="models-compat-chip"
            data-state={value === undefined ? 'unset' : String(value)}
            disabled={disabled}
            onClick={() => {
              toggleFlag(item.key)
            }}
          >
            <span>{item.label}</span>
            <small>{stateLabel}</small>
          </button>
        )
      })}
    </div>
  )
}

function ExtraOptionRow({
  spec,
  value,
  disabled,
  onChangeValue,
  onValidationError,
  onRemove,
}: {
  readonly spec: ProviderExtraOptionSpec
  readonly value: unknown
  readonly disabled: boolean
  readonly onChangeValue: (nextValue: unknown) => void
  readonly onValidationError: (error: string | null) => void
  readonly onRemove: () => void
}) {
  const [rawText, setRawText] = useState(() => formatExtraOptionValue(value))
  const [rowError, setRowError] = useState<string | null>(null)
  const syncedSignatureRef = useRef(JSON.stringify(value))

  useEffect(() => {
    const nextSignature = JSON.stringify(value)
    if (nextSignature === syncedSignatureRef.current) return
    syncedSignatureRef.current = nextSignature
    setRawText(formatExtraOptionValue(value))
    setRowError(null)
    onValidationError(null)
  }, [onValidationError, value])

  const commitText = (nextText: string) => {
    setRawText(nextText)
    const result = parseExtraOptionInput(spec.key, nextText)
    setRowError(result.error)
    onValidationError(result.error)
    if (result.error === null && result.value !== undefined) {
      syncedSignatureRef.current = JSON.stringify(result.value)
      onChangeValue(result.value)
    }
  }

  const isJsonField = spec.kind === 'json-object' || spec.kind === 'json-array'
  const compatRecord = spec.key === 'compat' && isRecord(value) ? value : null

  const renderControl = () => {
    if (spec.kind === 'enum' && spec.enumOptions !== undefined) {
      return (
        <SettingsSelect
          label={`额外选项 ${spec.key}`}
          value={typeof value === 'string' ? value : ''}
          disabled={disabled}
          options={spec.enumOptions}
          placeholder={spec.placeholder}
          onChange={next => {
            syncedSignatureRef.current = JSON.stringify(next)
            setRawText(next)
            setRowError(null)
            onValidationError(null)
            onChangeValue(next)
          }}
        />
      )
    }
    if (isJsonField) {
      return (
        <div className="models-extra-json">
          {compatRecord !== null && (
            <CompatQuickSwitches
              compatValue={compatRecord}
              disabled={disabled}
              onChange={nextCompat => {
                syncedSignatureRef.current = JSON.stringify(nextCompat)
                setRawText(formatExtraOptionValue(nextCompat))
                setRowError(null)
                onValidationError(null)
                onChangeValue(nextCompat)
              }}
            />
          )}
          <textarea
            className="models-json-textarea models-json-textarea--compact"
            aria-label={`额外选项 ${spec.key}`}
            rows={4}
            spellCheck={false}
            disabled={disabled}
            placeholder={spec.placeholder}
            value={rawText}
            onChange={event => {
              commitText(event.currentTarget.value)
            }}
          />
        </div>
      )
    }
    return (
      <SettingsInput
        className="models-mono-input"
        aria-label={`额外选项 ${spec.key}`}
        placeholder={spec.placeholder}
        value={rawText}
        disabled={disabled}
        onValueChange={commitText}
      />
    )
  }

  return (
    <div className="models-extra-row" data-extra-option={spec.key}>
      <div className="models-extra-row__head">
        <div>
          <strong>{spec.label}</strong>
          <small>{spec.description}</small>
        </div>
        <SettingsButton
          variant="ghost"
          aria-label={`移除额外选项 ${spec.key}`}
          disabled={disabled}
          icon={<Trash2 size={14} aria-hidden="true" />}
          onClick={onRemove}
        />
      </div>

      {renderControl()}

      {rowError !== null && (
        <p className="settings-inline-error" role="alert">
          {rowError}
        </p>
      )}
    </div>
  )
}

function ExtraOptionsCard({ form }: { readonly form: ModelProviderFormState }) {
  const { setAdvancedError } = form
  const activeKeys = useMemo(() => activeExtraOptionKeys(form.draft), [form.draft])
  const availableOptions = useMemo(
    () => PI_AI_EXTRA_OPTIONS.filter(spec => !activeKeys.includes(spec.key)),
    [activeKeys],
  )
  const [selectedOption, setSelectedOption] = useState('')
  const [optionErrors, setOptionErrors] = useState<Readonly<Record<string, string>>>({})

  useEffect(() => {
    const activeSet = new Set(activeKeys)
    setOptionErrors(current => {
      const staleKeys = Object.keys(current).filter(key => !activeSet.has(key))
      if (staleKeys.length === 0) return current
      const next = { ...current }
      for (const key of staleKeys) delete next[key]
      return next
    })
  }, [activeKeys])

  useEffect(() => {
    const firstError = Object.values(optionErrors)[0] ?? null
    setAdvancedError('extraOptions', firstError)
  }, [optionErrors, setAdvancedError])

  const addOption = (key: string) => {
    const spec = PI_AI_EXTRA_OPTIONS.find(item => item.key === key)
    if (spec === undefined) return
    form.setField(spec.key, structuredClone(spec.defaultValue))
    setSelectedOption('')
  }

  const removeOption = (key: string) => {
    form.setField(key, undefined)
    setOptionErrors(current => {
      if (!Object.hasOwn(current, key)) return current
      const next = { ...current }
      delete next[key]
      return next
    })
  }

  const quickAvailable = availableOptions.filter(option => option.quick)

  return (
    <section className="models-card models-advanced-card" aria-label="额外选项">
      <div className="models-card__header">
        <div>
          <div className="models-catalog__title-row">
            <SlidersHorizontal size={14} aria-hidden="true" />
            <strong>额外选项</strong>
            {activeKeys.length > 0 && (
              <span className="settings-count-pill">{activeKeys.length} 项</span>
            )}
          </div>
          <small>按 pi-ai 配置 schema 扩展超时、缓存策略、思考深度或协议兼容开关。</small>
        </div>
      </div>

      <div className="models-card__body">
        {availableOptions.length > 0 && (
          <div className="models-extra-picker">
            <SettingsSelect
              label="选择要添加的额外选项"
              placeholder="选择 pi-ai 额外选项…"
              value={selectedOption}
              disabled={form.blocked}
              options={availableOptions.map(spec => ({ value: spec.key, label: spec.label }))}
              onChange={setSelectedOption}
            />
            <SettingsButton
              variant="subtle"
              disabled={form.blocked || selectedOption === ''}
              icon={<Plus size={14} aria-hidden="true" />}
              onClick={() => {
                if (selectedOption) addOption(selectedOption)
              }}
            >
              添加选项
            </SettingsButton>
          </div>
        )}

        {quickAvailable.length > 0 && (
          <div className="models-extra-quick-row">
            <span>常用快捷项：</span>
            {quickAvailable.map(spec => (
              <button
                key={spec.key}
                type="button"
                className="models-extra-quick-chip"
                disabled={form.blocked}
                onClick={() => {
                  addOption(spec.key)
                }}
              >
                + {spec.key}
              </button>
            ))}
          </div>
        )}

        {activeKeys.length === 0 ? (
          <p className="models-advanced-empty">尚未覆盖额外选项，当前均沿用 pi-ai 默认值。</p>
        ) : (
          <div className="models-extra-list">
            {activeKeys.map(key => {
              const spec = PI_AI_EXTRA_OPTIONS.find(item => item.key === key)
              if (spec === undefined) return null
              return (
                <ExtraOptionRow
                  key={spec.key}
                  spec={spec}
                  value={form.draft[spec.key]}
                  disabled={form.blocked}
                  onChangeValue={nextValue => {
                    form.setField(spec.key, nextValue)
                  }}
                  onValidationError={error => {
                    setOptionErrors(current => {
                      if (error === null) {
                        if (!Object.hasOwn(current, spec.key)) return current
                        const next = { ...current }
                        delete next[spec.key]
                        return next
                      }
                      if (current[spec.key] === error) return current
                      return { ...current, [spec.key]: error }
                    })
                  }}
                  onRemove={() => {
                    removeOption(spec.key)
                  }}
                />
              )
            })}
          </div>
        )}
      </div>
    </section>
  )
}

function ConfigJsonEditorCard({ form }: { readonly form: ModelProviderFormState }) {
  const { setAdvancedError } = form
  const [open, setOpen] = useState(false)
  const includeKeyRef = form.credential?.configured === true || form.key.trim().length > 0
  const canonicalJson = useMemo(
    () =>
      serializeProviderProfileJson(form.draft, {
        keyRef: form.keyRef,
        includeKeyRef,
      }),
    [form.draft, form.keyRef, includeKeyRef],
  )
  const [jsonText, setJsonText] = useState(canonicalJson)
  const [jsonError, setJsonError] = useState<string | null>(null)
  const lastAppliedDraftRef = useRef(JSON.stringify(form.draft))
  const lastSyncedCanonicalRef = useRef(canonicalJson)

  // 上方表单任意字段或合成凭据引用更新时，自动把规范配置 JSON 同步到编辑器。
  useEffect(() => {
    const currentSignature = JSON.stringify(form.draft)
    const draftChanged = currentSignature !== lastAppliedDraftRef.current
    const syntheticChanged = jsonError === null && canonicalJson !== lastSyncedCanonicalRef.current
    if (!draftChanged && !syntheticChanged) return
    lastAppliedDraftRef.current = currentSignature
    lastSyncedCanonicalRef.current = canonicalJson
    setJsonText(canonicalJson)
    setJsonError(null)
    setAdvancedError('json', null)
  }, [canonicalJson, form.draft, jsonError, setAdvancedError])

  const applyValidatedJson = (nextText: string, preserveSyntheticKeyRef: boolean) => {
    setJsonText(nextText)
    const result = parseAndValidateProviderProfileJson(nextText, {
      isDeepSeek: form.isDeepSeek,
      protocols: form.protocols,
    })
    setJsonError(result.error)
    setAdvancedError('json', result.error)
    if (result.error !== null || result.draft === undefined) return
    const nextDraft = { ...result.draft }
    // 仅点击“格式化”且原本草稿不含 `apiKeyEnv` 时，不把仅用于预览的合成引用写回草稿造成假脏态。
    if (
      preserveSyntheticKeyRef &&
      includeKeyRef &&
      !Object.hasOwn(form.draft, 'apiKeyEnv') &&
      nextDraft.apiKeyEnv === form.keyRef
    ) {
      delete nextDraft.apiKeyEnv
    }
    const nextSignature = JSON.stringify(nextDraft)
    lastSyncedCanonicalRef.current = serializeProviderProfileJson(nextDraft, {
      keyRef: form.keyRef,
      includeKeyRef,
    })
    if (nextSignature !== JSON.stringify(form.draft)) {
      lastAppliedDraftRef.current = nextSignature
      form.replaceDraft(nextDraft)
    }
  }

  const handleJsonChange = (nextText: string) => {
    applyValidatedJson(nextText, false)
  }

  const handleFormat = () => {
    const formatted = formatProviderProfileJson(jsonText)
    if (formatted.error !== null || formatted.formatted === undefined) {
      setJsonError(formatted.error)
      setAdvancedError('json', formatted.error)
      return
    }
    applyValidatedJson(formatted.formatted, true)
  }

  return (
    <section className="models-collapse models-json-section" aria-label="配置 JSON">
      <div className="models-json-header">
        <button
          type="button"
          className="models-collapse__trigger"
          aria-expanded={open}
          onClick={() => {
            setOpen(current => !current)
          }}
        >
          <ChevronRight
            size={14}
            className={`models-collapse__arrow${open ? ' is-open' : ''}`}
            aria-hidden="true"
          />
          <Code2 size={14} aria-hidden="true" />
          <span>配置 JSON</span>
          <span className="models-collapse__summary">
            {jsonError !== null ? '存在校验错误' : '与上方表单双向同步（仅含 apiKeyEnv 引用）'}
          </span>
        </button>
        {open && (
          <SettingsButton
            variant="subtle"
            aria-label="格式化配置 JSON"
            disabled={form.blocked}
            icon={<Braces size={13} aria-hidden="true" />}
            onClick={handleFormat}
          >
            格式化
          </SettingsButton>
        )}
      </div>

      {open && (
        <div className="models-collapse__panel models-json-panel">
          <textarea
            className="models-json-textarea"
            aria-label="提供商配置 JSON"
            rows={12}
            spellCheck={false}
            disabled={form.blocked}
            value={jsonText}
            onChange={event => {
              handleJsonChange(event.currentTarget.value)
            }}
          />
          {jsonError !== null && (
            <p className="settings-inline-error" role="alert">
              {jsonError}
            </p>
          )}
          <small className="models-field__hint">
            直接编辑 JSON 会即时同步上方表单；落盘仅保存 apiKeyEnv 凭据引用，不会写入明文 API Key。
          </small>
        </div>
      )}
    </section>
  )
}

/** 渲染供应商高级配置区：自定义请求头、pi-ai 额外选项与双向联动配置 JSON 编辑器。 */
export function ProviderAdvancedConfigSection({ form }: ProviderAdvancedConfigSectionProps) {
  return (
    <div className="models-advanced-section">
      {!form.isDeepSeek && <CustomHeadersCard form={form} />}
      {!form.isDeepSeek && <ExtraOptionsCard form={form} />}
      <ConfigJsonEditorCard form={form} />
    </div>
  )
}
