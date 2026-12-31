/**
 * 设置中心状态编排 Hook：运行在 renderer，负责向后台运行时拉取设置文档、模型目录、提供商、
 * Agent 预设与脱敏凭据状态，并协调乐观锁修订写入、冲突重载与凭据变更。
 * 通过请求代次计数器在卸载或新写入开始时丢弃过期响应，不持有外部长连接。
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react'

import { useWorkspaceSnapshot, useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import {
  namespaceOf,
  parseAgentPresetRoster,
  parseCredentialStates,
  parseHostModelCatalog,
  parseHostModelProviders,
  parseHostSettingsDocument,
  parseHostSettingsNamespace,
  providerKeyRef,
  valueAtPath,
  type AgentPresetRoster,
  type CredentialState,
  type HostModelCatalog,
  type HostModelProvider,
  type HostSettingsDocument,
  type HostSettingsPathOperation,
} from './settings-model.ts'

/** 设置中心聚合状态快照，供设置对话框各分页与内置插件配置页共享。 */
export interface SettingsCenterState {
  readonly loading: boolean
  readonly saving: string | null
  readonly document: HostSettingsDocument | null
  readonly modelCatalog: HostModelCatalog | null
  readonly modelProviders: readonly HostModelProvider[]
  readonly credentials: Readonly<Record<string, CredentialState>>
  readonly presetRoster: AgentPresetRoster | null
  readonly error: string | null
}

type WorkspaceHostStore = ReturnType<typeof useWorkspaceStore>
type StateSetter = Dispatch<SetStateAction<SettingsCenterState>>

const CREDENTIAL_REF_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/u
const CONFLICT_ERROR_PATTERN = /settings-conflict|冲突/iu

const INITIAL_SETTINGS_STATE: SettingsCenterState = {
  loading: false,
  saving: null,
  document: null,
  modelCatalog: null,
  modelProviders: [],
  credentials: {},
  presetRoster: null,
  error: null,
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'MyDSH 设置操作失败'
}

function collectReferencedCredentials(
  document: HostSettingsDocument | null,
  providers: readonly HostModelProvider[],
): string[] {
  const references = new Set<string>()
  for (const provider of providers) {
    const namespace = namespaceOf(document, provider.settingsNs)
    const profile = valueAtPath(namespace?.value, provider.settingsPath)
    if (typeof profile !== 'object' || profile === null || Array.isArray(profile)) continue
    const ref = providerKeyRef(provider.provider, profile)
    if (CREDENTIAL_REF_REGEX.test(ref)) references.add(ref)
  }
  const searchNamespace = namespaceOf(document, 'web-search-deepseek')
  if (searchNamespace !== undefined) {
    const searchRef =
      typeof searchNamespace.value.apiKeyEnv === 'string'
        ? searchNamespace.value.apiKeyEnv
        : 'DEEPSEEK_API_KEY'
    references.add(searchRef)
  }
  return [...references]
}

function resolveDocumentError(
  document: HostSettingsDocument | null,
  settingsOutcome: PromiseSettledResult<unknown>,
): string | null {
  if (document !== null) return null
  if (settingsOutcome.status === 'rejected') {
    return formatErrorMessage(settingsOutcome.reason)
  }
  return 'MyDSH 运行时返回了无法识别的设置文档'
}

async function readCredentialsQuietly(
  store: WorkspaceHostStore,
  refs: readonly string[],
): Promise<Record<string, CredentialState>> {
  if (refs.length === 0) return {}
  try {
    return parseCredentialStates(await store.callHost('describeCredentials', { refs })) ?? {}
  } catch {
    // 凭据读取失败仅降级密钥状态展示，不阻断设置文档与模型目录加载。
    return {}
  }
}

