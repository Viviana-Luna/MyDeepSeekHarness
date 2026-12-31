/**
 * 统一的供应商连接与模型表单主体：
 * 供「添加供应商」与「编辑供应商」共用，按「供应商标识 → 名称与备注 → 官网链接 → 接口格式 → API Key（显隐/复制）→ Base URL → 模型配置 → 高级配置（自定义请求头、额外选项、配置 JSON）」排布。
 * 运行在 renderer；API Key 默认密文展示，仅在用户主动显隐或复制时经主进程按需读取本机凭据明文。
 */
import { ModelCatalogEditor } from './ModelCatalogEditor.tsx'
import { asString, formatApiProtocol } from './model-provider-meta.ts'
import { ProviderAdvancedConfigSection } from './ProviderAdvancedConfigSection.tsx'
import { ProviderApiKeyField } from './ProviderApiKeyField.tsx'
import { ProviderBrandIcon } from './ProviderBrandIcon.tsx'
import { SettingsInput, SettingsSelect } from './SettingsPrimitives.tsx'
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
        <SettingsInput
          id="provider-field-id"
          className="models-mono-input"
          aria-label="提供商 ID"
          value={form.route}
          disabled={!form.custom || form.blocked}
          placeholder="例如 bai-ling 或 my-gateway"
          onValueChange={next => {
            if (form.custom) form.setRoute(next)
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
            <SettingsInput
              id="provider-field-name"
              aria-label="提供商显示名称"
              value={nameValue}
              disabled={!form.declared || form.blocked}
              placeholder="例如 BaiLing 或我的网关"
              onValueChange={next => {
                if (form.declared) form.setField('displayName', next)
              }}
            />
          </div>
        </div>

        <div className="models-field">
          <label className="models-field__label" htmlFor="provider-field-note">
            <span>备注</span>
          </label>
          <SettingsInput
            id="provider-field-note"
            aria-label="提供商备注"
            value={note}
            disabled={form.busy}
            placeholder="例如：公司专用账号"
            onValueChange={onChangeNote}
          />
        </div>
      </div>

      <div className="models-field">
        <label className="models-field__label" htmlFor="provider-field-website">
          <span>官网链接</span>
        </label>
        <SettingsInput
          id="provider-field-website"
          aria-label="官网链接"
          value={websiteUrl}
          disabled={form.busy}
          placeholder="https://..."
          onValueChange={onChangeWebsiteUrl}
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
  const resolvedKeyHref = resolveSafeHttpUrl(apiKeyUrl) ?? resolveSafeHttpUrl(websiteUrl)

  return (
    <>
      {!form.isDeepSeek && form.protocols.length > 0 && (
        <div className="models-field">
          <div className="models-field__label">
            <span>接口格式</span>
          </div>
          <SettingsSelect
            label="API 协议"
            placeholder="选择接口格式"
            value={form.declared ? form.api : form.explicitApi}
            allowClear={!form.declared}
            clearLabel="默认（自动识别）"
            disabled={form.blocked}
            options={form.protocols.map(value => ({
              value,
              label: formatApiProtocol(value),
            }))}
            onChange={value => {
              form.setField('api', value === '' ? undefined : value)
            }}
          />
        </div>
      )}

      <ProviderApiKeyField
        form={form}
        readOnly={readOnly}
        displayTitle={displayTitle}
        resolvedKeyHref={resolvedKeyHref}
        onOpenRemoveKey={onOpenRemoveKey}
      />

      <div className="models-field">
        <label className="models-field__label" htmlFor="provider-field-base-url">
          <span>Base URL {form.custom && <i className="models-required-star">*</i>}</span>
          {!form.declared && <span className="models-field__optional">留空使用官方默认地址</span>}
        </label>
        <SettingsInput
          id="provider-field-base-url"
          clearable={!form.custom}
          aria-label="API 地址"
          value={asString(form.draft.baseURL)}
          disabled={form.blocked}
          placeholder={asString(form.effective.baseURL) || 'https://api.example.com/v1'}
          onValueChange={next => {
            form.setField('baseURL', next)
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

      <ProviderAdvancedConfigSection form={form} />
    </div>
  )
}
