/**
 * 添加提供商页内流程：
 * 第一步顶部提供关键词检索与独立的「添加自定义提供商」按钮，下方展示双列「模型厂商」预设卡片库；
 * 第二步展示统一的「添加提供商」配置表单，顶部保留已选厂商卡片与「更换」入口。
 * 运行在 renderer；复用 useModelProviderForm 与 ModelProviderFormFields 保持前后端契约一致。
 */
import { ArrowLeft, Plus, Search } from 'lucide-react'
import { useMemo, useState, type FormEvent } from 'react'
import type { ModelProviderGroup } from '../../domain/session-controls.ts'
import type { ModelDraft } from './ModelCatalogEditor.tsx'
import { ModelProviderFormFields } from './ModelProviderFormFields.tsx'
import {
  MODEL_VENDOR_PRESETS,
  suggestUniqueProviderRoute,
  writeProviderLocalMeta,
  type ModelVendorPreset,
} from './model-vendor-presets.ts'
import { ProviderBrandIcon } from './ProviderBrandIcon.tsx'
import { SettingsButton, SettingsInput, SettingsSelect } from './SettingsPrimitives.tsx'
import {
  namespaceOf,
  type CredentialState,
  type HostModelProvider,
  type HostSettingsDocument,
  type HostSettingsNamespace,
} from './settings-model.ts'
import { useModelProviderForm } from './useModelProviderForm.ts'

/** 页内添加提供商流程组件属性。 */
export interface ModelProviderAddViewProps {
  readonly available: readonly HostModelProvider[]
  readonly customNamespace: HostSettingsNamespace | undefined
  readonly document: HostSettingsDocument | null
  readonly taken: readonly string[]
  readonly credentials: Readonly<Record<string, CredentialState>>
  readonly groups: readonly ModelProviderGroup[]
  readonly readOnly: boolean
  reload(): Promise<void>
  setCredential(reference: string, secret: string): Promise<boolean>
  onCancel(): void
  onAdded(providerId: string): void
}

interface GalleryEntry {
  readonly key: string
  readonly preset: ModelVendorPreset
  readonly builtin: HostModelProvider | null
  readonly subtitle: string
  readonly badge?: string | undefined
  readonly searchText: string
}

interface AddProviderCatalog {
  readonly vendorEntries: readonly GalleryEntry[]
  readonly customEntry: GalleryEntry | null
}

function buildAddProviderCatalog(
  available: readonly HostModelProvider[],
  customNamespace: HostSettingsNamespace | undefined,
  taken: readonly string[],
): AddProviderCatalog {
  const availableMap = new Map(available.map(item => [item.provider.toLowerCase(), item] as const))
  const coveredBuiltins = new Set<string>()
  const vendorEntries: GalleryEntry[] = []
  let customEntry: GalleryEntry | null = null

  for (const preset of MODEL_VENDOR_PRESETS) {
    const matchedBuiltin =
      preset.builtinProviderId === undefined
        ? null
        : (availableMap.get(preset.builtinProviderId.toLowerCase()) ?? null)
    if (preset.builtinProviderId !== undefined) {
      coveredBuiltins.add(preset.builtinProviderId.toLowerCase())
    }
    if (matchedBuiltin === null && customNamespace === undefined) continue
    const versionSuffix =
      preset.variants.length > 1 ? ` · ${String(preset.variants.length)} 个版本` : ''
    const alreadyConfigured =
      preset.builtinProviderId !== undefined &&
      matchedBuiltin === null &&
      taken.some(id => id.toLowerCase() === preset.builtinProviderId?.toLowerCase())
    const entry: GalleryEntry = {
      key: preset.key,
      preset,
      builtin: matchedBuiltin,
      subtitle: `${preset.domain}${versionSuffix}`,
      badge: alreadyConfigured ? '可添新配置' : undefined,
      searchText:
        `${preset.name} ${preset.key} ${preset.domain} ${preset.defaultRoute}`.toLowerCase(),
    }
    // 自定义提供商拆分为顶部独立入口，不再混排在几十个模型厂商卡片中间。
    if (preset.custom === true) {
      customEntry = entry
    } else {
      vendorEntries.push(entry)
    }
  }

  for (const provider of available) {
    const idLower = provider.provider.toLowerCase()
    if (coveredBuiltins.has(idLower)) continue
    const fallbackPreset: ModelVendorPreset = {
      key: `builtin:${provider.provider}`,
      name: provider.displayName,
      defaultRoute: provider.provider,
      domain: provider.provider,
      websiteUrl: '',
      apiKeyUrl: '',
      builtinProviderId: provider.provider,
      variants: [
        {
          id: 'builtin',
          label: '内置默认端点',
          baseURL: '',
          api: '',
          builtin: true,
          defaultModels: [],
        },
      ],
    }
    vendorEntries.push({
      key: fallbackPreset.key,
      preset: fallbackPreset,
      builtin: provider,
      subtitle: `内置提供商 · ${provider.provider}`,
      searchText: `${provider.displayName} ${provider.provider}`.toLowerCase(),
    })
  }

  return { vendorEntries, customEntry }
}

