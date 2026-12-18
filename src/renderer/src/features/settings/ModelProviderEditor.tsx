/**
 * 提供商详情编辑页：与「添加提供商」共用统一表单结构，支持编辑连接凭据、备注、官网链接、模型配置与危险移除。
 * 运行在 renderer；复用 useModelProviderForm 保持设置差分、凭据重试与模型拉取逻辑一致。
 */
import { Modal } from 'antd'
import { ArrowLeft, ShieldAlert, Trash2 } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import type { ModelDraft } from './ModelCatalogEditor.tsx'
import { ModelProviderFormFields } from './ModelProviderFormFields.tsx'
import { describeCredentialBadge } from './model-provider-meta.ts'
import {
  matchVendorPresetForProvider,
  readProviderLocalMeta,
  writeProviderLocalMeta,
} from './model-vendor-presets.ts'
import { ProviderBrandIcon } from './ProviderBrandIcon.tsx'
import { SettingsButton, StatusDot } from './SettingsPrimitives.tsx'
import type { CredentialState, HostModelProvider, HostSettingsNamespace } from './settings-model.ts'
import { useModelProviderForm } from './useModelProviderForm.ts'

/** 提供商子详情页属性。 */
export interface ModelProviderEditorProps {
  readonly provider: HostModelProvider
  readonly namespace: HostSettingsNamespace
  readonly taken: readonly string[]
  readonly credentials: Readonly<Record<string, CredentialState>>
  readonly readOnly: boolean
  readonly removable: boolean
  readonly inheritedModels: readonly ModelDraft[]
  onClose(): void
  onRequestRemove(): void
  reload(): Promise<void>
  setCredential(reference: string, secret: string): Promise<boolean>
  unsetCredential(reference: string): Promise<boolean>
}

function resolveFeedbackPill(options: {
  readonly committed: boolean
  readonly busy: boolean
  readonly isDirty: boolean
  readonly readOnly: boolean
}): { readonly label: string; readonly tone: 'warning' | 'accent' | 'neutral' } | null {
  if (options.committed) return { label: '待保存密钥', tone: 'warning' }
  if (options.busy) return { label: '正在保存…', tone: 'neutral' }
  if (options.isDirty) return { label: '未保存更改', tone: 'accent' }
  if (options.readOnly) return { label: '只读模式', tone: 'neutral' }
  return null
}

