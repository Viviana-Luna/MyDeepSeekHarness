/**
 * 浏览器网站规则列表组件：在 renderer 提供网站来源批量输入、规范化去重与圆角芯片移除交互。
 * 来源格式校验统一委托给 `src/shared/automation.ts` 的 `normalizeOriginRule`，不直接持有主进程资源。
 */
import { AlertCircle, Plus, ShieldBan, X } from 'lucide-react'
import { useState, type ClipboardEvent } from 'react'
import { normalizeOriginRule } from '../../../../shared/automation.ts'
import { SettingsButton, SettingsInput } from './SettingsPrimitives.tsx'

const MAX_ORIGIN_RULES = 100
const BATCH_DELIMITER = /[\r\n,，;；\s]+/u

/** 网站规则批量解析与校验结果。 */
export type ParseBatchOriginsResult =
  | { readonly ok: true; readonly nextOrigins: string[]; readonly addedCount: number }
  | { readonly ok: false; readonly error: string }

/** 网站白名单或黑名单规则管理块属性。 */
export interface AutomationOriginListProps {
  readonly title: string
  readonly description: string
  readonly inputAriaLabel: string
  readonly addButtonAriaLabel: string
  readonly placeholder: string
  readonly emptyText: string
  readonly origins: readonly string[]
  readonly saving: boolean
  readonly tone?: 'default' | 'danger'
  readonly badge?: string
  onSave(nextOrigins: string[]): void
}

function splitRawOrigins(raw: string): string[] {
  return raw
    .split(BATCH_DELIMITER)
    .map(segment => segment.trim())
    .filter(Boolean)
}

/**
 * 解析并规范化单条或批量输入的网站地址，自动校验协议头并过滤重复项。
 * 支持换行、中英文逗号、分号与空白分隔。
 */
export function parseBatchOrigins(
  raw: string,
  existing: readonly string[],
): ParseBatchOriginsResult {
  const tokens = splitRawOrigins(raw)
  if (tokens.length === 0) {
    return { ok: false, error: '请输入有效的网站地址，例如 https://docs.example.com' }
  }

  const seen = new Set(existing)
  const merged = [...existing]
  let addedCount = 0

  for (const token of tokens) {
    let normalized: string
    try {
      normalized = normalizeOriginRule(token)
    } catch (error) {
      const reason =
        error instanceof Error ? error.message : `无法识别网站地址「${token}」，请包含协议头`
      return { ok: false, error: reason }
    }
    if (!seen.has(normalized)) {
      seen.add(normalized)
      merged.push(normalized)
      addedCount += 1
    }
  }

  if (merged.length > MAX_ORIGIN_RULES) {
    return { ok: false, error: `最多添加 ${String(MAX_ORIGIN_RULES)} 条网站规则` }
  }
  if (addedCount === 0) {
    return { ok: false, error: '输入的网站已在当前列表中' }
  }
  return { ok: true, nextOrigins: merged, addedCount }
}

function OriginListHeader({
  title,
  description,
  badge,
  count,
  isDanger,
}: {
  readonly title: string
  readonly description: string
  readonly badge: string | undefined
  readonly count: number
  readonly isDanger: boolean
}) {
  return (
    <div className="automation-block-header">
      <div className="automation-block-header__copy">
        <div className="automation-block-header__title-row">
          {isDanger && (
            <ShieldBan size={15} className="automation-block-header__icon" aria-hidden="true" />
          )}
          <strong>{title}</strong>
          {badge !== undefined && (
            <span className="automation-block-badge" data-tone={isDanger ? 'danger' : undefined}>
              {badge}
            </span>
          )}
          {count > 0 && <span className="automation-block-badge">{count} 项</span>}
        </div>
        <small>{description}</small>
      </div>
    </div>
  )
}

function OriginChipCollection({
  title,
  origins,
  emptyText,
  isDanger,
  saving,
  onRemove,
}: {
  readonly title: string
  readonly origins: readonly string[]
  readonly emptyText: string
  readonly isDanger: boolean
  readonly saving: boolean
  onRemove(origin: string): void
}) {
  if (origins.length === 0) {
    return <p className="automation-origin-empty">{emptyText}</p>
  }
  return (
    <ul className="automation-origin-chips" aria-label={title}>
      {origins.map(origin => (
        <li
          key={origin}
          className="automation-origin-chip"
          data-tone={isDanger ? 'danger' : undefined}
        >
          <span className="automation-origin-chip__label" title={origin}>
            {origin}
          </span>
          <button
            type="button"
            className="automation-origin-chip__remove"
            aria-label={`移除 ${origin}`}
            disabled={saving}
            onClick={() => {
              onRemove(origin)
            }}
          >
            <X size={12} aria-hidden="true" />
          </button>
        </li>
      ))}
    </ul>
  )
}

/** 渲染整宽网站规则编辑块，支持批量粘贴、即时校验提示与芯片移除。 */
export function AutomationOriginList({
  title,
  description,
  inputAriaLabel,
  addButtonAriaLabel,
  placeholder,
  emptyText,
  origins,
  saving,
  tone = 'default',
  badge,
  onSave,
}: AutomationOriginListProps) {
  const [draft, setDraft] = useState('')
  const [error, setError] = useState<string | null>(null)
  const isDanger = tone === 'danger'

  const submitDraft = () => {
    if (saving || !draft.trim()) return
    const result = parseBatchOrigins(draft, origins)
    if (!result.ok) {
      setError(result.error)
      return
    }
    setError(null)
    setDraft('')
    onSave(result.nextOrigins)
  }

  const handlePaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const text = event.clipboardData?.getData('text') ?? ''
    if (!/[\r\n]/u.test(text)) return
    // 单行输入框会剥离换行导致多行 URL 黏连，手动转为逗号分隔以保留多条记录。
    event.preventDefault()
    const joined = text
      .split(/\r?\n/u)
      .map(line => line.trim())
      .filter(Boolean)
      .join(', ')
    setDraft(current => (current.trim() ? `${current.trim()}, ${joined}` : joined))
    setError(null)
  }

  const removeOrigin = (origin: string) => {
    if (saving) return
    setError(null)
    onSave(origins.filter(item => item !== origin))
  }

  return (
    <div className="automation-block-row" data-tone={isDanger ? 'danger' : undefined}>
      <div className="automation-block-row__surface">
        <OriginListHeader
          title={title}
          description={description}
          badge={badge}
          count={origins.length}
          isDanger={isDanger}
        />

        <div className="automation-origin-input-row">
          <SettingsInput
            clearable
            aria-label={inputAriaLabel}
            placeholder={placeholder}
            status={error !== null ? 'error' : ''}
            value={draft}
            disabled={saving}
            onPaste={handlePaste}
            onValueChange={next => {
              setDraft(next)
              if (error !== null) setError(null)
            }}
            onPressEnter={submitDraft}
          />
          <SettingsButton
            variant="subtle"
            aria-label={addButtonAriaLabel}
            icon={<Plus size={14} aria-hidden="true" />}
            disabled={saving || !draft.trim()}
            onClick={submitDraft}
          >
            添加
          </SettingsButton>
        </div>

        {error !== null && (
          <p className="automation-inline-error" role="alert">
            <AlertCircle size={13} aria-hidden="true" />
            <span>{error}</span>
          </p>
        )}

        <OriginChipCollection
          title={title}
          origins={origins}
          emptyText={emptyText}
          isDanger={isDanger}
          saving={saving}
          onRemove={removeOrigin}
        />
      </div>
    </div>
  )
}