function findSelectedEntry(
  selectedKey: string | null,
  vendorEntries: readonly GalleryEntry[],
  customEntry: GalleryEntry | null,
): GalleryEntry | null {
  if (selectedKey === null) return null
  if (customEntry?.key === selectedKey) return customEntry
  return vendorEntries.find(item => item.key === selectedKey) ?? null
}

function resolveInitialRoute(
  entry: GalleryEntry,
  useBuiltinProvider: boolean,
  taken: readonly string[],
): string {
  if (useBuiltinProvider && entry.builtin !== null) return entry.builtin.provider
  if (entry.preset.custom) return ''
  return suggestUniqueProviderRoute(entry.preset.defaultRoute, taken)
}

function resolveInitialDraft(
  entry: GalleryEntry,
  variant: ModelVendorPreset['variants'][number],
  useBuiltinProvider: boolean,
): Record<string, unknown> | undefined {
  if (useBuiltinProvider || entry.preset.custom) return undefined
  return {
    displayName: entry.preset.name,
    ...(variant.baseURL ? { baseURL: variant.baseURL } : {}),
    ...(variant.api ? { api: variant.api } : {}),
    ...(variant.defaultModels.length > 0
      ? { models: variant.defaultModels.map(item => structuredClone(item)) }
      : {}),
  }
}

function resolveVisibleVariants(
  entry: GalleryEntry,
  customNamespace: HostSettingsNamespace | undefined,
): readonly ModelVendorPreset['variants'][number][] {
  if (customNamespace !== undefined) return entry.preset.variants
  const builtinOnly = entry.preset.variants.filter(
    item => item.builtin === true && entry.builtin !== null,
  )
  return builtinOnly.length > 0 ? builtinOnly : entry.preset.variants.slice(0, 1)
}

function resolveSubmitButtonText(committed: boolean, useBuiltinProvider: boolean): string {
  if (committed) return '重试保存密钥'
  return useBuiltinProvider ? '添加提供商' : '创建提供商'
}

