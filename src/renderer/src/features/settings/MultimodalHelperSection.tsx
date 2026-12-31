/**
 * 「设置 → 模型」中的多模态辅助配置卡片：管理纯文本模型识图补盲模型与生图/参考图修图模型。
 * 运行在 renderer；全部复用现有提供商与凭据体系，通过 `settings/mutate` 写入 `multimodal-helper` 命名空间。
 */
import { useEffect, useMemo, useState } from 'react'
import type { ModelProviderGroup } from '../../domain/session-controls.ts'
import { asRecordObject, asString, decodeModelKey, encodeModelKey } from './model-provider-meta.ts'
import {
  SettingRow,
  SettingsInput,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from './SettingsPrimitives.tsx'
import {
  namespaceOf,
  type HostModelProvider,
  type HostSettingsDocument,
  type HostSettingsPathOperation,
} from './settings-model.ts'

interface MultimodalHelperViewState {
  readonly visionEnabled: boolean
  readonly visionProvider: string
  readonly visionModel: string
  readonly imageGenEnabled: boolean
  readonly imageGenProvider: string
  readonly imageGenModel: string
  readonly imageGenProtocol: 'gemini-native' | 'openai-images'
}

const PROTOCOL_OPTIONS = [
  { value: 'gemini-native', label: 'Gemini 原生多模态（generateContent）' },
  { value: 'openai-images', label: 'OpenAI 兼容 Images API（/images/generations & edits）' },
]

function parseHelperState(raw: Record<string, unknown> | undefined): MultimodalHelperViewState {
  const vision = asRecordObject(raw?.vision)
  const imageGeneration = asRecordObject(raw?.imageGeneration)
  return {
    visionEnabled: vision.enabled === true,
    visionProvider: asString(vision.provider) ?? '',
    visionModel: asString(vision.model) ?? '',
    imageGenEnabled: imageGeneration.enabled === true,
    imageGenProvider: asString(imageGeneration.provider) ?? '',
    imageGenModel: asString(imageGeneration.model) ?? '',
    imageGenProtocol:
      imageGeneration.protocol === 'openai-images' ? 'openai-images' : 'gemini-native',
  }
}

function buildVisionModelOptions(
  groups: readonly ModelProviderGroup[],
  currentProvider: string,
  currentModel: string,
) {
  const visionOptions = groups.flatMap(group =>
    group.models
      .filter(model => model.inputModalities?.includes('image') === true)
      .map(model => ({
        value: encodeModelKey({ provider: group.id, model: model.id }),
        label: model.name,
        group: group.name,
      })),
  )
  const selectedKey =
    currentProvider && currentModel
      ? encodeModelKey({ provider: currentProvider, model: currentModel })
      : ''
  const listed = selectedKey === '' || visionOptions.some(item => item.value === selectedKey)
  return {
    selectedKey,
    options: [
      ...(selectedKey && !listed
        ? [
            {
              value: selectedKey,
              label: `${currentProvider} / ${currentModel}（未在视觉模型列表）`,
            },
          ]
        : []),
      ...visionOptions,
    ],
  }
}

function buildProviderOptions(
  configured: readonly HostModelProvider[],
  groups: readonly ModelProviderGroup[],
  currentProvider: string,
) {
  const seen = new Set<string>()
  const options: { value: string; label: string }[] = []
  for (const item of configured) {
    if (seen.has(item.provider)) continue
    seen.add(item.provider)
    options.push({ value: item.provider, label: item.displayName || item.provider })
  }
  for (const group of groups) {
    if (seen.has(group.id)) continue
    seen.add(group.id)
    options.push({ value: group.id, label: group.name || group.id })
  }
  if (currentProvider && !seen.has(currentProvider)) {
    options.unshift({ value: currentProvider, label: `${currentProvider}（未在列表）` })
  }
  return options
}

function VisionHelperRows({
  state,
  groups,
  disabled,
  onCommit,
}: {
  readonly state: MultimodalHelperViewState
  readonly groups: readonly ModelProviderGroup[]
  readonly disabled: boolean
  readonly onCommit: (patch: {
    readonly enabled?: boolean
    readonly provider?: string
    readonly model?: string
  }) => void
}) {
  const visionSelect = buildVisionModelOptions(groups, state.visionProvider, state.visionModel)
  return (
    <>
      <SettingRow
        title="启用纯文本模型识图补盲"
        description="开启后，纯文本模型（如不支持图像输入的对话模型）发送图片、调用读图或截图工具时自动路由到视觉模型提取高密度画面描述，并按需暴露 inspect_image 追问细节。"
      >
        <SettingsSwitch
          checked={state.visionEnabled}
          aria-label="启用纯文本模型识图补盲"
          disabled={disabled}
          onChange={checked => onCommit({ enabled: checked })}
        />
      </SettingRow>

      <SettingRow
        title="识图辅助模型"
        description="仅列出已配置且声明支持图像输入（image）的多模态模型。"
      >
        <SettingsSelect
          label="选择识图辅助模型"
          value={visionSelect.selectedKey}
          disabled={disabled || visionSelect.options.length === 0}
          placeholder={
            visionSelect.options.length === 0
              ? '暂无支持图像输入的模型，请先在下方配置多模态提供商'
              : '选择视觉模型'
          }
          options={visionSelect.options}
          onChange={value => {
            const decoded = decodeModelKey(value)
            if (decoded === null) return
            onCommit({ provider: decoded.provider, model: decoded.model })
          }}
        />
      </SettingRow>
    </>
  )
}

function ImageGenerationHelperRows({
  state,
  groups,
  configuredProviders,
  disabled,
  imageModelDraft,
  setImageModelDraft,
  onCommit,
}: {
  readonly state: MultimodalHelperViewState
  readonly groups: readonly ModelProviderGroup[]
  readonly configuredProviders: readonly HostModelProvider[]
  readonly disabled: boolean
  readonly imageModelDraft: string
  readonly setImageModelDraft: (value: string) => void
  readonly onCommit: (patch: {
    readonly enabled?: boolean
    readonly provider?: string
    readonly model?: string
    readonly protocol?: 'gemini-native' | 'openai-images'
  }) => void
}) {
  const providerOptions = buildProviderOptions(configuredProviders, groups, state.imageGenProvider)
  const selectedProviderModels =
    groups.find(group => group.id === state.imageGenProvider)?.models ?? []
  return (
    <>
      <SettingRow
        title="启用生图与参考图修图"
        description="开启后动态挂载 generate_image 工具，支持纯文生图与传入参考图连续修图；关闭时零 Token 注入。"
      >
        <SettingsSwitch
          checked={state.imageGenEnabled}
          aria-label="启用生图与参考图修图"
          disabled={disabled}
          onChange={checked => onCommit({ enabled: checked })}
        />
      </SettingRow>

      <SettingRow
        title="生图接口协议"
        description="按目标提供商接口格式选择 Gemini 原生或 OpenAI 兼容 Images API。"
      >
        <SettingsSelect
          label="选择生图接口协议"
          value={state.imageGenProtocol}
          disabled={disabled}
          options={PROTOCOL_OPTIONS}
          onChange={value => {
            onCommit({
              protocol: value === 'openai-images' ? 'openai-images' : 'gemini-native',
            })
          }}
        />
      </SettingRow>

      <SettingRow title="生图提供商" description="直接复用该提供商的端点与密钥。">
        <SettingsSelect
          label="选择生图提供商"
          value={state.imageGenProvider}
          disabled={disabled || providerOptions.length === 0}
          placeholder="选择已配置的提供商"
          options={providerOptions}
          onChange={provider => {
            const nextProtocol = /google|gemini/iu.test(provider)
              ? 'gemini-native'
              : state.imageGenProtocol
            onCommit({ provider, protocol: nextProtocol })
          }}
        />
      </SettingRow>

      <SettingRow
        title="生图模型 ID"
        description="填写或选用该提供商下的生图/修图模型（如 gemini-2.5-flash-image、gpt-image-1）。"
      >
        <div style={{ display: 'flex', gap: 8, width: '100%' }}>
          <SettingsInput
            aria-label="生图模型 ID"
            value={imageModelDraft}
            disabled={disabled}
            placeholder="例如 gemini-2.5-flash-image 或 gpt-image-1"
            onChange={event => setImageModelDraft(event.target.value)}
            onBlur={() => {
              const trimmed = imageModelDraft.trim()
              if (trimmed !== state.imageGenModel) onCommit({ model: trimmed })
            }}
          />
          {selectedProviderModels.length > 0 && (
            <SettingsSelect
              label="从已配置模型快速填入生图模型"
              value={
                selectedProviderModels.some(item => item.id === state.imageGenModel)
                  ? state.imageGenModel
                  : ''
              }
              disabled={disabled}
              placeholder="快速选用"
              options={selectedProviderModels.map(model => ({
                value: model.id,
                label: model.name,
              }))}
              onChange={modelId => {
                setImageModelDraft(modelId)
                onCommit({ model: modelId })
              }}
            />
          )}
        </div>
      </SettingRow>
    </>
  )
}

/** 渲染「多模态辅助（识图补盲 & 生图/修图）」设置区块，复用已配置提供商与凭据。 */
export function MultimodalHelperSection({
  document,
  groups,
  configuredProviders,
  saving,
  mutate,
}: {
  readonly document: HostSettingsDocument | null
  readonly groups: readonly ModelProviderGroup[]
  readonly configuredProviders: readonly HostModelProvider[]
  readonly saving: string | null
  mutate(
    namespace: string,
    operations: readonly HostSettingsPathOperation[],
    label?: string,
  ): Promise<boolean>
}) {
  const helperNamespace = namespaceOf(document, 'multimodal-helper')
  const state = useMemo(() => parseHelperState(helperNamespace?.value), [helperNamespace?.value])
  const [imageModelDraft, setImageModelDraft] = useState(state.imageGenModel)

  useEffect(() => {
    setImageModelDraft(state.imageGenModel)
  }, [state.imageGenModel])

  if (helperNamespace === undefined) return null

  const disabled = document?.writable !== true || saving !== null
  const commitVision = (patch: {
    readonly enabled?: boolean
    readonly provider?: string
    readonly model?: string
  }) => {
    void mutate(
      helperNamespace.ns,
      [
        {
          op: 'set',
          path: ['vision'],
          value: {
            enabled: patch.enabled ?? state.visionEnabled,
            provider: patch.provider ?? state.visionProvider,
            model: patch.model ?? state.visionModel,
          },
        },
      ],
      'multimodal-vision',
    )
  }

  const commitImageGen = (patch: {
    readonly enabled?: boolean
    readonly provider?: string
    readonly model?: string
    readonly protocol?: 'gemini-native' | 'openai-images'
  }) => {
    void mutate(
      helperNamespace.ns,
      [
        {
          op: 'set',
          path: ['imageGeneration'],
          value: {
            enabled: patch.enabled ?? state.imageGenEnabled,
            provider: patch.provider ?? state.imageGenProvider,
            model: patch.model ?? state.imageGenModel,
            protocol: patch.protocol ?? state.imageGenProtocol,
          },
        },
      ],
      'multimodal-image-gen',
    )
  }

  return (
    <SettingsSection
      title="多模态辅助（识图补盲 & 生图/修图）"
      description="复用下方已配置的提供商与 API 密钥，无需重复填写凭据。识图辅助仅在当前对话模型不支持图片输入时介入，原生多模态模型 100% 旁路且零额外工具 Token 开销。"
    >
      <VisionHelperRows state={state} groups={groups} disabled={disabled} onCommit={commitVision} />
      <ImageGenerationHelperRows
        state={state}
        groups={groups}
        configuredProviders={configuredProviders}
        disabled={disabled}
        imageModelDraft={imageModelDraft}
        setImageModelDraft={setImageModelDraft}
        onCommit={commitImageGen}
      />
    </SettingsSection>
  )
}
