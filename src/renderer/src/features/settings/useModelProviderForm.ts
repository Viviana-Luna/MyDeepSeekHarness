/**
 * 模型提供商表单状态 Hook：在 renderer 统一管理内置与自定义提供商的草稿编辑、校验、
 * 远程模型发现、设置差分写入与凭据失败重试。
 * 仅经工作台 Store 发起受控 Host 调用，不在日志或草稿对象中持久化明文密钥，无长期外部资源。
 */
import { useCallback, useRef, useState } from 'react'
import { isRecord } from '../../../../shared/validation.ts'
import { useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { modelDraftError, modelDrafts, type ModelDraft } from './ModelCatalogEditor.tsx'
import { asRecordObject, asString } from './model-provider-meta.ts'
import { sanitizeDraftHeaders, validateHeadersMap } from './provider-advanced-config.ts'
import {
  enumStringsAtField,
  parseHostSettingsNamespace,
  providerKeyRef,
  valueAtPath,
  type CredentialState,
  type HostModelProvider,
  type HostSettingsNamespace,
  type HostSettingsPathOperation,
} from './settings-model.ts'

/** 初始化提供商表单 Hook 所需的上下文数据与持久化回调。 */
export interface UseModelProviderFormOptions {
  readonly provider: HostModelProvider | null
  readonly namespace: HostSettingsNamespace
  readonly taken: readonly string[]
  readonly credentials: Readonly<Record<string, CredentialState>>
  readonly readOnly: boolean
  readonly inheritedModels: readonly ModelDraft[]
  readonly initialRoute?: string | undefined
  readonly initialDraft?: Readonly<Record<string, unknown>> | undefined
  reload(): Promise<void>
  setCredential(reference: string, secret: string): Promise<boolean>
  onSaved(): void
}

/** 高级配置面板向表单上报局部校验错误的分区标识。 */
export type ProviderAdvancedErrorSection = 'headers' | 'extraOptions' | 'json'

/** 提供商新增页与详情编辑页共用的派生状态与操作句柄。 */
export interface ModelProviderFormState {
  readonly custom: boolean
  readonly declared: boolean
  readonly isDeepSeek: boolean
  readonly inputField: 'input' | 'inputModalities'
  readonly protocols: readonly string[]
  readonly route: string
  readonly draft: Record<string, unknown>
  readonly effective: Record<string, unknown>
  readonly explicitApi: string
  readonly api: string
  readonly baseURL: string
  readonly key: string
  readonly keyRef: string
  readonly credential: CredentialState | undefined
  readonly ownsModels: boolean
  readonly models: readonly ModelDraft[]
  readonly busy: boolean
  readonly committed: boolean
  readonly blocked: boolean
  readonly isDirty: boolean
  readonly error: string | null
  setRoute(value: string): void
  setKey(value: string): void
  setField(field: string, value: unknown): void
  replaceDraft(nextDraft: Record<string, unknown>): void
  setAdvancedError(section: ProviderAdvancedErrorSection, error: string | null): void
  clearError(): void
  discover(): Promise<ModelDraft[]>
  submit(): Promise<boolean>
}

interface ProviderProjection {
  readonly custom: boolean
  readonly path: readonly string[]
  readonly effective: Record<string, unknown>
  readonly isDeepSeek: boolean
  readonly declared: boolean
  readonly inputField: 'input' | 'inputModalities'
  readonly protocols: readonly string[]
  readonly keyRef: string
  readonly credential: CredentialState | undefined
  readonly ownsModels: boolean
  readonly models: readonly ModelDraft[]
  readonly explicitApi: string
  readonly api: string
  readonly baseURL: string
}

interface ProviderValidationInput {
  readonly custom: boolean
  readonly committed: boolean
  readonly route: string
  readonly taken: readonly string[]
  readonly baseURL: string
  readonly api: string
  readonly secret: string
  readonly ownsModels: boolean
  readonly models: readonly ModelDraft[]
  readonly headers: unknown
  readonly advancedError: string | null
}

type WorkspaceStore = ReturnType<typeof useWorkspaceStore>

const PROVIDER_ROUTE_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u
const NON_PRINTABLE_ASCII_PATTERN = /[^\x21-\x7e]/u
const CONFLICT_PATTERN = /conflict|冲突/iu

function pickActiveModels(options: {
  readonly ownsModels: boolean
  readonly draftModels: unknown
  readonly baseModels: unknown
  readonly inheritedModels: readonly ModelDraft[]
}): ModelDraft[] {
  if (options.ownsModels) return modelDrafts(options.draftModels)
  const fromBase = modelDrafts(options.baseModels)
  return fromBase.length > 0 ? fromBase : [...options.inheritedModels]
}

function projectProviderState(
  formOptions: UseModelProviderFormOptions,
  draft: Record<string, unknown>,
  route: string,
): ProviderProjection {
  const { provider, namespace, credentials, inheritedModels } = formOptions
  const custom = provider === null
  const path = provider?.settingsPath ?? []
  const effective = custom ? {} : asRecordObject(valueAtPath(namespace.value, path))
  const base = custom ? {} : asRecordObject(valueAtPath(namespace.base, path))
  const isDeepSeek = namespace.ns === 'llm-deepseek'
  const declared = custom || provider?.declared === true
  const inputField: 'input' | 'inputModalities' = isDeepSeek ? 'inputModalities' : 'input'
  const protocols = enumStringsAtField(namespace.schema, 'api')
  const keyRefSource = Object.hasOwn(draft, 'apiKeyEnv') ? draft : effective
  const keyRef = providerKeyRef(route, keyRefSource)
  const ownsModels = Object.hasOwn(draft, 'models')
  const models = pickActiveModels({
    ownsModels,
    draftModels: draft.models,
    baseModels: base.models,
    inheritedModels,
  })
  const explicitApi = asString(draft.api ?? base.api)

  return {
    custom,
    path,
    effective,
    isDeepSeek,
    declared,
    inputField,
    protocols,
    keyRef,
    credential: credentials[keyRef],
    ownsModels,
    models,
    explicitApi,
    api: explicitApi || protocols[0] || '',
    baseURL: asString(draft.baseURL ?? base.baseURL),
  }
}

function validateHttpBaseUrl(rawUrl: string): string | null {
  if (!rawUrl) return null
  try {
    const parsed = new URL(rawUrl.trim())
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return null
  } catch {
    // 交由统一提示返回
  }
  return '请填写有效的 HTTP 或 HTTPS API 地址。'
}

function validateProviderSubmission(input: ProviderValidationInput): string | null {
  if (input.custom && !input.committed) {
    if (!PROVIDER_ROUTE_PATTERN.test(input.route) || input.taken.includes(input.route)) {
      return '提供商 ID 必须以小写字母开头，只能包含小写字母、数字和连字符，且不能与现有提供商重复。'
    }
  }
  const urlError = validateHttpBaseUrl(input.baseURL)
  if (urlError !== null) return urlError
  if (input.custom && (!input.baseURL.trim() || !input.api || input.models.length === 0)) {
    return '请填写 API 地址、选择协议，并至少添加一个模型。'
  }
  if (NON_PRINTABLE_ASCII_PATTERN.test(input.secret)) {
    return 'API 密钥不能包含空格、换行或非 ASCII 字符。'
  }
  if (input.advancedError !== null) return input.advancedError
  const headersError = validateHeadersMap(input.headers)
  if (headersError !== null) return headersError
  if (input.ownsModels || input.custom) return modelDraftError(input.models)
  return null
}

function normalizeModelsForCommit(models: readonly ModelDraft[]): ModelDraft[] {
  return models.map(model => {
    const cloned = structuredClone(model)
    cloned.id = cloned.id.trim()
    if (typeof cloned.name === 'string') {
      const trimmedName = cloned.name.trim()
      if (trimmedName) cloned.name = trimmedName
      else delete cloned.name
    }
    return cloned
  })
}

function buildNormalizedProfile(options: {
  readonly draft: Record<string, unknown>
  readonly projection: ProviderProjection
  readonly secret: string
}): Record<string, unknown> {
  const { draft, projection, secret } = options
  const next: Record<string, unknown> = { ...draft }
  const shouldPinKeyEnv =
    !Object.hasOwn(draft, 'apiKeyEnv') &&
    (secret.length > 0 || (!projection.isDeepSeek && projection.credential?.configured === true))
  if (shouldPinKeyEnv) {
    next.apiKeyEnv = projection.keyRef
  }
  if (projection.custom) {
    next.api = projection.api
    next.baseURL = projection.baseURL.trim()
  } else if (typeof next.baseURL === 'string') {
    next.baseURL = next.baseURL.trim()
  }
  if (projection.ownsModels || projection.custom) {
    next.models = normalizeModelsForCommit(projection.models)
  }
  if (projection.ownsModels && !projection.isDeepSeek) {
    delete next.modelOverrides
  }
  return next
}

function computePatchOperations(options: {
  readonly custom: boolean
  readonly route: string
  readonly path: readonly string[]
  readonly namespaceValue: Record<string, unknown>
  readonly initial: Record<string, unknown>
  readonly next: Record<string, unknown>
}): HostSettingsPathOperation[] {
  if (options.custom) {
    return [{ op: 'set', path: ['providers', options.route], value: options.next }]
  }
  const allKeys = new Set([...Object.keys(options.initial), ...Object.keys(options.next)])
  const operations: HostSettingsPathOperation[] = []
  for (const field of allKeys) {
    if (JSON.stringify(options.initial[field]) === JSON.stringify(options.next[field])) continue
    if (Object.hasOwn(options.next, field)) {
      operations.push({ op: 'set', path: [...options.path, field], value: options.next[field] })
    } else {
      operations.push({ op: 'unset', path: [...options.path, field] })
    }
  }
  // 内置提供商未修改任何覆盖项时，也需写入空对象条目以在配置中激活它。
  if (
    options.path.length > 0 &&
    valueAtPath(options.namespaceValue, options.path) === undefined &&
    operations.length === 0
  ) {
    operations.push({ op: 'set', path: options.path, value: {} })
  }
  return operations
}

async function runModelDiscovery(
  store: WorkspaceStore,
  options: {
    readonly namespace: HostSettingsNamespace
    readonly projection: ProviderProjection
    readonly draft: Record<string, unknown>
    readonly headersError: string | null
    readonly route: string
    readonly key: string
  },
): Promise<ModelDraft[]> {
  const { namespace, projection, draft, headersError, route, key } = options
  if (projection.custom && !projection.baseURL.trim()) {
    throw new Error('请先填写 API 地址。')
  }
  if (NON_PRINTABLE_ASCII_PATTERN.test(key.trim())) {
    throw new Error('API 密钥不能包含空格、换行或非 ASCII 字符。')
  }
  if (headersError !== null) throw new Error(headersError)

  const sanitizedHeaders = sanitizeDraftHeaders(draft.headers)
  const shouldIncludeApi =
    !projection.isDeepSeek &&
    (projection.custom || projection.declared || Boolean(projection.explicitApi)) &&
    Boolean(projection.api)

  const response = await store.callHost('discoverProviderModels', {
    settingsNs: namespace.ns,
    ...(projection.custom ? {} : { provider: route }),
    ...(projection.baseURL.trim() ? { baseURL: projection.baseURL.trim() } : {}),
    // 非 declared 内置提供商若未显式覆写协议，不得附带推断协议，交由后端按原生目录探测。
    ...(shouldIncludeApi ? { api: projection.api } : {}),
    ...(key.trim() ? { apiKey: key.trim() } : {}),
    ...(Object.keys(sanitizedHeaders).length > 0 ? { headers: sanitizedHeaders } : {}),
  })
  if (!isRecord(response) || !Array.isArray(response.models)) {
    throw new Error('提供商没有返回有效模型列表。')
  }

  const discovered = modelDrafts(response.models)
  for (const model of discovered) {
    const modalities = model.inputModalities
    delete model.inputModalities
    if (Array.isArray(modalities)) {
      model[projection.inputField] = modalities
    }
  }
  return discovered
}

async function commitProfileToHost(
  store: WorkspaceStore,
  options: {
    readonly namespace: HostSettingsNamespace
    readonly revision: number
    readonly initial: Record<string, unknown>
    readonly draft: Record<string, unknown>
    readonly projection: ProviderProjection
    readonly route: string
    readonly secret: string
  },
): Promise<void> {
  const { namespace, revision, initial, draft, projection, route, secret } = options
  const nextProfile = buildNormalizedProfile({ draft, projection, secret })
  const ops = computePatchOperations({
    custom: projection.custom,
    route,
    path: projection.path,
    namespaceValue: namespace.value,
    initial,
    next: nextProfile,
  })
  if (ops.length === 0) return

  const raw = await store.callHost('mutateSettings', {
    ns: namespace.ns,
    ops,
    expectedRevision: revision,
  })
  if (!parseHostSettingsNamespace(raw)) {
    throw new Error('提供商设置未能保存，请重试。')
  }
}

function formatProviderSaveError(cause: unknown): string {
  if (!(cause instanceof Error)) return '保存失败，请重试。'
  if (CONFLICT_PATTERN.test(cause.message)) {
    return '配置已在其他地方更新。请取消后重新打开编辑，避免覆盖新设置。'
  }
  return cause.message
}

function useProviderDraftStore(options: UseModelProviderFormOptions) {
  const { provider, namespace, initialDraft } = options
  const [initial] = useState<Record<string, unknown>>(() =>
    provider === null
      ? {}
      : structuredClone(asRecordObject(valueAtPath(namespace.user, provider.settingsPath))),
  )
  const [draft, setDraft] = useState<Record<string, unknown>>(() =>
    provider === null && initialDraft !== undefined
      ? structuredClone({ ...initialDraft })
      : structuredClone(initial),
  )
  const advancedErrorsRef = useRef<Partial<Record<ProviderAdvancedErrorSection, string>>>({})

  const setField = useCallback((field: string, value: unknown) => {
    setDraft(current => {
      const next = { ...current }
      if (value === undefined || value === '') delete next[field]
      else next[field] = value
      return next
    })
  }, [])

  const replaceDraft = useCallback((nextDraft: Record<string, unknown>) => {
    setDraft(structuredClone(nextDraft))
  }, [])

  const setAdvancedError = useCallback(
    (section: ProviderAdvancedErrorSection, nextError: string | null) => {
      if (nextError === null) delete advancedErrorsRef.current[section]
      else advancedErrorsRef.current[section] = nextError
    },
    [],
  )

  return { initial, draft, advancedErrorsRef, setField, replaceDraft, setAdvancedError }
}

async function executeProviderSubmit(options: {
  readonly store: WorkspaceStore
  readonly formOptions: UseModelProviderFormOptions
  readonly projection: ProviderProjection
  readonly initial: Record<string, unknown>
  readonly draft: Record<string, unknown>
  readonly revision: number
  readonly route: string
  readonly key: string
  readonly committed: boolean
  readonly advancedError: string | null
  readonly handlers: {
    setBusy(busy: boolean): void
    setCommitted(committed: boolean): void
    setKey(value: string): void
    setError(error: string | null): void
  }
}): Promise<boolean> {
  const { store, formOptions, projection, initial, draft, revision, route, key, committed } =
    options
  const { handlers } = options
  handlers.setError(null)
  const secret = key.trim()
  const validationError = validateProviderSubmission({
    custom: projection.custom,
    committed,
    route,
    taken: formOptions.taken,
    baseURL: projection.baseURL,
    api: projection.api,
    secret,
    ownsModels: projection.ownsModels,
    models: projection.models,
    headers: draft.headers,
    advancedError: options.advancedError,
  })
  if (validationError !== null) {
    handlers.setError(validationError)
    return false
  }

  handlers.setBusy(true)
  try {
    if (!committed) {
      await commitProfileToHost(store, {
        namespace: formOptions.namespace,
        revision,
        initial,
        draft,
        projection,
        route,
        secret,
      })
      handlers.setCommitted(true)
    }
    if (secret && !(await formOptions.setCredential(projection.keyRef, secret))) {
      handlers.setError('提供商设置已保存，API 密钥保存失败。请重试保存密钥。')
      return false
    }
    handlers.setKey('')
    await formOptions.reload()
    formOptions.onSaved()
    return true
  } catch (cause) {
    handlers.setError(formatProviderSaveError(cause))
    return false
  } finally {
    handlers.setBusy(false)
  }
}

/**
 * 管理单个模型提供商的草稿、远程模型拉取、设置差分提交与凭据失败重试。
 * 切换目标提供商时应配合 React `key` 重建实例，以确保乐观锁修订号与初始快照同步。
 */
export function useModelProviderForm(options: UseModelProviderFormOptions): ModelProviderFormState {
  const { provider, namespace, readOnly, initialRoute } = options
  const store = useWorkspaceStore()
  const { initial, draft, advancedErrorsRef, setField, replaceDraft, setAdvancedError } =
    useProviderDraftStore(options)

  const [revision] = useState(namespace.revision)
  const [route, setRoute] = useState(provider?.provider ?? initialRoute ?? '')
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [committed, setCommitted] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const projection = projectProviderState(options, draft, route)
  const blocked = readOnly || busy || committed
  const isDirty = key.trim().length > 0 || JSON.stringify(initial) !== JSON.stringify(draft)
  const pickAdvancedError = (): string | null =>
    advancedErrorsRef.current.json ??
    advancedErrorsRef.current.headers ??
    advancedErrorsRef.current.extraOptions ??
    null

  return {
    ...projection,
    route,
    draft,
    key,
    busy,
    committed,
    blocked,
    isDirty,
    error,
    setRoute,
    setKey,
    setField,
    replaceDraft,
    setAdvancedError,
    clearError: () => {
      setError(null)
    },
    discover: () =>
      runModelDiscovery(store, {
        namespace,
        projection,
        draft,
        headersError: advancedErrorsRef.current.headers ?? null,
        route,
        key,
      }),
    submit: () =>
      executeProviderSubmit({
        store,
        formOptions: options,
        projection,
        initial,
        draft,
        revision,
        route,
        key,
        committed,
        advancedError: pickAdvancedError(),
        handlers: { setBusy, setCommitted, setKey, setError },
      }),
  }
}