function VendorAddForm({
  entry,
  variants,
  variantIndex,
  namespace,
  taken,
  credentials,
  inheritedModels,
  readOnly,
  reload,
  setCredential,
  onChangeVendor,
  onSelectVariant,
  onCancel,
  onAdded,
}: {
  readonly entry: GalleryEntry
  readonly variants: readonly ModelVendorPreset['variants'][number][]
  readonly variantIndex: number
  readonly namespace: HostSettingsNamespace
  readonly taken: readonly string[]
  readonly credentials: Readonly<Record<string, CredentialState>>
  readonly inheritedModels: readonly ModelDraft[]
  readonly readOnly: boolean
  reload(): Promise<void>
  setCredential(reference: string, secret: string): Promise<boolean>
  onChangeVendor(): void
  onSelectVariant(index: number): void
  onCancel(): void
  onAdded(providerId: string): void
}) {
  const variant = variants[variantIndex] ?? variants[0]!
  const useBuiltinProvider = entry.builtin !== null && variant.builtin === true
  const initialRoute = resolveInitialRoute(entry, useBuiltinProvider, taken)
  const initialDraft = resolveInitialDraft(entry, variant, useBuiltinProvider)

  const [note, setNote] = useState('')
  const [websiteUrl, setWebsiteUrl] = useState(variant.websiteUrl ?? entry.preset.websiteUrl)
  const apiKeyUrl = variant.apiKeyUrl ?? entry.preset.apiKeyUrl

  const form = useModelProviderForm({
    provider: useBuiltinProvider ? entry.builtin : null,
    namespace,
    taken,
    credentials,
    readOnly,
    inheritedModels: useBuiltinProvider ? inheritedModels : [],
    initialRoute,
    initialDraft,
    reload,
    setCredential,
    onSaved: () => {
      const targetId = useBuiltinProvider ? entry.builtin!.provider : form.route.trim()
      if (targetId) writeProviderLocalMeta(targetId, { note, websiteUrl })
      onAdded(targetId)
    },
  })

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault()
    void form.submit()
  }

  const submitText = resolveSubmitButtonText(form.committed, useBuiltinProvider)

  return (
    <form
      className="models-detail-form"
      aria-label={`添加 ${entry.preset.name}`}
      onSubmit={handleSubmit}
    >
      <div className="models-vendor-banner">
        <ProviderBrandIcon
          providerId={useBuiltinProvider ? entry.builtin!.provider : entry.preset.key}
          displayName={entry.preset.name}
          baseURL={form.baseURL || entry.preset.websiteUrl}
          size="lg"
        />
        <div className="models-vendor-banner__copy">
          <strong>{entry.preset.name}</strong>
          <small>{entry.preset.domain}</small>
        </div>
        <div className="models-vendor-banner__actions">
          {variants.length > 1 && (
            <SettingsSelect
              label="接入版本"
              className="models-variant-select"
              value={String(variantIndex)}
              disabled={form.blocked}
              options={variants.map((item, idx) => ({
                value: String(idx),
                label: item.label,
              }))}
              onChange={next => {
                onSelectVariant(Number(next))
              }}
            />
          )}
          <SettingsButton
            variant="ghost"
            disabled={form.busy || form.committed}
            onClick={onChangeVendor}
          >
            更换
          </SettingsButton>
        </div>
      </div>

      <ModelProviderFormFields
        form={form}
        readOnly={readOnly}
        displayTitle={entry.preset.name}
        note={note}
        websiteUrl={websiteUrl}
        apiKeyUrl={apiKeyUrl}
        onChangeNote={setNote}
        onChangeWebsiteUrl={setWebsiteUrl}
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
            : 'API Key 会安全保存在本机私有凭据文件中。'}
        </small>
        <div className="models-detail-footer__actions">
          <SettingsButton
            variant="subtle"
            disabled={form.busy}
            onClick={() => {
              if (form.committed) void reload()
              onCancel()
            }}
          >
            取消
          </SettingsButton>
          <SettingsButton variant="primary" type="submit" loading={form.busy} disabled={readOnly}>
            {submitText}
          </SettingsButton>
        </div>
      </div>
    </form>
  )
}

function VendorGallerySection({
  entries,
  onSelect,
}: {
  readonly entries: readonly GalleryEntry[]
  onSelect(key: string): void
}) {
  return (
    <section className="models-vendor-gallery" aria-label="模型厂商">
      <div className="models-vendor-gallery__label">
        <span>模型厂商</span>
        <small>{entries.length} 个可选</small>
      </div>
      <div className="models-vendor-grid">
        {entries.map(entry => (
          <button
            key={entry.key}
            type="button"
            className="models-vendor-card"
            data-vendor-key={entry.key}
            onClick={() => {
              onSelect(entry.key)
            }}
          >
            <ProviderBrandIcon
              providerId={entry.builtin?.provider ?? entry.preset.key}
              displayName={entry.preset.name}
              baseURL={entry.preset.websiteUrl}
              size="lg"
            />
            <span className="models-vendor-card__copy">
              <span className="models-vendor-card__title">
                <strong>{entry.preset.name}</strong>
                {entry.badge !== undefined && (
                  <span className="models-vendor-card__badge">{entry.badge}</span>
                )}
              </span>
              <small>{entry.subtitle}</small>
            </span>
          </button>
        ))}
      </div>
      {entries.length === 0 && (
        <div className="models-empty-card" role="status">
          <strong>未找到匹配的模型厂商</strong>
          <small>可清空搜索词，或点击上方“添加自定义提供商”手动填写兼容接口地址。</small>
        </div>
      )}
    </section>
  )
}