function RemoveKeyConfirmModal({
  open,
  providerName,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  readonly open: boolean
  readonly providerName: string
  readonly busy: boolean
  readonly error: string | null
  onCancel(): void
  onConfirm(): void
}) {
  return (
    <Modal
      open={open}
      centered
      destroyOnHidden
      width={420}
      title="移除已保存的密钥？"
      okText="确认移除密钥"
      cancelText="取消"
      okButtonProps={{ danger: true }}
      confirmLoading={busy}
      cancelButtonProps={{ disabled: busy }}
      closable={!busy}
      mask={{ closable: !busy }}
      classNames={{
        container: 'mydsh-glass-dialog models-glass-modal',
        mask: 'mydsh-glass-mask',
      }}
      onCancel={onCancel}
      onOk={onConfirm}
    >
      <div className="models-danger-modal-body">
        <p>
          移除“{providerName}
          ”的本机密钥后，此提供商需要重新填写密钥或通过环境变量提供认证才能继续发起模型请求。
        </p>
        {error !== null && (
          <p className="settings-inline-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </Modal>
  )
}

function ProviderDetailHeader({
  provider,
  baseURL,
  subtitle,
  credBadge,
  feedback,
  busy,
  onBack,
}: {
  readonly provider: HostModelProvider
  readonly baseURL: string
  readonly subtitle: string
  readonly credBadge: ReturnType<typeof describeCredentialBadge>
  readonly feedback: ReturnType<typeof resolveFeedbackPill>
  readonly busy: boolean
  onBack(): void
}) {
  return (
    <header className="models-detail-header">
      <button type="button" className="models-back-button" disabled={busy} onClick={onBack}>
        <ArrowLeft size={15} aria-hidden="true" />
        <span>返回提供商</span>
      </button>

      <div className="models-vendor-banner">
        <ProviderBrandIcon
          providerId={provider.provider}
          displayName={provider.displayName}
          baseURL={baseURL}
          size="lg"
        />
        <div className="models-vendor-banner__copy">
          <div className="models-provider-title-row">
            <h2 id="settings-model-detail-title">{provider.displayName}</h2>
            {provider.declared && <span className="models-badge models-badge--custom">自定义</span>}
            <span
              className="settings-state-label models-credential-pill"
              data-state={credBadge.state === 'positive' ? 'positive' : undefined}
            >
              <StatusDot state={credBadge.state} />
              {credBadge.label}
            </span>
          </div>
          <small>{subtitle}</small>
        </div>
        {feedback !== null && (
          <span className="models-feedback-pill" data-tone={feedback.tone} role="status">
            {feedback.label}
          </span>
        )}
      </div>
    </header>
  )
}

function ProviderDangerZone({
  displayName,
  disabled,
  onRequestRemove,
}: {
  readonly displayName: string
  readonly disabled: boolean
  onRequestRemove(): void
}) {
  return (
    <section className="models-card models-card--danger" aria-label="危险操作">
      <div className="models-danger-zone">
        <div className="models-danger-zone__copy">
          <div className="models-danger-zone__title">
            <ShieldAlert size={15} aria-hidden="true" />
            <strong>移除提供商</strong>
          </div>
          <small>
            将移除“{displayName}
            ”的配置与独占密钥，已有会话记录会保留，但使用它的会话需要重新选择模型。
          </small>
        </div>
        <SettingsButton
          variant="danger"
          disabled={disabled}
          icon={<Trash2 size={14} aria-hidden="true" />}
          onClick={onRequestRemove}
        >
          移除提供商
        </SettingsButton>
      </div>
    </section>
  )
}

/** 渲染单个已配置提供商的子详情配置页。 */
export function ModelProviderEditor({
  provider,
  namespace,
  taken,
  credentials,
  readOnly,
  removable,
  inheritedModels,
  onClose,
  onRequestRemove,
  reload,
  setCredential,
  unsetCredential,
}: ModelProviderEditorProps) {
  const [confirmRemoveKey, setConfirmRemoveKey] = useState(false)
  const [removingKey, setRemovingKey] = useState(false)
  const [removeKeyError, setRemoveKeyError] = useState<string | null>(null)
  const initialLocalMeta = readProviderLocalMeta(provider.provider)

  const form = useModelProviderForm({
    provider,
    namespace,
    taken,
    credentials,
    readOnly,
    inheritedModels,
    reload,
    setCredential,
    onSaved: () => {
      writeProviderLocalMeta(provider.provider, { note, websiteUrl })
      onClose()
    },
  })

  const matchedPreset = matchVendorPresetForProvider(provider, form.baseURL)
  const [note, setNote] = useState(initialLocalMeta.note ?? '')
  const [websiteUrl, setWebsiteUrl] = useState(
    initialLocalMeta.websiteUrl ?? matchedPreset?.websiteUrl ?? '',
  )

  const localMetaDirty =
    note.trim() !== (initialLocalMeta.note ?? '') ||
    websiteUrl.trim() !== (initialLocalMeta.websiteUrl ?? matchedPreset?.websiteUrl ?? '')
  const feedback = resolveFeedbackPill({
    committed: form.committed,
    busy: form.busy,
    isDirty: form.isDirty || localMetaDirty,
    readOnly,
  })
  const credBadge = describeCredentialBadge(form.credential)

  const handleBack = () => {
    if (form.committed) void reload()
    onClose()
  }

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault()
    if (!form.isDirty && localMetaDirty) {
      writeProviderLocalMeta(provider.provider, { note, websiteUrl })
      onClose()
      return
    }
    void form.submit()
  }

  const handleConfirmRemoveKey = async () => {
    setRemovingKey(true)
    setRemoveKeyError(null)
    try {
      const ok = await unsetCredential(form.keyRef)
      if (ok) setConfirmRemoveKey(false)
      else setRemoveKeyError('移除密钥未完成，请稍后重试。')
    } finally {
      setRemovingKey(false)
    }
  }

  return (
    <div className="models-detail-view">
      <ProviderDetailHeader
        provider={provider}
        baseURL={form.baseURL || websiteUrl}
        subtitle={matchedPreset?.domain ?? provider.provider}
        credBadge={credBadge}
        feedback={feedback}
        busy={form.busy}
        onBack={handleBack}
      />

      <form
        className="models-detail-form"
        aria-label={`配置 ${provider.displayName}`}
        onSubmit={handleSubmit}
      >
        <ModelProviderFormFields
          form={form}
          readOnly={readOnly}
          displayTitle={provider.displayName}
          note={note}
          websiteUrl={websiteUrl}
          apiKeyUrl={matchedPreset?.apiKeyUrl}
          onChangeNote={setNote}
          onChangeWebsiteUrl={setWebsiteUrl}
          onOpenRemoveKey={() => {
            setRemoveKeyError(null)
            setConfirmRemoveKey(true)
          }}
        />

        {form.error !== null && (
          <p className="settings-inline-error" role="alert">
            {form.error}
          </p>
        )}

        <div className="models-detail-footer">
          <small className="models-detail-footer__hint">
            {form.committed
              ? '配置已写入，仅 API Key 待重试保存。'
              : '连接设置与模型将在点击保存后统一生效。'}
          </small>
          <div className="models-detail-footer__actions">
            <SettingsButton variant="subtle" disabled={form.busy} onClick={handleBack}>
              取消
            </SettingsButton>
            <SettingsButton variant="primary" type="submit" loading={form.busy} disabled={readOnly}>
              {form.committed ? '重试保存密钥' : '保存更改'}
            </SettingsButton>
          </div>
        </div>
      </form>

      {removable && (
        <ProviderDangerZone
          displayName={provider.displayName}
          disabled={readOnly || form.busy}
          onRequestRemove={onRequestRemove}
        />
      )}

      <RemoveKeyConfirmModal
        open={confirmRemoveKey}
        providerName={provider.displayName}
        busy={removingKey}
        error={removeKeyError}
        onCancel={() => {
          if (!removingKey) setConfirmRemoveKey(false)
        }}
        onConfirm={() => {
          void handleConfirmRemoveKey()
        }}
      />
    </div>
  )
}
