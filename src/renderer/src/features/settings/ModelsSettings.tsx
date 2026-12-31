/**
 * 模型设置主页面：运行在 renderer，按「总览 → 添加提供商 / 提供商详情」两级结构组织默认模型、
 * 多模态辅助路由、提供商卡片列表与安全移除流程。不直接访问凭据文件，所有变更经 Host 契约完成。
 */
import { Plus, Server } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { ModelProviderAddView } from './ModelAddModal.tsx'
import { ModelProviderEditor } from './ModelProviderEditor.tsx'
import { writeProviderLocalMeta } from './model-vendor-presets.ts'
import {
  ProviderOverviewCard,
  RemoveProviderModal,
  SessionDefaultsSection,
  previewModelsFor,
} from './ModelProviderOverview.tsx'
import { MultimodalHelperSection } from './MultimodalHelperSection.tsx'
import {
  asRecordObject,
  asString,
  formatEndpointHost,
  isProviderRemovable,
} from './model-provider-meta.ts'
import { CapabilityNotice, SettingsButton, SettingsPanel } from './SettingsPrimitives.tsx'
import {
  namespaceOf,
  providerKeyRef,
  valueAtPath,
  type CredentialState,
  type HostModelCatalog,
  type HostModelProvider,
  type HostSettingsDocument,
  type HostSettingsPathOperation,
} from './settings-model.ts'
import './models-settings.css'

/** 模型设置页组件属性。 */
export interface ModelsSettingsProps {
  readonly document: HostSettingsDocument | null
  readonly modelCatalog: HostModelCatalog | null
  readonly providers: readonly HostModelProvider[]
  readonly credentials: Readonly<Record<string, CredentialState>>
  readonly saving: string | null
  mutate(
    namespace: string,
    operations: readonly HostSettingsPathOperation[],
    label?: string,
  ): Promise<boolean>
  setCredential(reference: string, secret: string): Promise<boolean>
  unsetCredential(reference: string): Promise<boolean>
  reload(): Promise<void>
}

type ProviderModelsMap = ReadonlyMap<
  string,
  NonNullable<HostModelCatalog>['groups'][number]['models']
>

function filterConfiguredProviders(
  providers: readonly HostModelProvider[],
  document: HostSettingsDocument | null,
): HostModelProvider[] {
  return providers.filter(provider => {
    const ns = namespaceOf(document, provider.settingsNs)
    if (ns === undefined) return provider.active
    return (
      provider.settingsPath.length === 0 ||
      valueAtPath(ns.value, provider.settingsPath) !== undefined
    )
  })
}

async function executeProviderRemoval(options: {
  readonly store: ReturnType<typeof useWorkspaceStore>
  readonly target: HostModelProvider
  readonly document: HostSettingsDocument | null
  readonly configured: readonly HostModelProvider[]
  readonly credentials: Readonly<Record<string, CredentialState>>
}): Promise<void> {
  const { store, target, document, configured, credentials } = options
  const namespace = namespaceOf(document, target.settingsNs)
  if (namespace === undefined) return

  const keyRef = providerKeyRef(target.provider, valueAtPath(namespace.value, target.settingsPath))
  const hasOtherConsumer = configured.some(item => {
    if (item.provider === target.provider) return false
    const otherProfile = valueAtPath(
      namespaceOf(document, item.settingsNs)?.value,
      item.settingsPath,
    )
    return providerKeyRef(item.provider, otherProfile) === keyRef
  })

  // 多个提供商共用同一凭据引用时保留密钥；独占密钥先删除，失败时保留配置条目以便用户重试。
  if (!hasOtherConsumer && credentials[keyRef]?.configured && credentials[keyRef]?.writable) {
    await store.callHost('unsetCredential', { ref: keyRef })
  }

  await store.callHost('mutateSettings', {
    ns: namespace.ns,
    expectedRevision: namespace.revision,
    ops: [{ op: 'unset', path: target.settingsPath }],
  })
}

function useDrilldownFocusRestore(
  containerRef: RefObject<HTMLDivElement | null>,
  subviewKey: string | null,
) {
  const lastSubviewRef = useRef<string | null>(null)

  useEffect(() => {
    if (subviewKey !== null) {
      containerRef.current?.closest('.settings-content')?.scrollTo?.(0, 0)
      containerRef.current?.querySelector<HTMLElement>('.models-back-button')?.focus()
    } else if (lastSubviewRef.current !== null) {
      const previousId = lastSubviewRef.current
      const cards = Array.from(
        containerRef.current?.querySelectorAll<HTMLElement>('[data-provider-id]') ?? [],
      )
      cards.find(node => node.dataset.providerId === previousId)?.focus()
    }
    lastSubviewRef.current = subviewKey
  }, [containerRef, subviewKey])
}

