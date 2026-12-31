/**
 * 提供商详情编辑视图：运行在 renderer，与「添加提供商」复用统一表单与 Hook，
 * 管理连接参数、API 密钥移除确认、本地备注/官网元数据同步以及危险移除入口。
 * 不持有独立后台订阅，所有持久化变更经 Hook 与父回调提交。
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

/** 提供商详情编辑视图组件属性。 */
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

interface EditorFeedbackBadge {
  readonly label: string
  readonly tone: 'warning' | 'accent' | 'neutral'
}

function computeEditorFeedback(state: {
  readonly committed: boolean
  readonly busy: boolean
  readonly isDirty: boolean
  readonly readOnly: boolean
}): EditorFeedbackBadge | null {
  if (state.committed) return { label: '待保存密钥', tone: 'warning' }
  if (state.busy) return { label: '正在保存…', tone: 'neutral' }
  if (state.isDirty) return { label: '未保存更改', tone: 'accent' }
  if (state.readOnly) return { label: '只读模式', tone: 'neutral' }
  return null
}

function KeyRemovalConfirmModal({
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

function EditorHeaderBar({
  provider,
  baseURL,
  subtitle,
  badge,
  feedback,
  busy,
  onBack,
}: {
  readonly provider: HostModelProvider
  readonly baseURL: string
  readonly subtitle: string
  readonly badge: ReturnType<typeof describeCredentialBadge>
  readonly feedback: EditorFeedbackBadge | null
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
              data-state={badge.state === 'positive' ? 'positive' : undefined}
            >
              <StatusDot state={badge.state} />
              {badge.label}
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

function EditorDangerCard({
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

/** 渲染单个已配置模型提供商的子详情编辑页。 */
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
  const savedLocalMeta = readProviderLocalMeta(provider.provider)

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
  const initialNote = savedLocalMeta.note ?? ''
  const initialWebsite = savedLocalMeta.websiteUrl ?? matchedPreset?.websiteUrl ?? ''
  const [note, setNote] = useState(initialNote)
  const [websiteUrl, setWebsiteUrl] = useState(initialWebsite)

  const isLocalMetaDirty = note.trim() !== initialNote || websiteUrl.trim() !== initialWebsite
  const feedback = computeEditorFeedback({
    committed: form.committed,
    busy: form.busy,
    isDirty: form.isDirty || isLocalMetaDirty,
    readOnly,
  })
  const badge = describeCredentialBadge(form.credential)

  const navigateBack = () => {
    if (form.committed) void reload()
    onClose()
  }

  const handleFormSubmit = (event: FormEvent) => {
    event.preventDefault()
    // 若仅修改了前端本地备注/官网链接，直接落盘 localStorage 并返回，避免无意义的 Host 写入。
    if (!form.isDirty && isLocalMetaDirty) {
      writeProviderLocalMeta(provider.provider, { note, websiteUrl })
      onClose()
      return
    }
    void form.submit()
  }

  const executeKeyRemoval = async () => {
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
      <EditorHeaderBar
        provider={provider}
        baseURL={form.baseURL || websiteUrl}
        subtitle={matchedPreset?.domain ?? provider.provider}
        badge={badge}
        feedback={feedback}
        busy={form.busy}
        onBack={navigateBack}
      />

      <form
        className="models-detail-form"
        aria-label={`配置 ${provider.displayName}`}
        onSubmit={handleFormSubmit}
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
            <SettingsButton variant="subtle" disabled={form.busy} onClick={navigateBack}>
              取消
            </SettingsButton>
            <SettingsButton variant="primary" type="submit" loading={form.busy} disabled={readOnly}>
              {form.committed ? '重试保存密钥' : '保存更改'}
            </SettingsButton>
          </div>
        </div>
      </form>

      {removable && (
        <EditorDangerCard
          displayName={provider.displayName}
          disabled={readOnly || form.busy}
          onRequestRemove={onRequestRemove}
        />
      )}

      <KeyRemovalConfirmModal
        open={confirmRemoveKey}
        providerName={provider.displayName}
        busy={removingKey}
        error={removeKeyError}
        onCancel={() => {
          if (!removingKey) setConfirmRemoveKey(false)
        }}
        onConfirm={() => {
          void executeKeyRemoval()
        }}
      />
    </div>
  )
}
