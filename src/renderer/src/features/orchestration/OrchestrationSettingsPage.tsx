/**
 * 跨 ACP / 原生双向多 Agent 编排设置页：运行在 renderer 设置中心。
 * 配置双向授权开关、原生侧 ACP Profile 白名单、默认兜底目标（ACP Profile / 原生预设 / 模型），
 * 以及防套娃最大嵌套深度（1 或 2）、单会话并发上限与超时时间。
 */
import { Switch } from 'antd'
import type {
  OrchestrationSettings,
  OrchestrationSettingsPatch,
} from '../../../../shared/multi-agent.ts'
import type { SettingsPageProps } from '../../plugins/registry.ts'
import { useOptionalAcp } from '../acp/AcpProvider.tsx'
import type { AcpEngineProfile } from '../acp/acp-types.ts'
import type { AgentPresetEntry, HostModelCatalog } from '../settings/settings-model.ts'
import { useOptionalOrchestration } from './OrchestrationProvider.tsx'
import styles from './SubagentRunCards.module.css'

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

  return (
    <section className={styles.settingsCard}>
      <h3>原生主代理 → ACP 子代理</h3>
      <p className={styles.settingsHint}>
        允许原生对话主代理通过 <code>acp</code> 子代理通道将子任务委派给已启用的外部 ACP 引擎。
      </p>
      <div className={styles.rowField}>
        <span>允许调用 ACP 子代理</span>
        <Switch
          aria-label="允许调用 ACP 子代理"
          checked={settings.allowNativeToAcp}
          disabled={saving}
          onChange={checked => onUpdate({ allowNativeToAcp: checked })}
        />
      </div>
      <div className={styles.rowField}>
        <span>可用 ACP Profile 范围</span>
        <select
          aria-label="可用 ACP Profile 范围"
          className={styles.controlInput}
          value={settings.acpProfileAllowlistMode}
          disabled={saving || !settings.allowNativeToAcp}
          onChange={event =>
            onUpdate({
              acpProfileAllowlistMode: event.target.value === 'selected' ? 'selected' : 'all',
            })
          }
        >
          <option value="all">全部已启用 Profile</option>
          <option value="selected">仅允许指定白名单</option>
        </select>
      </div>
      {settings.acpProfileAllowlistMode === 'selected' && (
        <div className={styles.checkboxList} role="group" aria-label="ACP Profile 白名单">
          {acpProfiles.length === 0 && (
            <span className={styles.settingsHint}>尚未配置可用 ACP 引擎。</span>
          )}
          {acpProfiles.map(profile => (
            <label key={profile.id} className={styles.checkboxItem}>
              <input
                type="checkbox"
                checked={settings.allowedAcpProfileIds.includes(profile.id)}
                disabled={saving}
                onChange={event => toggleProfile(profile.id, event.target.checked)}
              />
              <span>{profile.name}</span>
            </label>
          ))}
        </div>
      )}
      <div className={styles.rowField}>
        <span>默认兜底 ACP 引擎</span>
        <select
          aria-label="默认兜底 ACP 引擎"
          className={styles.controlInput}
          value={settings.defaultAcpProfileId ?? ''}
          disabled={saving || !settings.allowNativeToAcp}
          onChange={event => onUpdate({ defaultAcpProfileId: event.target.value || null })}
        >
          <option value="">自动选取首个允许的 ACP 引擎</option>
          {acpProfiles.map(profile => (
            <option key={profile.id} value={profile.id}>
              {profile.name}
            </option>
          ))}
        </select>
      </div>
    </section>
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
  const modelOptions = (modelCatalog?.groups ?? []).flatMap(group =>
    group.models.map(model => ({
      value: `${group.id}::${model.id}`,
      label: `${group.name} / ${model.name}`,
    })),
  )
  const selectedModel =
    settings.defaultNativeProvider && settings.defaultNativeModel
      ? `${settings.defaultNativeProvider}::${settings.defaultNativeModel}`
      : ''

  return (
    <section className={styles.settingsCard}>
      <h3>ACP 主代理 → 原生子代理</h3>
      <p className={styles.settingsHint}>
        复用本地受控 MCP 通道向外部 ACP 引擎开放原生子代理编排；可在各 ACP 引擎配置中单独勾选
        「允许调用原生子代理」能力域。
      </p>
      <div className={styles.rowField}>
        <span>允许 ACP 主代理调用原生子代理</span>
        <Switch
          aria-label="允许 ACP 主代理调用原生子代理"
          checked={settings.allowAcpToNative}
          disabled={saving}
          onChange={checked => onUpdate({ allowAcpToNative: checked })}
        />
      </div>
      <div className={styles.rowField}>
        <span>默认兜底原生预设</span>
        <select
          aria-label="默认兜底原生预设"
          className={styles.controlInput}
          value={settings.defaultNativePreset ?? ''}
          disabled={saving || !settings.allowAcpToNative}
          onChange={event => onUpdate({ defaultNativePreset: event.target.value || null })}
        >
          <option value="">跟随系统默认预设</option>
          {presets.map(preset => (
            <option key={preset.id} value={preset.id}>
              {preset.name ?? preset.id}
            </option>
          ))}
        </select>
      </div>
      <div className={styles.rowField}>
        <span>默认兜底模型</span>
        <select
          aria-label="默认兜底模型"
          className={styles.controlInput}
          value={selectedModel}
          disabled={saving || !settings.allowAcpToNative}
          onChange={event => {
            const raw = event.target.value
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
        >
          <option value="">跟随系统默认模型</option>
          {modelOptions.map(option => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </div>
    </section>
  )
}

function GuardrailsSection({
  settings,
  saving,
  error,
  onUpdate,
}: {
  readonly settings: OrchestrationSettings
  readonly saving: boolean
  readonly error: string | null
  readonly onUpdate: (patch: OrchestrationSettingsPatch) => void
}) {
  return (
    <section className={styles.settingsCard}>
      <h3>安全护栏与资源回收</h3>
      <div className={styles.rowField}>
        <span>最大嵌套深度（防循环套娃）</span>
        <select
          aria-label="最大嵌套深度"
          className={styles.controlInput}
          value={String(settings.maxNestingDepth)}
          disabled={saving}
          onChange={event => onUpdate({ maxNestingDepth: event.target.value === '2' ? 2 : 1 })}
        >
          <option value="1">1 层（默认，禁止子代理再派生）</option>
          <option value="2">2 层（允许二级委派，硬上限）</option>
        </select>
      </div>
      <div className={styles.rowField}>
        <span>单会话最大并发子代理数</span>
        <select
          aria-label="单会话最大并发子代理数"
          className={styles.controlInput}
          value={String(settings.maxConcurrentPerSession)}
          disabled={saving}
          onChange={event => onUpdate({ maxConcurrentPerSession: Number(event.target.value) })}
        >
          {[1, 2, 3, 4, 5, 6].map(count => (
            <option key={count} value={String(count)}>
              {String(count)} 个{count === 3 ? '（默认）' : ''}
            </option>
          ))}
        </select>
      </div>
      <div className={styles.rowField}>
        <span>单任务默认超时时间</span>
        <select
          aria-label="单任务默认超时时间"
          className={styles.controlInput}
          value={String(settings.defaultTimeoutMs)}
          disabled={saving}
          onChange={event => onUpdate({ defaultTimeoutMs: Number(event.target.value) })}
        >
          <option value="120000">2 分钟</option>
          <option value="300000">5 分钟（默认）</option>
          <option value="600000">10 分钟</option>
          <option value="900000">15 分钟</option>
        </select>
      </div>
      {error !== null && (
        <p className={styles.settingsHint} role="alert" style={{ color: '#dc2626' }}>
          {error}
        </p>
      )}
    </section>
  )
}

/** 渲染设置中心「多 Agent 编排」分类页。 */
export function OrchestrationSettingsPage({ state }: SettingsPageProps) {
  const orchestration = useOptionalOrchestration()
  const acp = useOptionalAcp()
  if (orchestration === null) {
    return <p className={styles.settingsHint}>多 Agent 编排服务暂不可用。</p>
  }
  const acpProfiles = (acp?.profiles ?? []).filter(item => !item.disabled)
  const onUpdate = (patch: OrchestrationSettingsPatch) => {
    void orchestration.updateSettings(patch)
  }

  return (
    <div className={styles.settingsGrid} data-orchestration-settings="true">
      <NativeToAcpSection
        settings={orchestration.settings}
        acpProfiles={acpProfiles}
        saving={orchestration.saving}
        onUpdate={onUpdate}
      />
      <AcpToNativeSection
        settings={orchestration.settings}
        presets={state.presetRoster?.presets ?? []}
        modelCatalog={state.modelCatalog}
        saving={orchestration.saving}
        onUpdate={onUpdate}
      />
      <GuardrailsSection
        settings={orchestration.settings}
        saving={orchestration.saving}
        error={orchestration.error}
        onUpdate={onUpdate}
      />
    </div>
  )
}