function useProviderRemovalState(options: {
  readonly store: ReturnType<typeof useWorkspaceStore>
  readonly document: HostSettingsDocument | null
  readonly configured: readonly HostModelProvider[]
  readonly credentials: Readonly<Record<string, CredentialState>>
  readonly onRemoved: (providerId: string) => void
  reload(): Promise<void>
}) {
  const { store, document, configured, credentials, onRemoved, reload } = options
  const [target, setTarget] = useState<HostModelProvider | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const confirm = async () => {
    if (target === null) return
    setBusy(true)
    setError(null)
    try {
      await executeProviderRemoval({ store, target, document, configured, credentials })
      const removedId = target.provider
      writeProviderLocalMeta(removedId, {})
      setTarget(null)
      onRemoved(removedId)
      await reload()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '移除提供商失败，请重试。')
    } finally {
      setBusy(false)
    }
  }

  return {
    busy,
    requestRemove: (provider: HostModelProvider) => {
      setError(null)
      setTarget(provider)
    },
    modal: (
      <RemoveProviderModal
        provider={target}
        busy={busy}
        error={error}
        onCancel={() => {
          if (!busy) setTarget(null)
        }}
        onConfirm={() => {
          void confirm()
        }}
      />
    ),
  }
}

function ProviderCatalogListSection({
  document,
  configured,
  modelsByProvider,
  credentials,
  removeBusy,
  blocked,
  canAddAny,
  onAdd,
  onOpen,
  onRemove,
}: {
  readonly document: HostSettingsDocument | null
  readonly configured: readonly HostModelProvider[]
  readonly modelsByProvider: ProviderModelsMap
  readonly credentials: Readonly<Record<string, CredentialState>>
  readonly removeBusy: boolean
  readonly blocked: boolean
  readonly canAddAny: boolean
  onAdd(): void
  onOpen(providerId: string): void
  onRemove(provider: HostModelProvider): void
}) {
  return (
    <section className="settings-section">
      <header className="settings-section__header-row">
        <div className="settings-section__header">
          <div className="models-section-title-row">
            <h3>提供商</h3>
            {configured.length > 0 && (
              <span className="settings-count-pill">共 {configured.length} 个</span>
            )}
          </div>
          <p>点击提供商配置 API 密钥、端点与模型。</p>
        </div>
        <SettingsButton
          variant="primary"
          icon={<Plus size={14} aria-hidden="true" />}
          disabled={blocked || !canAddAny}
          onClick={onAdd}
        >
          添加提供商
        </SettingsButton>
      </header>

      <div className="models-provider-list">
        {configured.map(provider => {
          const ns = namespaceOf(document, provider.settingsNs)
          const profileValue = valueAtPath(ns?.value, provider.settingsPath)
          const userProfile = asRecordObject(valueAtPath(ns?.user, provider.settingsPath))
          const effectiveProfile = asRecordObject(profileValue)
          const ref = providerKeyRef(provider.provider, profileValue)
          const endpointHost = formatEndpointHost(
            provider.declared ? asString(effectiveProfile.baseURL) : asString(userProfile.baseURL),
          )
          const previewModels = previewModelsFor(
            modelsByProvider.get(provider.provider),
            profileValue,
          )
          return (
            <ProviderOverviewCard
              key={provider.provider}
              provider={provider}
              credential={credentials[ref]}
              endpointHost={endpointHost}
              models={previewModels}
              removable={isProviderRemovable(provider, ns)}
              busy={removeBusy}
              blocked={blocked}
              onOpen={() => {
                onOpen(provider.provider)
              }}
              onRemove={() => {
                onRemove(provider)
              }}
            />
          )
        })}

        {configured.length === 0 && (
          <SettingsPanel className="models-empty-card" role="status">
            <span className="models-empty-card__badge" aria-hidden="true">
              <Server size={20} />
            </span>
            <strong>尚未配置提供商</strong>
            <small>点击右上角“添加提供商”添加内置提供商或自定义提供商。</small>
          </SettingsPanel>
        )}
      </div>
    </section>
  )
}

function ModelsOverviewScreen({
  pageRef,
  document,
  modelCatalog,
  groups,
  providers,
  configured,
  modelsByProvider,
  credentials,
  saving,
  blocked,
  canAddAny,
  removeBusy,
  mutate,
  onOpenAdd,
  onOpenProvider,
  onRemoveProvider,
  removeModal,
}: {
  readonly pageRef: RefObject<HTMLDivElement | null>
  readonly document: HostSettingsDocument | null
  readonly modelCatalog: HostModelCatalog | null
  readonly groups: NonNullable<HostModelCatalog>['groups']
  readonly providers: readonly HostModelProvider[]
  readonly configured: readonly HostModelProvider[]
  readonly modelsByProvider: ProviderModelsMap
  readonly credentials: Readonly<Record<string, CredentialState>>
  readonly saving: string | null
  readonly blocked: boolean
  readonly canAddAny: boolean
  readonly removeBusy: boolean
  mutate: ModelsSettingsProps['mutate']
  onOpenAdd(): void
  onOpenProvider(providerId: string): void
  onRemoveProvider(provider: HostModelProvider): void
  readonly removeModal: ReactNode
}) {
  return (
    <div
      ref={pageRef}
      className="settings-page models-page"
      aria-labelledby="settings-models-title"
    >
      <header className="settings-page__heading">
        <h2 id="settings-models-title">模型</h2>
        <p>管理默认模型、提供商与 API 密钥。</p>
      </header>

      {document === null && (
        <CapabilityNotice title="模型设置暂不可用" tone="warning">
          运行核心就绪后即可读取提供商与模型。
        </CapabilityNotice>
      )}

      <SessionDefaultsSection
        document={document}
        groups={groups}
        providers={providers}
        saving={saving}
        mutate={mutate}
      />

      <MultimodalHelperSection
        document={document}
        groups={groups}
        configuredProviders={configured}
        saving={saving}
        mutate={mutate}
      />

      {modelCatalog !== null && modelCatalog.failures.length > 0 && (
        <CapabilityNotice title="部分提供商模型加载失败" tone="warning">
          {modelCatalog.failures.map(failure => `${failure.name}：${failure.message}`).join('；')}
        </CapabilityNotice>
      )}

      <ProviderCatalogListSection
        document={document}
        configured={configured}
        modelsByProvider={modelsByProvider}
        credentials={credentials}
        removeBusy={removeBusy}
        blocked={blocked}
        canAddAny={canAddAny}
        onAdd={onOpenAdd}
        onOpen={onOpenProvider}
        onRemove={onRemoveProvider}
      />

      {removeModal}
    </div>
  )
}