async function fetchCenterSnapshot(store: WorkspaceHostStore): Promise<{
  readonly document: HostSettingsDocument | null
  readonly modelCatalog: HostModelCatalog | null
  readonly modelProviders: readonly HostModelProvider[]
  readonly credentials: Record<string, CredentialState>
  readonly presetRoster: AgentPresetRoster | null
  readonly error: string | null
}> {
  const [settingsOutcome, catalogOutcome, providersOutcome, presetsOutcome] =
    await Promise.allSettled([
      store.callHost('describeSettings'),
      store.callHost('listHostModels'),
      store.callHost('listModelProviders'),
      store.callHost('listAgentPresets'),
    ])

  const document =
    settingsOutcome.status === 'fulfilled' ? parseHostSettingsDocument(settingsOutcome.value) : null
  const modelCatalog =
    catalogOutcome.status === 'fulfilled' ? parseHostModelCatalog(catalogOutcome.value) : null
  const modelProviders =
    providersOutcome.status === 'fulfilled'
      ? (parseHostModelProviders(providersOutcome.value) ?? [])
      : []
  const presetRoster =
    presetsOutcome.status === 'fulfilled' ? parseAgentPresetRoster(presetsOutcome.value) : null

  const refs = collectReferencedCredentials(document, modelProviders)
  const credentials = await readCredentialsQuietly(store, refs)

  return {
    document,
    modelCatalog,
    modelProviders,
    credentials,
    presetRoster,
    error: resolveDocumentError(document, settingsOutcome),
  }
}

function syncBusyEnterPreference(store: WorkspaceHostStore, busyEnter: unknown): void {
  if (busyEnter === 'queue' || busyEnter === 'steer') {
    store.setBusyEnter(busyEnter)
  }
}

async function executeCenterLoad(options: {
  readonly store: WorkspaceHostStore
  readonly hostReady: boolean
  readonly generationRef: MutableRefObject<number>
  readonly setState: StateSetter
}): Promise<void> {
  const { store, hostReady, generationRef, setState } = options
  const token = ++generationRef.current
  if (!hostReady) {
    setState({
      ...INITIAL_SETTINGS_STATE,
      error: 'MyDSH 运行时尚未就绪；桌面外观仍可正常设置。',
    })
    return
  }
  setState(previous => ({ ...previous, loading: true, error: null }))
  const loaded = await fetchCenterSnapshot(store)
  if (token !== generationRef.current) return

  syncBusyEnterPreference(store, namespaceOf(loaded.document, 'ui-conversation')?.value.busyEnter)
  setState({
    loading: false,
    saving: null,
    document: loaded.document,
    modelCatalog: loaded.modelCatalog,
    modelProviders: loaded.modelProviders,
    credentials: loaded.credentials,
    presetRoster: loaded.presetRoster,
    error: loaded.error,
  })
}

async function executeNamespaceMutation(options: {
  readonly store: WorkspaceHostStore
  readonly document: HostSettingsDocument | null
  readonly generationRef: MutableRefObject<number>
  readonly setState: StateSetter
  readonly reload: () => Promise<void>
  readonly namespace: string
  readonly ops: readonly HostSettingsPathOperation[]
  readonly label: string
}): Promise<boolean> {
  const { store, document, generationRef, setState, reload, namespace, ops, label } = options
  const target = namespaceOf(document, namespace)
  if (target === undefined || document?.writable !== true) return false
  // 写入期间递增代次，防止先前在途的刷新结果回写覆盖最新变更。
  generationRef.current += 1
  setState(previous => ({ ...previous, saving: label, error: null }))
  try {
    const raw = await store.callHost('mutateSettings', {
      ns: namespace,
      ops,
      expectedRevision: target.revision,
    })
    const accepted = parseHostSettingsNamespace(raw)
    if (accepted === null || accepted.ns !== namespace) {
      throw new Error('MyDSH 运行时返回了无效的设置更新结果')
    }
    const nextDocument: HostSettingsDocument = {
      ...document,
      namespaces: document.namespaces.map(item => (item.ns === namespace ? accepted : item)),
    }
    setState(previous => ({ ...previous, document: nextDocument, saving: null }))
    if (accepted.ns === 'ui-conversation') {
      syncBusyEnterPreference(store, accepted.value.busyEnter)
    }
    return true
  } catch (error) {
    const message = formatErrorMessage(error)
    if (CONFLICT_ERROR_PATTERN.test(message)) {
      await reload()
      setState(previous => ({
        ...previous,
        saving: null,
        error: '设置已在其他窗口中改变，已重新载入最新值；请再次确认后保存。',
      }))
    } else {
      setState(previous => ({ ...previous, saving: null, error: message }))
    }
    return false
  }
}

