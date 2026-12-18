/**
 * 模型设置页：按「提供商 → 模型」两级结构管理默认模型、提供商配置与凭据。
 * 运行在 renderer；通过工作台 Store 与设置中心回调完成配置读写，不直接操作本地凭据文件。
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

async function removeProviderWithCredentials(options: {
  readonly store: ReturnType<typeof useWorkspaceStore>
  readonly removing: HostModelProvider
  readonly document: HostSettingsDocument | null
  readonly configured: readonly HostModelProvider[]
  readonly credentials: Readonly<Record<string, CredentialState>>
}): Promise<void> {
  const { store, removing, document, configured, credentials } = options
  const namespace = namespaceOf(document, removing.settingsNs)
  if (namespace === undefined) return
  const ref = providerKeyRef(removing.provider, valueAtPath(namespace.value, removing.settingsPath))
  const shared = configured.some(
    provider =>
      provider.provider !== removing.provider &&
      providerKeyRef(
        provider.provider,
        valueAtPath(namespaceOf(document, provider.settingsNs)?.value, provider.settingsPath),
      ) === ref,
  )
  // 共用密钥仍有消费者时保留；独占密钥先删除，失败时保留提供商以便重试。
  if (!shared && credentials[ref]?.configured && credentials[ref]?.writable) {
    await store.callHost('unsetCredential', { ref })
  }
  await store.callHost('mutateSettings', {
    ns: namespace.ns,
    expectedRevision: namespace.revision,
    ops: [{ op: 'unset', path: removing.settingsPath }],
  })
}

function ConfiguredProvidersSection({
  document,
  configured,
  groupModelsByProvider,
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
  readonly groupModelsByProvider: ReadonlyMap<
    string,
    NonNullable<HostModelCatalog>['groups'][number]['models']
  >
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
          const namespace = namespaceOf(document, provider.settingsNs)
          const profileValue = valueAtPath(namespace?.value, provider.settingsPath)
          const userProfile = asRecordObject(valueAtPath(namespace?.user, provider.settingsPath))
          const effectiveProfile = asRecordObject(profileValue)
          const ref = providerKeyRef(provider.provider, profileValue)
          const endpointHost = formatEndpointHost(
            provider.declared ? asString(effectiveProfile.baseURL) : asString(userProfile.baseURL),
          )
          const models = previewModelsFor(
            groupModelsByProvider.get(provider.provider),
            profileValue,
          )
          return (
            <ProviderOverviewCard
              key={provider.provider}
              provider={provider}
              credential={credentials[ref]}
              endpointHost={endpointHost}
              models={models}
              removable={isProviderRemovable(provider, namespace)}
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

function useProviderDrilldownFocus(
  pageRef: RefObject<HTMLDivElement | null>,
  activeProviderId: string | null,
) {
  const previousActiveRef = useRef<string | null>(null)
  useEffect(() => {
    if (activeProviderId !== null) {
      pageRef.current?.closest('.settings-content')?.scrollTo?.(0, 0)
      pageRef.current?.querySelector<HTMLElement>('.models-back-button')?.focus()
    } else if (previousActiveRef.current !== null) {
      const targetId = previousActiveRef.current
      const trigger = Array.from(
        pageRef.current?.querySelectorAll<HTMLElement>('[data-provider-id]') ?? [],
      ).find(node => node.dataset.providerId === targetId)
      trigger?.focus()
    }
    previousActiveRef.current = activeProviderId
  }, [activeProviderId, pageRef])
}

function resolveConfiguredProviders(
  providers: readonly HostModelProvider[],
  document: HostSettingsDocument | null,
): HostModelProvider[] {
  return providers.filter(provider => {
    const namespace = namespaceOf(document, provider.settingsNs)
    if (!namespace) return provider.active
    return (
      provider.settingsPath.length === 0 ||
      valueAtPath(namespace.value, provider.settingsPath) !== undefined
    )
  })
}

function ModelsOverviewContent({
  pageRef,
  document,
  modelCatalog,
  groups,
  providers,
  configured,
  groupModelsByProvider,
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
  readonly groupModelsByProvider: ReadonlyMap<
    string,
    NonNullable<HostModelCatalog>['groups'][number]['models']
  >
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
      {modelCatalog !== null && modelCatalog.failures.length > 0 && (
        <CapabilityNotice title="部分提供商模型加载失败" tone="warning">
          {modelCatalog.failures.map(failure => `${failure.name}：${failure.message}`).join('；')}
        </CapabilityNotice>
      )}
      <ConfiguredProvidersSection
        document={document}
        configured={configured}
        groupModelsByProvider={groupModelsByProvider}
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

function useRemoveProviderController(options: {
  readonly store: ReturnType<typeof useWorkspaceStore>
  readonly document: HostSettingsDocument | null
  readonly configured: readonly HostModelProvider[]
  readonly credentials: Readonly<Record<string, CredentialState>>
  readonly onRemoved: (removedId: string) => void
  reload(): Promise<void>
}) {
  const { store, document, configured, credentials, onRemoved, reload } = options
  const [removing, setRemoving] = useState<HostModelProvider | null>(null)
  const [removeBusy, setRemoveBusy] = useState(false)
  const [removeError, setRemoveError] = useState<string | null>(null)

  const confirm = async () => {
    if (removing === null) return
    setRemoveBusy(true)
    setRemoveError(null)
    try {
      await removeProviderWithCredentials({ store, removing, document, configured, credentials })
      const removedId = removing.provider
      writeProviderLocalMeta(removedId, {})
      setRemoving(null)
      onRemoved(removedId)
      await reload()
    } catch (cause) {
      setRemoveError(cause instanceof Error ? cause.message : '移除提供商失败，请重试。')
    } finally {
      setRemoveBusy(false)
    }
  }

  return {
    removing,
    busy: removeBusy,
    requestRemove: (provider: HostModelProvider) => {
      setRemoveError(null)
      setRemoving(provider)
    },
    modal: (
      <RemoveProviderModal
        provider={removing}
        busy={removeBusy}
        error={removeError}
        onCancel={() => {
          if (!removeBusy) setRemoving(null)
        }}
        onConfirm={() => {
          void confirm()
        }}
      />
    ),
  }
}

/** 渲染「模型」设置页，按「提供商 → 模型」两级管理提供商卡片、新增弹窗与下属模型。 */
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
  const [activeProviderId, setActiveProviderId] = useState<string | null>(null)
  const [addOpen, setAddOpen] = useState(false)
  const pageRef = useRef<HTMLDivElement>(null)

  const groups = modelCatalog?.groups ?? []
  const groupModelsByProvider = useMemo(
    () => new Map(groups.map(group => [group.id, group.models] as const)),
    [groups],
  )
  const configured = resolveConfiguredProviders(providers, document)
  const available = providers.filter(
    provider =>
      !configured.includes(provider) && namespaceOf(document, provider.settingsNs) !== undefined,
  )
  const customNamespace = namespaceOf(document, 'llm-pi-ai')
  const readOnly = document?.writable !== true
  const removal = useRemoveProviderController({
    store,
    document,
    configured,
    credentials,
    onRemoved: removedId => {
      if (activeProviderId === removedId) setActiveProviderId(null)
    },
    reload,
  })
  const blocked = readOnly || saving !== null || removal.busy
  const canAddAny = available.length > 0 || customNamespace !== undefined
  const activeProvider =
    activeProviderId === null
      ? null
      : (configured.find(item => item.provider === activeProviderId) ?? null)
  const activeNamespace =
    activeProvider === null ? undefined : namespaceOf(document, activeProvider.settingsNs)

  useProviderDrilldownFocus(pageRef, addOpen ? '__add__' : (activeProvider?.provider ?? null))

  if (addOpen) {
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
          taken={providers.map(item => item.provider)}
          credentials={credentials}
          groups={groups}
          readOnly={readOnly}
          reload={reload}
          setCredential={setCredential}
          onCancel={() => {
            setAddOpen(false)
          }}
          onAdded={() => {
            setAddOpen(false)
          }}
        />
      </div>
    )
  }

  if (activeProvider !== null && activeNamespace !== undefined) {
    const inheritedModels = (groupModelsByProvider.get(activeProvider.provider) ?? []).map(
      model => ({ id: model.id, name: model.name }),
    )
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
          taken={providers.map(item => item.provider)}
          credentials={credentials}
          readOnly={readOnly}
          removable={isProviderRemovable(activeProvider, activeNamespace)}
          inheritedModels={inheritedModels}
          onClose={() => {
            setActiveProviderId(null)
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
    <ModelsOverviewContent
      pageRef={pageRef}
      document={document}
      modelCatalog={modelCatalog}
      groups={groups}
      providers={providers}
      configured={configured}
      groupModelsByProvider={groupModelsByProvider}
      credentials={credentials}
      saving={saving}
      blocked={blocked}
      canAddAny={canAddAny}
      removeBusy={removal.busy}
      mutate={mutate}
      onOpenAdd={() => {
        setAddOpen(true)
      }}
      onOpenProvider={setActiveProviderId}
      onRemoveProvider={removal.requestRemove}
      removeModal={removal.modal}
    />
  )
}