/** 渲染「模型」设置页，协调默认模型、多模态辅助与提供商的增删改下钻流程。 */
export function ModelsSettings({
  document,
  modelCatalog,
  providers,
  credentials,
  saving,
  mutate,
  setCredential,
  unsetCredential,
  reload,
}: ModelsSettingsProps) {
  const store = useWorkspaceStore()
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(null)
  const [addingProvider, setAddingProvider] = useState(false)
  const pageRef = useRef<HTMLDivElement>(null)

  const groups = modelCatalog?.groups ?? []
  const modelsByProvider = useMemo(
    () => new Map(groups.map(group => [group.id, group.models] as const)),
    [groups],
  )
  const configured = filterConfiguredProviders(providers, document)
  const available = providers.filter(
    item => !configured.includes(item) && namespaceOf(document, item.settingsNs) !== undefined,
  )
  const customNamespace = namespaceOf(document, 'llm-pi-ai')
  const readOnly = document?.writable !== true
  const takenIds = providers.map(item => item.provider)

  const removal = useProviderRemovalState({
    store,
    document,
    configured,
    credentials,
    onRemoved: removedId => {
      if (selectedProviderId === removedId) setSelectedProviderId(null)
    },
    reload,
  })

  const activeProvider =
    selectedProviderId === null
      ? null
      : (configured.find(item => item.provider === selectedProviderId) ?? null)
  const activeNamespace =
    activeProvider === null ? undefined : namespaceOf(document, activeProvider.settingsNs)

  useDrilldownFocusRestore(pageRef, addingProvider ? '__add__' : (activeProvider?.provider ?? null))

  if (addingProvider) {
    return (
      <div
        ref={pageRef}
        className="settings-page models-page models-page--detail"
        aria-labelledby="settings-model-add-title"
      >
        <ModelProviderAddView
          available={available}
          customNamespace={customNamespace}
          document={document}
          taken={takenIds}
          credentials={credentials}
          groups={groups}
          readOnly={readOnly}
          reload={reload}
          setCredential={setCredential}
          onCancel={() => {
            setAddingProvider(false)
          }}
          onAdded={() => {
            setAddingProvider(false)
          }}
        />
      </div>
    )
  }

  if (activeProvider !== null && activeNamespace !== undefined) {
    const inheritedModels = (modelsByProvider.get(activeProvider.provider) ?? []).map(model => ({
      id: model.id,
      name: model.name,
    }))
    return (
      <div
        ref={pageRef}
        className="settings-page models-page models-page--detail"
        aria-labelledby="settings-model-detail-title"
      >
        <ModelProviderEditor
          key={activeProvider.provider}
          provider={activeProvider}
          namespace={activeNamespace}
          taken={takenIds}
          credentials={credentials}
          readOnly={readOnly}
          removable={isProviderRemovable(activeProvider, activeNamespace)}
          inheritedModels={inheritedModels}
          onClose={() => {
            setSelectedProviderId(null)
          }}
          onRequestRemove={() => {
            removal.requestRemove(activeProvider)
          }}
          reload={reload}
          setCredential={setCredential}
          unsetCredential={unsetCredential}
        />
        {removal.modal}
      </div>
    )
  }

  return (
    <ModelsOverviewScreen
      pageRef={pageRef}
      document={document}
      modelCatalog={modelCatalog}
      groups={groups}
      providers={providers}
      configured={configured}
      modelsByProvider={modelsByProvider}
      credentials={credentials}
      saving={saving}
      blocked={readOnly || saving !== null || removal.busy}
      canAddAny={available.length > 0 || customNamespace !== undefined}
      removeBusy={removal.busy}
      mutate={mutate}
      onOpenAdd={() => {
        setAddingProvider(true)
      }}
      onOpenProvider={setSelectedProviderId}
      onRemoveProvider={removal.requestRemove}
      removeModal={removal.modal}
    />
  )
}