/** 渲染页内「添加提供商」全宽视图：双列模型厂商卡片库 + 统一配置表单。 */
export function ModelProviderAddView({
  available,
  customNamespace,
  document,
  taken,
  credentials,
  groups,
  readOnly,
  reload,
  setCredential,
  onCancel,
  onAdded,
}: ModelProviderAddViewProps) {
  const [query, setQuery] = useState('')
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [variantIndex, setVariantIndex] = useState(0)

  const { vendorEntries, customEntry } = useMemo(
    () => buildAddProviderCatalog(available, customNamespace, taken),
    [available, customNamespace, taken],
  )
  const filteredEntries = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (!needle) return vendorEntries
    return vendorEntries.filter(entry => entry.searchText.includes(needle))
  }, [vendorEntries, query])

  const selectedEntry = findSelectedEntry(selectedKey, vendorEntries, customEntry)
  const visibleVariants =
    selectedEntry === null ? [] : resolveVisibleVariants(selectedEntry, customNamespace)
  const safeVariantIndex =
    visibleVariants.length === 0 ? 0 : Math.min(variantIndex, visibleVariants.length - 1)
  const selectedVariant = visibleVariants[safeVariantIndex]
  const useBuiltin =
    selectedEntry !== null && selectedEntry.builtin !== null && selectedVariant?.builtin === true
  let targetNamespace: HostSettingsNamespace | undefined
  if (selectedEntry !== null) {
    targetNamespace = useBuiltin
      ? namespaceOf(document, selectedEntry.builtin!.settingsNs)
      : customNamespace
  }
  const inheritedModels: ModelDraft[] =
    useBuiltin && selectedEntry?.builtin !== null
      ? (groups.find(group => group.id === selectedEntry.builtin!.provider)?.models ?? []).map(
          model => ({ id: model.id, name: model.name }),
        )
      : []

  return (
    <div className="models-detail-view models-add-view">
      <header className="models-add-header">
        <button
          type="button"
          className="models-back-button"
          onClick={() => {
            if (selectedEntry !== null) {
              setSelectedKey(null)
              setVariantIndex(0)
            } else {
              onCancel()
            }
          }}
        >
          <ArrowLeft size={15} aria-hidden="true" />
          <span>{selectedEntry === null ? '返回提供商' : '返回厂商列表'}</span>
        </button>

        <div className="models-add-header__bar">
          <div>
            <h2 id="settings-model-add-title">添加提供商</h2>
            <p>
              {selectedEntry === null
                ? '从常用模型厂商快速接入，或添加自定义提供商填写兼容网关。'
                : `配置 ${selectedEntry.preset.name} 的连接参数、API Key 与可用模型。`}
            </p>
          </div>
          {selectedEntry === null && (
            <div className="models-add-toolbar">
              <SettingsInput
                clearable
                className="models-vendor-search"
                aria-label="搜索模型厂商"
                start={<Search size={14} aria-hidden="true" />}
                placeholder="搜索厂商名称或域名…"
                value={query}
                onValueChange={setQuery}
              />
              {customEntry !== null && (
                <SettingsButton
                  variant="primary"
                  className="models-add-custom-button"
                  data-vendor-key={customEntry.key}
                  icon={<Plus size={14} aria-hidden="true" />}
                  onClick={() => {
                    setSelectedKey(customEntry.key)
                    setVariantIndex(0)
                  }}
                >
                  添加自定义提供商
                </SettingsButton>
              )}
            </div>
          )}
        </div>
      </header>

      {selectedEntry === null ? (
        <VendorGallerySection
          entries={filteredEntries}
          onSelect={key => {
            setSelectedKey(key)
            setVariantIndex(0)
          }}
        />
      ) : (
        targetNamespace !== undefined && (
          <VendorAddForm
            key={`${selectedEntry.key}:${String(safeVariantIndex)}`}
            entry={selectedEntry}
            variants={visibleVariants}
            variantIndex={safeVariantIndex}
            namespace={targetNamespace}
            taken={taken}
            credentials={credentials}
            inheritedModels={inheritedModels}
            readOnly={readOnly}
            reload={reload}
            setCredential={setCredential}
            onChangeVendor={() => {
              setSelectedKey(null)
              setVariantIndex(0)
            }}
            onSelectVariant={nextIndex => {
              setVariantIndex(nextIndex)
            }}
            onCancel={onCancel}
            onAdded={onAdded}
          />
        )
      )}
    </div>
  )
}
