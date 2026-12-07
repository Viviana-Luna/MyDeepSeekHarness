/**
 * 统一的供应商连接与模型表单主体：
 * 供「添加供应商」与「编辑供应商」共用，按「供应商标识 → 名称与备注 → 官网链接 → 接口格式 → API Key（含获取链接）→ Base URL → 模型配置」排布。
 * 运行在 renderer；API Key 仅由外层提交至本机私有凭据文件，不回显明文。
 */
import { Button, Input, Select } from 'antd'
import { ExternalLink, Trash2 } from 'lucide-react'
import { ModelCatalogEditor } from './ModelCatalogEditor.tsx'
import { asString, describeCredentialBadge, formatApiProtocol } from './model-provider-meta.ts'
import { ProviderBrandIcon } from './ProviderBrandIcon.tsx'
import type { ModelProviderFormState } from './useModelProviderForm.ts'

/** 统一供应商表单字段属性。 */
export interface ModelProviderFormFieldsProps {
  readonly form: ModelProviderFormState
  readonly readOnly: boolean
  readonly displayTitle: string
  readonly note: string
  readonly websiteUrl: string
  readonly apiKeyUrl?: string | undefined
  readonly onChangeNote: (value: string) => void
  readonly onChangeWebsiteUrl: (value: string) => void
  readonly onOpenRemoveKey?: (() => void) | undefined
}

function resolveSafeHttpUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim() ?? ''
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    return ['http:', 'https:'].includes(parsed.protocol) ? parsed.href : null
  } catch {
    return null
  }
}

function ProviderIdentitySection({
  form,
  displayTitle,
  note,
  websiteUrl,
  onChangeNote,
  onChangeWebsiteUrl,
}: {
  readonly form: ModelProviderFormState
  readonly displayTitle: string
  readonly note: string
  readonly websiteUrl: string
  readonly onChangeNote: (value: string) => void
  readonly onChangeWebsiteUrl: (value: string) => void
}) {
  const nameValue = form.declared ? asString(form.draft.displayName) : displayTitle
  return (
    <>
      <div className="models-field">
        <label className="models-field__label" htmlFor="provider-field-id">
          <span>
            供应商标识 <i className="models-required-star">*</i>
          </span>
          {!form.custom && <code className="models-code-pill">{form.keyRef}</code>}
        </label>
        <Input
          id="provider-field-id"
          className="models-mono-input"
          aria-label="提供商 ID"
          value={form.route}
          disabled={!form.custom || form.blocked}
          placeholder="例如 bai-ling 或 my-gateway"
          onChange={event => {
            if (form.custom) form.setRoute(event.target.value)
          }}
        />
        <small className="models-field__hint">
          {form.custom
            ? '配置文件中的唯一标识符，只能使用小写字母、数字和连字符。'
            : '已注册供应商路由标识，创建后保持固定。'}
        </small>
      </div>

      <div className="models-field-grid">
        <div className="models-field">
          <label className="models-field__label" htmlFor="provider-field-name">
            <span>名称 {form.declared && <i className="models-required-star">*</i>}</span>
          </label>
          <div className="models-name-with-brand">
            <ProviderBrandIcon
              providerId={form.route || displayTitle}
              displayName={nameValue || displayTitle}
              baseURL={form.baseURL || websiteUrl}
              size="md"
            />
            <Input
              id="provider-field-name"
              aria-label="提供商显示名称"
              value={nameValue}
              disabled={!form.declared || form.blocked}
              placeholder="例如 BaiLing 或我的网关"
              onChange={event => {
                if (form.declared) form.setField('displayName', event.target.value)
              }}
            />
          </div>
        </div>

        <div className="models-field">
          <label className="models-field__label" htmlFor="provider-field-note">
            <span>备注</span>
          </label>
          <Input
            id="provider-field-note"
            aria-label="提供商备注"
            value={note}
            disabled={form.busy}
            placeholder="例如：公司专用账号"
            onChange={event => {
              onChangeNote(event.target.value)
            }}
          />
        </div>
      </div>

      <div className="models-field">
        <label className="models-field__label" htmlFor="provider-field-website">
          <span>官网链接</span>
        </label>
        <Input
          id="provider-field-website"
          aria-label="官网链接"
          value={websiteUrl}
          disabled={form.busy}
          placeholder="https://..."
          onChange={event => {
            onChangeWebsiteUrl(event.target.value)
          }}
        />
      </div>
    </>
  )
}