async function executeCredentialChange(options: {
  readonly store: WorkspaceHostStore
  readonly setState: StateSetter
  readonly reference: string
  readonly action: 'setCredential' | 'unsetCredential'
  readonly secret?: string
}): Promise<boolean> {
  const { store, setState, reference, action, secret } = options
  setState(previous => ({ ...previous, saving: `credential:${reference}`, error: null }))
  try {
    const payload =
      action === 'setCredential' ? { ref: reference, value: secret ?? '' } : { ref: reference }
    await store.callHost(action, payload)
    const rawStates = await store.callHost('describeCredentials', { refs: [reference] })
    const accepted = parseCredentialStates(rawStates)
    if (accepted === null) throw new Error('MyDSH 运行时返回了无效的凭据状态')
    setState(previous => ({
      ...previous,
      saving: null,
      credentials: { ...previous.credentials, ...accepted },
    }))
    return true
  } catch (error) {
    setState(previous => ({ ...previous, saving: null, error: formatErrorMessage(error) }))
    return false
  }
}

async function executeOpenSettingsDocument(
  store: WorkspaceHostStore,
  setState: StateSetter,
): Promise<void> {
  setState(previous => ({ ...previous, saving: 'open-document', error: null }))
  try {
    await store.callHost('openSettingsDocument')
    setState(previous => ({ ...previous, saving: null }))
  } catch (error) {
    setState(previous => ({ ...previous, saving: null, error: formatErrorMessage(error) }))
  }
}

/**
 * 订阅并操作运行时设置中心状态。
 * 传入 `active = true` 时（如独立插件管理页）立即加载，无需等待设置对话框打开。
 */
export function useSettingsCenter(active = false) {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const [state, setState] = useState<SettingsCenterState>(INITIAL_SETTINGS_STATE)
  const generationRef = useRef(0)
  const hostReady = snapshot.hostStatus?.kind === 'ready'

  const load = useCallback(
    () => executeCenterLoad({ store, hostReady, generationRef, setState }),
    [hostReady, store],
  )

  useEffect(() => {
    if ((active || snapshot.settingsOpen) && state.saving === null) {
      void load()
    }
    return () => {
      generationRef.current += 1
    }
  }, [
    load,
    active,
    snapshot.settingsOpen,
    state.saving,
    snapshot.hostSettingsRevision,
    snapshot.hostModelsRevision,
    snapshot.hostCredentialsRevision,
  ])

  const mutate = useCallback(
    (namespace: string, ops: readonly HostSettingsPathOperation[], label = namespace) =>
      executeNamespaceMutation({
        store,
        document: state.document,
        generationRef,
        setState,
        reload: load,
        namespace,
        ops,
        label,
      }),
    [load, state.document, store],
  )

  const setCredential = useCallback(
    (reference: string, secret: string) =>
      executeCredentialChange({ store, setState, reference, action: 'setCredential', secret }),
    [store],
  )

  const unsetCredential = useCallback(
    (reference: string) =>
      executeCredentialChange({ store, setState, reference, action: 'unsetCredential' }),
    [store],
  )

  const openDocument = useCallback(() => executeOpenSettingsDocument(store, setState), [store])

  return {
    state,
    load,
    mutate,
    setCredential,
    unsetCredential,
    openDocument,
    setState,
  }
}
