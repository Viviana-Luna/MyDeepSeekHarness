/**
 * 模型提供商 API Key 输入控件：运行在 renderer。
 * 保持 `password` 密文输入框样式，并在旁侧提供「显示/隐藏」与「复制」按钮：
 * 已保存密钥默认密文展示，仅在用户主动点击显示或复制时经受信任主进程按需读取明文，
 * 并在隐藏、切换提供商或卸载时立即从内存清零。
 */
import { Check, Copy, Eye, EyeOff, ExternalLink, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { isRecord } from '../../../../shared/validation.ts'
import { useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { describeCredentialBadge } from './model-provider-meta.ts'
import { SettingsButton, SettingsInput } from './SettingsPrimitives.tsx'
import type { ModelProviderFormState } from './useModelProviderForm.ts'

/** API Key 输入区块组件属性。 */
export interface ProviderApiKeyFieldProps {
  readonly form: ModelProviderFormState
  readonly readOnly: boolean
  readonly displayTitle: string
  readonly resolvedKeyHref: string | null
  readonly onOpenRemoveKey?: (() => void) | undefined
}

async function fetchStoredSecret(
  store: ReturnType<typeof useWorkspaceStore>,
  ref: string,
): Promise<string> {
  const result = await store.callHost('readCredentialSecret', { ref })
  if (!isRecord(result) || typeof result.configured !== 'boolean') {
    throw new Error('未能识别凭据读取结果。')
  }
  if (!result.configured || typeof result.value !== 'string' || result.value.length === 0) {
    throw new Error('本机尚未保存可读取的密钥。')
  }
  return result.value
}

async function writeTextToClipboard(secret: string): Promise<void> {
  if (typeof navigator === 'undefined' || typeof navigator.clipboard?.writeText !== 'function') {
    throw new Error('当前环境暂不支持写入剪贴板，请先点击“显示”后手动复制。')
  }
  await navigator.clipboard.writeText(secret)
}

function cleanActionError(caught: unknown, fallback: string): string {
  if (!(caught instanceof Error)) return fallback
  return caught.message
    .replace(/^Error invoking remote method '[^']+': Error:\s*/u, '')
    .replace(/^Error:\s*/u, '')
}

function resolveDisplayedKeyValue(
  hasDraftKey: boolean,
  draftKey: string,
  revealed: boolean,
  revealedSavedSecret: string | null,
): string {
  if (hasDraftKey) return draftKey
  if (revealed) return revealedSavedSecret ?? ''
  return ''
}

function useApiKeySecretActions(form: ModelProviderFormState) {
  const store = useWorkspaceStore()
  const [revealed, setRevealed] = useState(false)
  const [revealedSavedSecret, setRevealedSavedSecret] = useState<string | null>(null)
  const [readingSecret, setReadingSecret] = useState(false)
  const [copyingSecret, setCopyingSecret] = useState(false)
  const [copied, setCopied] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const contextEpochRef = useRef(0)
  const revealSeqRef = useRef(0)
  const copySeqRef = useRef(0)
  const copiedTimerRef = useRef<number | null>(null)

  const clearCopiedTimer = () => {
    if (copiedTimerRef.current !== null) {
      window.clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = null
    }
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      contextEpochRef.current += 1
      clearCopiedTimer()
      setRevealedSavedSecret(null)
    }
  }, [])

  // 切换凭据引用、密钥被移除或保存完成后立即作废在途读取、清零已加载明文并恢复密文态。
  useEffect(() => {
    contextEpochRef.current += 1
    clearCopiedTimer()
    setRevealed(false)
    setRevealedSavedSecret(null)
    setReadingSecret(false)
    setCopyingSecret(false)
    setActionError(null)
    setCopied(false)
  }, [form.keyRef, form.credential?.configured])

  const isStoredConfigured = form.credential?.configured === true
  const hasDraftKey = form.key.length > 0

  const markCopied = () => {
    setCopied(true)
    clearCopiedTimer()
    copiedTimerRef.current = window.setTimeout(() => {
      copiedTimerRef.current = null
      if (mountedRef.current) setCopied(false)
    }, 2_000)
  }

  const clearRevealed = () => {
    contextEpochRef.current += 1
    setRevealed(false)
    setRevealedSavedSecret(null)
    setReadingSecret(false)
  }

  const invalidateForEdit = (resetReveal: boolean) => {
    contextEpochRef.current += 1
    setActionError(null)
    setRevealedSavedSecret(null)
    setReadingSecret(false)
    if (resetReveal) setRevealed(false)
  }

  const handleToggleReveal = async () => {
    setActionError(null)
    if (revealed) {
      clearRevealed()
      return
    }
    if (hasDraftKey || !isStoredConfigured) {
      setRevealed(true)
      return
    }
    const epoch = contextEpochRef.current
    const seq = (revealSeqRef.current += 1)
    setReadingSecret(true)
    try {
      const secret = await fetchStoredSecret(store, form.keyRef)
      if (
        !mountedRef.current ||
        contextEpochRef.current !== epoch ||
        revealSeqRef.current !== seq
      ) {
        return
      }
      setRevealedSavedSecret(secret)
      setRevealed(true)
    } catch (caught) {
      if (mountedRef.current && contextEpochRef.current === epoch && revealSeqRef.current === seq) {
        setActionError(cleanActionError(caught, '读取本机已保存密钥失败。'))
      }
    } finally {
      if (mountedRef.current && revealSeqRef.current === seq) setReadingSecret(false)
    }
  }

  const handleCopy = async () => {
    setActionError(null)
    const epoch = contextEpochRef.current
    const seq = (copySeqRef.current += 1)
    setCopyingSecret(true)
    try {
      let secretToCopy: string
      if (hasDraftKey) {
        secretToCopy = form.key
      } else if (revealedSavedSecret !== null) {
        secretToCopy = revealedSavedSecret
      } else {
        // 复制已保存的密文密钥时仅在局部作用域读取，不将其留在渲染状态中。
        secretToCopy = await fetchStoredSecret(store, form.keyRef)
      }
      if (!mountedRef.current || contextEpochRef.current !== epoch || copySeqRef.current !== seq) {
        return
      }
      await writeTextToClipboard(secretToCopy)
      if (mountedRef.current && contextEpochRef.current === epoch && copySeqRef.current === seq) {
        markCopied()
      }
    } catch (caught) {
      if (mountedRef.current && contextEpochRef.current === epoch && copySeqRef.current === seq) {
        setActionError(cleanActionError(caught, '复制密钥失败，请重试。'))
      }
    } finally {
      if (mountedRef.current && copySeqRef.current === seq) setCopyingSecret(false)
    }
  }

  return {
    revealed,
    revealedSavedSecret,
    readingSecret,
    copyingSecret,
    copied,
    actionError,
    invalidateForEdit,
    clearRevealed,
    handleToggleReveal,
    handleCopy,
  }
}