function ProviderConnectionSection({
  form,
  readOnly,
  displayTitle,
  websiteUrl,
  apiKeyUrl,
  onOpenRemoveKey,
}: {
  readonly form: ModelProviderFormState
  readonly readOnly: boolean
  readonly displayTitle: string
  readonly websiteUrl: string
  readonly apiKeyUrl?: string | undefined
  readonly onOpenRemoveKey?: (() => void) | undefined
}) {
  const credBadge = describeCredentialBadge(form.credential)
  const canRemoveKey =
    onOpenRemoveKey !== undefined &&
    form.credential?.configured === true &&
    form.credential.writable
  const resolvedKeyHref = resolveSafeHttpUrl(apiKeyUrl) ?? resolveSafeHttpUrl(websiteUrl)
  const keyAriaLabel = form.custom ? '自定义提供商 API 密钥' : `${displayTitle} API 密钥`
  const keyPlaceholder = form.credential?.configured
    ? '已保存至本机私有凭据文件；留空保留现值，输入新密钥可替换'
    : '只需要填这里，本机加密保存至私有凭据文件'

  return (
    <>
      {!form.isDeepSeek && form.protocols.length > 0 && (
        <div className="models-field">
          <label className="models-field__label" htmlFor="provider-field-protocol">
            <span>接口格式</span>
          </label>
          <Select<string>
            id="provider-field-protocol"
            aria-label="API 协议"
            placeholder="选择接口格式"
            value={form.declared ? form.api || null : form.explicitApi || null}
            allowClear={!form.declared}
            disabled={form.blocked}
            options={form.protocols.map(value => ({
              value,
              label: formatApiProtocol(value),
            }))}
            onChange={value => {
              form.setField('api', value)
            }}
          />
        </div>
      )}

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
          <Input.Password
            id="provider-field-api-key"
            aria-label={keyAriaLabel}
            autoComplete="off"
            spellCheck={false}
            value={form.key}
            disabled={readOnly || form.busy || form.credential?.writable === false}
            placeholder={keyPlaceholder}
            onChange={event => {
              form.setKey(event.target.value)
            }}
          />
          {canRemoveKey && (
            <Button
              danger
              disabled={form.busy || readOnly}
              icon={<Trash2 size={14} aria-hidden="true" />}
              onClick={onOpenRemoveKey}
            >
              移除密钥
            </Button>
          )}
        </div>
        <small className="models-field__hint">{credBadge.helperText}</small>
      </div>

      <div className="models-field">
        <label className="models-field__label" htmlFor="provider-field-base-url">
          <span>Base URL {form.custom && <i className="models-required-star">*</i>}</span>
          {!form.declared && <span className="models-field__optional">留空使用官方默认地址</span>}
        </label>
        <Input
          id="provider-field-base-url"
          allowClear={!form.custom}
          aria-label="API 地址"
          value={asString(form.draft.baseURL)}
          disabled={form.blocked}
          placeholder={asString(form.effective.baseURL) || 'https://api.example.com/v1'}
          onChange={event => {
            form.setField('baseURL', event.target.value)
          }}
        />
      </div>
    </>
  )
}

/** 渲染供应商标识、名称与备注、官网链接、接口格式、API Key、Base URL 与模型配置区。 */
export function ModelProviderFormFields({
  form,
  readOnly,
  displayTitle,
  note,
  websiteUrl,
  apiKeyUrl,
  onChangeNote,
  onChangeWebsiteUrl,
  onOpenRemoveKey,
}: ModelProviderFormFieldsProps) {
  return (
    <div className="models-unified-fields">
      <ProviderIdentitySection
        form={form}
        displayTitle={displayTitle}
        note={note}
        websiteUrl={websiteUrl}
        onChangeNote={onChangeNote}
        onChangeWebsiteUrl={onChangeWebsiteUrl}
      />

      <ProviderConnectionSection
        form={form}
        readOnly={readOnly}
        displayTitle={displayTitle}
        websiteUrl={websiteUrl}
        apiKeyUrl={apiKeyUrl}
        onOpenRemoveKey={onOpenRemoveKey}
      />

      <ModelCatalogEditor
        models={form.models}
        inherited={!form.ownsModels && !form.custom}
        canReset={!form.declared}
        inputField={form.inputField}
        {...(form.declared ? { providerApi: form.api } : {})}
        disabled={form.blocked}
        discover={form.discover}
        onChange={next => {
          form.setField('models', next)
        }}
        onReset={() => {
          form.setField('models', undefined)
        }}
      />
    </div>
  )
}
