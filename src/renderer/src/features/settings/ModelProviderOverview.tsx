/**
 * 模型设置总览展示组件：在 renderer 提供新会话默认模型与推理强度卡片、提供商概览卡片，
 * 以及移除提供商时的危险确认弹窗。不包含直接持久化副作用，统一经父组件回调触发变更。
 */
import { Modal, Tooltip } from 'antd'
import { ChevronRight, Trash2 } from 'lucide-react'
import { Fragment } from 'react'
import type {
  ModelCatalogModel,
  ModelProviderGroup,
  ModelSelection,
} from '../../domain/session-controls.ts'
import { modelDrafts } from './ModelCatalogEditor.tsx'
import {
  asRecordObject,
  decodeModelKey,
  describeCredentialBadge,
  encodeModelKey,
  resolveProviderBrand,
} from './model-provider-meta.ts'
import { readProviderLocalMeta } from './model-vendor-presets.ts'
import { ProviderBrandIcon } from './ProviderBrandIcon.tsx'
import {
  SettingRow,
  SettingsButton,
  SettingsSection,
  SettingsSelect,
  StatusDot,
  type SettingsSelectOption,
} from './SettingsPrimitives.tsx'
import {
  namespaceOf,
  parseModelSelection,
  type CredentialState,
  type HostModelProvider,
  type HostSettingsDocument,
  type HostSettingsPathOperation,
} from './settings-model.ts'

/** 提供商概览卡片上的模型摘要条目。 */
export interface PreviewModelItem {
  readonly id: string
  readonly name: string
}

interface OverviewMetaPart {
  readonly key: string
  readonly text: string
  readonly mono?: boolean
}

/** 根据运行时目录或本地用户配置提取提供商模型列表，用于总览卡片计数。 */
export function previewModelsFor(
  catalogModels: readonly ModelCatalogModel[] | undefined,
  profileValue: unknown,
): PreviewModelItem[] {
  if (catalogModels !== undefined && catalogModels.length > 0) {
    return catalogModels.map(model => ({ id: model.id, name: model.name || model.id }))
  }
  return modelDrafts(asRecordObject(profileValue).models).map(model => {
    const customName = typeof model.name === 'string' ? model.name.trim() : ''
    return { id: model.id, name: customName || model.id }
  })
}

function resolveDefaultProviderName(
  current: ModelSelection | null,
  currentGroup: ModelProviderGroup | undefined,
  providers: readonly HostModelProvider[],
): string | null {
  if (current === null) return null
  if (currentGroup !== undefined) return currentGroup.name
  const matched = providers.find(item => item.provider === current.provider)
  return matched?.displayName ?? current.provider
}

function buildDefaultModelSelectOptions(options: {
  readonly current: ModelSelection | null
  readonly selectedKey: string
  readonly missingFromCatalog: boolean
  readonly providerName: string | null
  readonly groups: readonly ModelProviderGroup[]
}): SettingsSelectOption[] {
  const { current, selectedKey, missingFromCatalog, providerName, groups } = options
  const items: SettingsSelectOption[] = []
  if (current !== null && missingFromCatalog) {
    items.push({
      value: selectedKey,
      label: `${providerName ?? current.provider} / ${current.model}（未在列表）`,
    })
  }
  for (const group of groups) {
    for (const model of group.models) {
      items.push({
        value: encodeModelKey({ provider: group.id, model: model.id }),
        label: model.name,
        group: group.name,
      })
    }
  }
  return items
}

function buildReasoningEffortOptions(
  reasoning: NonNullable<ModelCatalogModel['reasoning']>,
): SettingsSelectOption[] {
  const defaultLabel =
    reasoning.defaultEffort === undefined ? '模型默认' : `模型默认（${reasoning.defaultEffort}）`
  return [
    { value: '', label: defaultLabel },
    ...reasoning.efforts.map(effort => ({ value: effort.id, label: effort.name })),
  ]
}

/** 渲染「会话默认值」设置卡片，控制新会话默认模型及按模型能力展示的默认推理强度。 */
export function SessionDefaultsSection({
  document,
  groups,
  providers,
  saving,
  mutate,
}: {
  readonly document: HostSettingsDocument | null
  readonly groups: readonly ModelProviderGroup[]
  readonly providers: readonly HostModelProvider[]
  readonly saving: string | null
  mutate(
    namespace: string,
    operations: readonly HostSettingsPathOperation[],
    label?: string,
  ): Promise<boolean>
}) {
  const defaultNs = namespaceOf(document, 'agent-default-model')
  const current = parseModelSelection(defaultNs?.value)
  const selectedKey = current === null ? '' : encodeModelKey(current)
  const currentGroup =
    current === null ? undefined : groups.find(group => group.id === current.provider)
  const selectedModel = currentGroup?.models.find(model => model.id === current?.model)
  const providerName = resolveDefaultProviderName(current, currentGroup, providers)

  const modelOptions = buildDefaultModelSelectOptions({
    current,
    selectedKey,
    missingFromCatalog: current !== null && selectedModel === undefined,
    providerName,
    groups,
  })

  const cannotEdit = defaultNs === undefined || document?.writable !== true || saving !== null
  const modelDescription =
    current === null ? (
      '尚未设置默认模型。'
    ) : (
      <span className="models-default-meta">
        <span>{providerName}</span>
        <span className="models-default-meta__sep" aria-hidden="true">
          ·
        </span>
        <code className="models-code-pill">{current.model}</code>
      </span>
    )

  return (
    <SettingsSection title="会话默认值" description="仅影响随后新建的会话。">
      <SettingRow title="默认模型" description={modelDescription}>
        <SettingsSelect
          label="新会话默认模型"
          value={selectedKey}
          disabled={cannotEdit || groups.length === 0}
          placeholder="选择默认模型"
          options={modelOptions}
          onChange={value => {
            const next = decodeModelKey(value)
            if (next === null || defaultNs === undefined) return
            void mutate(
              defaultNs.ns,
              [
                { op: 'set', path: ['provider'], value: next.provider },
                { op: 'set', path: ['model'], value: next.model },
                { op: 'unset', path: ['reasoningEffort'] },
              ],
              'default-model',
            )
          }}
        />
      </SettingRow>

      {current !== null && selectedModel?.reasoning !== undefined && (
        <SettingRow
          title="默认推理强度"
          description="仅适用于当前默认模型；留空时使用提供商默认值。"
        >
          <SettingsSelect
            label="新会话默认推理强度"
            value={current.reasoningEffort ?? ''}
            disabled={cannotEdit}
            options={buildReasoningEffortOptions(selectedModel.reasoning)}
            onChange={value => {
              if (defaultNs === undefined) return
              const ops: HostSettingsPathOperation[] =
                value === ''
                  ? [{ op: 'unset', path: ['reasoningEffort'] }]
                  : [{ op: 'set', path: ['reasoningEffort'], value }]
              void mutate(defaultNs.ns, ops, 'default-reasoning')
            }}
          />
        </SettingRow>
      )}
    </SettingsSection>
  )
}