/** 渲染带显隐切换、按需明文读取与一键复制能力的 API Key 密文输入行。 */
export function ProviderApiKeyField({
  form,
  readOnly,
  displayTitle,
  resolvedKeyHref,
  onOpenRemoveKey,
}: ProviderApiKeyFieldProps) {
  const secretState = useApiKeySecretActions(form)
  const credBadge = describeCredentialBadge(form.credential)
  const isStoredConfigured = form.credential?.configured === true
  const hasDraftKey = form.key.length > 0
  const canRemoveKey =
    onOpenRemoveKey !== undefined && isStoredConfigured && form.credential?.writable === true
  const keyAriaLabel = form.custom ? '自定义提供商 API 密钥' : `${displayTitle} API 密钥`
  const keyPlaceholder = isStoredConfigured
    ? '••••••••••••••••（已保存，留空保留现值，点击右侧可显示或复制）'
    : '只需要填这里，本机安全保存至私有凭据文件'
  const inputDisabled = readOnly || form.busy || form.credential?.writable === false
  const canToggleReveal =
    !form.busy &&
    !secretState.readingSecret &&
    (hasDraftKey || isStoredConfigured || !inputDisabled)
  const canCopy = !form.busy && !secretState.copyingSecret && (hasDraftKey || isStoredConfigured)
  const displayedValue = resolveDisplayedKeyValue(
    hasDraftKey,
    form.key,
    secretState.revealed,
    secretState.revealedSavedSecret,
  )

  return (
    <div className="models-field">
      <div className="models-field__label">
        <label htmlFor="provider-field-api-key">API Key</label>
        {resolvedKeyHref !== null ? (
          <a
            className="models-get-key-link"
            href={resolvedKeyHref}
            target="_blank"
            rel="noreferrer"
          >
            <span>获取 API Key</span>
            <ExternalLink size={12} aria-hidden="true" />
          </a>
        ) : (
          <span className="models-field__optional">{credBadge.storageLabel}</span>
        )}
      </div>
      <div className="models-secret-row">
        <SettingsInput
          id="provider-field-api-key"
          type={secretState.revealed ? 'text' : 'password'}
          className="models-mono-input"
          aria-label={keyAriaLabel}
          autoComplete="off"
          spellCheck={false}
          value={displayedValue}
          disabled={inputDisabled}
          placeholder={keyPlaceholder}
          onValueChange={next => {
            // 任意编辑都立即作废在途读取并清零旧明文；已保存密钥被清空草稿时恢复密文态。
            secretState.invalidateForEdit(next === '' && isStoredConfigured)
            form.setKey(next)
          }}
        />
        <SettingsButton
          variant="subtle"
          aria-label={secretState.revealed ? '隐藏密钥' : '显示密钥'}
          title={secretState.revealed ? '隐藏密钥' : '显示密钥'}
          loading={secretState.readingSecret}
          disabled={!canToggleReveal}
          icon={
            secretState.revealed ? (
              <EyeOff size={14} aria-hidden="true" />
            ) : (
              <Eye size={14} aria-hidden="true" />
            )
          }
          onClick={() => {
            void secretState.handleToggleReveal()
          }}
        >
          {secretState.revealed ? '隐藏' : '显示'}
        </SettingsButton>
        <SettingsButton
          variant="subtle"
          aria-label="复制密钥"
          title="复制密钥"
          loading={secretState.copyingSecret}
          disabled={!canCopy}
          icon={
            secretState.copied ? (
              <Check size={14} aria-hidden="true" />
            ) : (
              <Copy size={14} aria-hidden="true" />
            )
          }
          onClick={() => {
            void secretState.handleCopy()
          }}
        >
          {secretState.copied ? '已复制' : '复制'}
        </SettingsButton>
        {canRemoveKey && (
          <SettingsButton
            variant="danger"
            disabled={
              form.busy || readOnly || secretState.readingSecret || secretState.copyingSecret
            }
            icon={<Trash2 size={14} aria-hidden="true" />}
            onClick={() => {
              secretState.clearRevealed()
              onOpenRemoveKey()
            }}
          >
            移除密钥
          </SettingsButton>
        )}
      </div>
      {secretState.actionError !== null && (
        <p className="settings-inline-error" role="alert">
          {secretState.actionError}
        </p>
      )}
      <small className="models-field__hint">{credBadge.helperText}</small>
    </div>
  )
}
