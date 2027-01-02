/**
 * 跨 ACP / 原生双向多 Agent 编排设置页：运行在 renderer 设置中心。
 * 配置双向授权开关、原生侧 ACP Profile 白名单、默认兜底目标（ACP Profile / 原生预设 / 模型），
 * 以及防套娃最大嵌套深度（1 或 2）、单会话并发上限与超时时间。
 */
import { Checkbox } from 'antd'
import type {
  OrchestrationSettings,
  OrchestrationSettingsPatch,
} from '../../../../shared/multi-agent.ts'
import type { SettingsPageProps } from '../../plugins/registry.ts'
import { useOptionalAcp } from '../acp/AcpProvider.tsx'
import type { AcpEngineProfile } from '../acp/acp-types.ts'
import type { AgentPresetEntry, HostModelCatalog } from '../settings/settings-model.ts'
import {
  CapabilityNotice,
  SettingRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from '../settings/SettingsPrimitives.tsx'
import { useOptionalOrchestration } from './OrchestrationProvider.tsx'
import styles from './OrchestrationSettingsPage.module.css'

const ALLOWLIST_MODE_OPTIONS = [
  { value: 'all', label: '全部已启用 Profile' },
  { value: 'selected', label: '仅允许指定白名单' },
] as const

const MAX_DEPTH_OPTIONS = [
  { value: '1', label: '1 层（默认，禁止子代理再派生）' },
  { value: '2', label: '2 层（允许二级委派，硬上限）' },
] as const

const MAX_CONCURRENT_OPTIONS = [1, 2, 3, 4, 5, 6].map(count => ({
  value: String(count),
  label: `${String(count)} 个${count === 3 ? '（默认）' : ''}`,
}))

const TIMEOUT_OPTIONS = [
  { value: '120000', label: '2 分钟' },
  { value: '300000', label: '5 分钟（默认）' },
  { value: '600000', label: '10 分钟' },
  { value: '900000', label: '15 分钟' },
] as const

function NativeToAcpSection({
  settings,
  acpProfiles,
  saving,
  onUpdate,
}: {
  readonly settings: OrchestrationSettings
  readonly acpProfiles: readonly AcpEngineProfile[]
  readonly saving: boolean
  readonly onUpdate: (patch: OrchestrationSettingsPatch) => void
}) {
  const toggleProfile = (profileId: string, checked: boolean) => {
    const nextIds = checked
      ? [...new Set([...settings.allowedAcpProfileIds, profileId])]
      : settings.allowedAcpProfileIds.filter(id => id !== profileId)
    onUpdate({ allowedAcpProfileIds: nextIds })
  }

  const defaultAcpOptions = [
    { value: '', label: '自动选取首个允许的 ACP 引擎' },
    ...acpProfiles.map(profile => ({ value: profile.id, label: profile.name })),
  ]

  return (
    <SettingsSection
      title="原生主代理 → ACP 子代理"
      description="允许原生对话主代理通过 acp 子代理通道将子任务委派给已启用的外部 ACP 引擎。"
    >
      <SettingRow
        title="允许调用 ACP 子代理"
        description="开启后原生会话可按策略向外部 ACP 引擎委派子任务。"
      >
        <SettingsSwitch
          aria-label="允许调用 ACP 子代理"
          checked={settings.allowNativeToAcp}
          disabled={saving}
          onChange={checked => onUpdate({ allowNativeToAcp: checked })}
        />
      </SettingRow>

      <SettingRow
        title="可用 ACP Profile 范围"
        description="控制原生主代理可调用全部已启用引擎，还是仅限指定白名单。"
      >
        <SettingsSelect
          label="可用 ACP Profile 范围"
          value={settings.acpProfileAllowlistMode}
          disabled={saving || !settings.allowNativeToAcp}
          options={ALLOWLIST_MODE_OPTIONS}
          onChange={value =>
            onUpdate({
              acpProfileAllowlistMode: value === 'selected' ? 'selected' : 'all',
            })
          }
        />
      </SettingRow>

      {settings.acpProfileAllowlistMode === 'selected' && (
        <SettingRow
          title="ACP Profile 白名单"
          description="勾选允许原生主代理委派的外部 ACP 引擎。"
          layout="vertical"
        >
          <div className={styles.checkboxList} role="group" aria-label="ACP Profile 白名单">
            {acpProfiles.length === 0 && (
              <span className={styles.settingsHint}>尚未配置可用 ACP 引擎。</span>
            )}
            {acpProfiles.map(profile => (
              <Checkbox
                key={profile.id}
                checked={settings.allowedAcpProfileIds.includes(profile.id)}
                disabled={saving || !settings.allowNativeToAcp}
                onChange={event => toggleProfile(profile.id, event.target.checked)}
              >
                {profile.name}
              </Checkbox>
            ))}
          </div>
        </SettingRow>
      )}

      <SettingRow
        title="默认兜底 ACP 引擎"
        description="委派未显式指定引擎时优先使用的默认外部 ACP 引擎。"
      >
        <SettingsSelect
          label="默认兜底 ACP 引擎"
          value={settings.defaultAcpProfileId ?? ''}
          disabled={saving || !settings.allowNativeToAcp}
          options={defaultAcpOptions}
          onChange={value => onUpdate({ defaultAcpProfileId: value || null })}
        />
      </SettingRow>
    </SettingsSection>
  )
}

function AcpToNativeSection({
  settings,
  presets,
  modelCatalog,
  saving,
  onUpdate,
}: {
  readonly settings: OrchestrationSettings
  readonly presets: readonly AgentPresetEntry[]
  readonly modelCatalog: HostModelCatalog | null
  readonly saving: boolean
  readonly onUpdate: (patch: OrchestrationSettingsPatch) => void
}) {
  const presetOptions = [
    { value: '', label: '跟随系统默认预设' },
    ...presets.map(preset => ({ value: preset.id, label: preset.name ?? preset.id })),
  ]
  const modelOptions = [
    { value: '', label: '跟随系统默认模型' },
    ...(modelCatalog?.groups ?? []).flatMap(group =>
      group.models.map(model => ({
        value: `${group.id}::${model.id}`,
        label: `${group.name} / ${model.name}`,
      })),
    ),
  ]
  const selectedModel =
    settings.defaultNativeProvider && settings.defaultNativeModel
      ? `${settings.defaultNativeProvider}::${settings.defaultNativeModel}`
      : ''

  return (
    <SettingsSection
      title="ACP 主代理 → 原生子代理"
      description="复用本地受控 MCP 通道向外部 ACP 引擎开放原生子代理编排；可在各 ACP 引擎配置中单独勾选「允许调用原生子代理」能力域。"
    >
      <SettingRow
        title="允许 ACP 主代理调用原生子代理"
        description="开启后外部 ACP 引擎可通过受控 MCP 派发原生子代理任务。"
      >
        <SettingsSwitch
          aria-label="允许 ACP 主代理调用原生子代理"
          checked={settings.allowAcpToNative}
          disabled={saving}
          onChange={checked => onUpdate({ allowAcpToNative: checked })}
        />
      </SettingRow>

      <SettingRow
        title="默认兜底原生预设"
        description="ACP 侧未指定预设时使用的 MyDSH 原生 Agent 预设。"
      >
        <SettingsSelect
          label="默认兜底原生预设"
          value={settings.defaultNativePreset ?? ''}
          disabled={saving || !settings.allowAcpToNative}
          options={presetOptions}
          onChange={value => onUpdate({ defaultNativePreset: value || null })}
        />
      </SettingRow>

      <SettingRow title="默认兜底模型" description="ACP 侧未指定模型时使用的原生推理模型。">
        <SettingsSelect
          label="默认兜底模型"
          value={selectedModel}
          disabled={saving || !settings.allowAcpToNative}
          options={modelOptions}
          onChange={raw => {
            if (!raw) {
              onUpdate({ defaultNativeProvider: null, defaultNativeModel: null })
              return
            }
            const [provider, model] = raw.split('::')
            onUpdate({
              defaultNativeProvider: provider ?? null,
              defaultNativeModel: model ?? null,
            })
          }}
        />
      </SettingRow>
    </SettingsSection>
  )
}

function GuardrailsSection({
  settings,
  saving,
  onUpdate,
}: {
  readonly settings: OrchestrationSettings
  readonly saving: boolean
  readonly onUpdate: (patch: OrchestrationSettingsPatch) => void
}) {
  return (
    <SettingsSection
      title="安全护栏与资源回收"
      description="限制跨引擎递归派发深度、并发数与单任务超时，避免子代理无限循环或资源泄露。"
    >
      <SettingRow
        title="最大嵌套深度（防循环套娃）"
        description="限制子代理再次派生下一级子代理的最大层级。"
      >
        <SettingsSelect
          label="最大嵌套深度"
          value={String(settings.maxNestingDepth)}
          disabled={saving}
          options={MAX_DEPTH_OPTIONS}
          onChange={value => onUpdate({ maxNestingDepth: value === '2' ? 2 : 1 })}
        />
      </SettingRow>

      <SettingRow
        title="单会话最大并发子代理数"
        description="同一会话内同时运行中的子代理数量上限。"
      >
        <SettingsSelect
          label="单会话最大并发子代理数"
          value={String(settings.maxConcurrentPerSession)}
          disabled={saving}
          options={MAX_CONCURRENT_OPTIONS}
          onChange={value => onUpdate({ maxConcurrentPerSession: Number(value) })}
        />
      </SettingRow>

      <SettingRow
        title="单任务默认超时时间"
        description="超过该时长后自动中止子代理并回收其子进程资源。"
      >
        <SettingsSelect
          label="单任务默认超时时间"
          value={String(settings.defaultTimeoutMs)}
          disabled={saving}
          options={TIMEOUT_OPTIONS}
          onChange={value => onUpdate({ defaultTimeoutMs: Number(value) })}
        />
      </SettingRow>
    </SettingsSection>
  )
}

/** 渲染设置中心「多 Agent 编排」分类页。 */
export function OrchestrationSettingsPage({ state }: SettingsPageProps) {
  const orchestration = useOptionalOrchestration()
  const acp = useOptionalAcp()
  if (orchestration === null) {
    return (
      <div className="settings-page" aria-labelledby="settings-orchestration-title">
        <header className="settings-page__heading">
          <h2 id="settings-orchestration-title">多 Agent 编排</h2>
          <p>配置原生智能体与外部 ACP 引擎之间的双向子代理委派和安全护栏。</p>
        </header>
        <CapabilityNotice title="多 Agent 编排服务暂不可用" tone="warning">
          等待后台运行时就绪后即可读取与修改编排策略。
        </CapabilityNotice>
      </div>
    )
  }
  const acpProfiles = (acp?.profiles ?? []).filter(item => !item.disabled)
  const onUpdate = (patch: OrchestrationSettingsPatch) => {
    void orchestration.updateSettings(patch)
  }

  return (
    <div
      className="settings-page"
      aria-labelledby="settings-orchestration-title"
      data-orchestration-settings="true"
    >
      <header className="settings-page__heading">
        <h2 id="settings-orchestration-title">多 Agent 编排</h2>
        <p>配置原生智能体与外部 ACP 引擎之间的双向子代理委派、默认兜底目标与安全护栏。</p>
      </header>

      <NativeToAcpSection
        settings={orchestration.settings}
        acpProfiles={acpProfiles}
        saving={orchestration.saving}
        onUpdate={onUpdate}
      />
      <AcpToNativeSection
        settings={orchestration.settings}
        presets={(state.presetRoster?.presets ?? []).filter(item => item.broken === undefined)}
        modelCatalog={state.modelCatalog}
        saving={orchestration.saving}
        onUpdate={onUpdate}
      />
      <GuardrailsSection
        settings={orchestration.settings}
        saving={orchestration.saving}
        onUpdate={onUpdate}
      />

      {orchestration.error !== null && (
        <CapabilityNotice title="编排设置保存失败" tone="error">
          {orchestration.error}
        </CapabilityNotice>
      )}
    </div>
  )
}