function buildProviderMetaParts(options: {
  readonly providerId: string
  readonly modelCount: number
  readonly endpointHost: string | null
  readonly note: string | undefined
}): OverviewMetaPart[] {
  const parts: OverviewMetaPart[] = [
    { key: 'id', text: options.providerId, mono: true },
    { key: 'count', text: `${String(options.modelCount)} 个模型` },
  ]
  if (options.endpointHost !== null) {
    parts.push({ key: 'host', text: options.endpointHost })
  }
  if (options.note) {
    parts.push({ key: 'note', text: options.note })
  }
  return parts
}

/** 渲染单个已配置提供商概览卡片，展示官方标志、凭据徽章、摘要元信息与删除按钮。 */
export function ProviderOverviewCard({
  provider,
  credential,
  endpointHost,
  models,
  removable,
  busy,
  blocked,
  onOpen,
  onRemove,
}: {
  readonly provider: HostModelProvider
  readonly credential: CredentialState | undefined
  readonly endpointHost: string | null
  readonly models: readonly PreviewModelItem[]
  readonly removable: boolean
  readonly busy: boolean
  readonly blocked: boolean
  onOpen(): void
  onRemove(): void
}) {
  const brand = resolveProviderBrand(provider.provider, provider.displayName, endpointHost)
  const badge = describeCredentialBadge(credential)
  const localMeta = readProviderLocalMeta(provider.provider)
  const metaParts = buildProviderMetaParts({
    providerId: provider.provider,
    modelCount: models.length,
    endpointHost,
    note: localMeta.note,
  })
  const fullMetaTitle = metaParts.map(item => item.text).join(' · ')

  return (
    <article className="models-provider-card" data-tone={brand.key}>
      <button
        type="button"
        className="models-provider-card__main settings-provider-summary"
        data-provider-id={provider.provider}
        aria-label={`编辑 ${provider.displayName}`}
        aria-expanded={false}
        disabled={busy}
        onClick={onOpen}
      >
        <ProviderBrandIcon
          providerId={provider.provider}
          displayName={provider.displayName}
          baseURL={endpointHost}
        />

        <div className="models-provider-card__body">
          <div className="models-provider-title-row">
            <strong>{provider.displayName}</strong>
            {provider.declared && <span className="models-badge models-badge--custom">自定义</span>}
            <span
              className="settings-state-label models-credential-pill"
              data-state={badge.state === 'positive' ? 'positive' : undefined}
            >
              <StatusDot state={badge.state} />
              {badge.label}
            </span>
          </div>

          <p className="models-provider-meta-line" title={fullMetaTitle}>
            {metaParts.map((part, index) => (
              <Fragment key={part.key}>
                {index > 0 && (
                  <span className="models-meta-sep" aria-hidden="true">
                    ·
                  </span>
                )}
                {part.mono ? (
                  <span className="models-meta-mono">{part.text}</span>
                ) : (
                  <span>{part.text}</span>
                )}
              </Fragment>
            ))}
          </p>
        </div>

        <span className="models-provider-card__cta" aria-hidden="true">
          <span>配置</span>
          <ChevronRight size={15} />
        </span>
      </button>

      {removable && (
        <div className="models-provider-card__side">
          <Tooltip title="移除提供商">
            <SettingsButton
              variant="danger"
              shape="circle"
              className="models-card-delete-btn"
              aria-label={`删除 ${provider.displayName}`}
              disabled={blocked}
              icon={<Trash2 size={14} aria-hidden="true" />}
              onClick={onRemove}
            />
          </Tooltip>
        </div>
      )}
    </article>
  )
}

/** 渲染移除提供商的红色危险确认厚玻璃弹窗。 */
export function RemoveProviderModal({
  provider,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  readonly provider: HostModelProvider | null
  readonly busy: boolean
  readonly error: string | null
  onCancel(): void
  onConfirm(): void
}) {
  const modalTitle = provider === null ? '移除提供商' : `移除“${provider.displayName}”？`

  return (
    <Modal
      open={provider !== null}
      centered
      destroyOnHidden
      width={440}
      title={modalTitle}
      okText="确认移除提供商"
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
          将移除此提供商的配置和独占 API
          密钥，已有会话记录会保留。使用该提供商的会话需要重新选择模型。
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
