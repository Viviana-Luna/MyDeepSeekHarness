/**
 * 插件总览分区：提供插件搜索、分类过滤以及内置插件、已安装本地扩展和扩展配置卡片网格。
 * 运行在 renderer；仅消费 `RuntimePluginsHandle` 状态并通过回调通知外层切换详情或启停。
 */
import { ChevronRight, LoaderCircle, Puzzle, Search, Sparkles } from 'lucide-react'
import type { MydshPluginInfo } from '../../../../shared/plugins.ts'
import type { SettingsContribution } from '../../plugins/registry.ts'
import { PLUGIN_CONFIGURATIONS } from '../settings/PluginConfigurationFields.tsx'
import { SettingsInput, SettingsSwitch, SettingsTabs } from '../settings/SettingsPrimitives.tsx'
import { ACP_BUILTIN_PLUGIN, AcpBuiltinPluginRow } from './AcpPluginSettings.tsx'
import {
  BUILTIN_PLUGIN_ICONS,
  CHATGPT_BUILTIN_PLUGIN,
  formatPluginStatusLabel,
} from './plugin-catalog.ts'
import type { RuntimePluginsHandle } from './useRuntimePlugins.ts'

/** 插件总览过滤分类类型。 */
export type PluginOverviewFilter = 'all' | 'builtin' | 'user'

/** 插件总览组件属性。 */
export interface PluginOverviewSectionProps {
  readonly search: string
  readonly filter: PluginOverviewFilter
  readonly runtime: RuntimePluginsHandle
  readonly contributed: readonly SettingsContribution[]
  readonly onSearchChange: (value: string) => void
  readonly onFilterChange: (value: PluginOverviewFilter) => void
  readonly onSelect: (key: string) => void
}

function BuiltinPluginsGroup({
  search,
  onSelect,
}: {
  readonly search: string
  readonly onSelect: (key: string) => void
}) {
  const query = search.trim().toLocaleLowerCase()
  const matches = (value: string) => value.toLocaleLowerCase().includes(query)
  const configured = PLUGIN_CONFIGURATIONS.filter(item =>
    matches(`${item.title} ${item.description}`),
  )
  const showChatGPT = matches(
    `${CHATGPT_BUILTIN_PLUGIN.title} ${CHATGPT_BUILTIN_PLUGIN.description} ${CHATGPT_BUILTIN_PLUGIN.detailDescription}`,
  )
  const showAcp = matches(
    `${ACP_BUILTIN_PLUGIN.title} ${ACP_BUILTIN_PLUGIN.description} ${ACP_BUILTIN_PLUGIN.detailDescription} antigravity`,
  )
  const builtinTotal = PLUGIN_CONFIGURATIONS.length + 2
  return (
    <section className="plugin-manager__group" aria-label="内置插件">
      <h3>
        内置 <span>{builtinTotal}</span>
      </h3>
      {configured.map(item => {
        const Icon = BUILTIN_PLUGIN_ICONS[item.ns]
        return (
          <button
            className="plugin-manager__row"
            data-plugin-key={`config:${item.ns}`}
            key={item.ns}
            type="button"
            aria-label={`配置 ${item.title}`}
            onClick={() => {
              onSelect(`config:${item.ns}`)
            }}
          >
            <span className={`plugin-manager__icon plugin-manager__icon--${item.ns}`}>
              <Icon size={25} aria-hidden="true" />
            </span>
            <span className="plugin-manager__copy">
              <strong>{item.title}</strong>
              <small>{item.description}</small>
            </span>
            <ChevronRight size={16} className="plugin-manager__chevron" aria-hidden="true" />
          </button>
        )
      })}
      {showChatGPT && (
        <button
          className="plugin-manager__row"
          data-plugin-key={CHATGPT_BUILTIN_PLUGIN.key}
          type="button"
          aria-label={`配置 ${CHATGPT_BUILTIN_PLUGIN.title}`}
          onClick={() => {
            onSelect(CHATGPT_BUILTIN_PLUGIN.key)
          }}
        >
          <span className="plugin-manager__icon plugin-manager__icon--chatgpt">
            <Sparkles size={25} aria-hidden="true" />
          </span>
          <span className="plugin-manager__copy">
            <strong>{CHATGPT_BUILTIN_PLUGIN.title}</strong>
            <small>{CHATGPT_BUILTIN_PLUGIN.description}</small>
          </span>
          <ChevronRight size={16} className="plugin-manager__chevron" aria-hidden="true" />
        </button>
      )}
      {showAcp && (
        <AcpBuiltinPluginRow
          onOpen={() => {
            onSelect(ACP_BUILTIN_PLUGIN.key)
          }}
        />
      )}
      {configured.length === 0 && !showChatGPT && !showAcp && (
        <p className="plugin-manager__hint">没有匹配的内置插件。</p>
      )}
    </section>
  )
}

function InstalledPluginsGroup({
  extensions,
  visibleExtensions,
  search,
  runtime,
  onSelect,
}: {
  readonly extensions: readonly MydshPluginInfo[]
  readonly visibleExtensions: readonly MydshPluginInfo[]
  readonly search: string
  readonly runtime: RuntimePluginsHandle
  readonly onSelect: (key: string) => void
}) {
  const busy = runtime.busy !== null
  return (
    <section className="plugin-manager__group" aria-label="已安装插件">
      <h3>
        已安装 <span>{extensions.length}</span>
        {runtime.loading && <LoaderCircle className="spin" size={13} aria-label="正在读取插件" />}
      </h3>
      {visibleExtensions.map(plugin => (
        <div className="plugin-manager__row plugin-manager__row--installed" key={plugin.id}>
          <button
            className="plugin-manager__open"
            type="button"
            data-plugin-key={`plugin:${plugin.id}`}
            aria-label={`查看 ${plugin.name}`}
            onClick={() => {
              onSelect(`plugin:${plugin.id}`)
            }}
          >
            <span className="plugin-manager__icon">
              <Puzzle size={25} aria-hidden="true" />
            </span>
            <span className="plugin-manager__copy">
              <strong>{plugin.name}</strong>
              <small>
                {plugin.id} · {plugin.version}
              </small>
              {plugin.status !== 'active' && (
                <small data-status={plugin.status}>{formatPluginStatusLabel(plugin)}</small>
              )}
              {plugin.error && <small data-status="error">{plugin.error}</small>}
            </span>
          </button>
          <SettingsSwitch
            checked={plugin.enabled}
            aria-label={`启用 ${plugin.name}`}
            disabled={busy || !!plugin.pending}
            onChange={enabled => {
              void runtime.operate(enabled ? 'enable' : 'disable', { id: plugin.id })
            }}
          />
        </div>
      ))}
      {!runtime.loading && visibleExtensions.length === 0 && (
        <p className="plugin-manager__hint">
          {search ? '没有匹配的已安装插件。' : '尚未安装插件。点击“添加插件”安装本地 MyDSH 插件。'}
        </p>
      )}
    </section>
  )
}

/** 展示插件搜索栏、分类过滤与内置/已安装插件列表。 */
export function PluginOverviewSection({
  search,
  filter,
  runtime,
  contributed,
  onSearchChange,
  onFilterChange,
  onSelect,
}: PluginOverviewSectionProps) {
  const extensions = runtime.plugins.filter(item => item.source === 'user')
  const query = search.trim().toLocaleLowerCase()
  const matches = (value: string) => value.toLocaleLowerCase().includes(query)
  const builtinTotal = PLUGIN_CONFIGURATIONS.length + 2
  const visibleExtensions = extensions.filter(item => matches(`${item.name} ${item.id}`))
  const extraSettings = contributed.filter(item => matches(item.label))

  return (
    <>
      <div className="plugin-manager__toolbar">
        <div className="plugin-manager__search-wrap">
          <SettingsInput
            type="search"
            aria-label="搜索插件"
            placeholder="搜索插件"
            clearable
            start={<Search size={14} aria-hidden="true" />}
            value={search}
            onValueChange={onSearchChange}
          />
        </div>
        <SettingsTabs<PluginOverviewFilter>
          aria-label="插件分类"
          className="plugin-manager__filters"
          value={filter}
          onValueChange={onFilterChange}
          options={[
            { value: 'all', label: `全部 (${builtinTotal + extensions.length})` },
            { value: 'builtin', label: `内置 (${builtinTotal})` },
            { value: 'user', label: `用户扩展 (${extensions.length})` },
          ]}
        />
      </div>

      {filter !== 'user' && <BuiltinPluginsGroup search={search} onSelect={onSelect} />}

      {filter !== 'builtin' && (
        <InstalledPluginsGroup
          extensions={extensions}
          visibleExtensions={visibleExtensions}
          search={search}
          runtime={runtime}
          onSelect={onSelect}
        />
      )}

      {filter !== 'builtin' && extraSettings.length > 0 && (
        <section className="plugin-manager__group" aria-label="扩展配置">
          <h3>扩展配置</h3>
          {extraSettings.map(item => (
            <button
              className="plugin-manager__row"
              key={item.id}
              type="button"
              data-plugin-key={`settings:${item.id}`}
              onClick={() => {
                onSelect(`settings:${item.id}`)
              }}
            >
              <span className="plugin-manager__icon">
                <Puzzle size={25} />
              </span>
              <span className="plugin-manager__copy">
                <strong>{item.label}</strong>
                <small>由已启用的插件提供</small>
              </span>
              <ChevronRight size={16} />
            </button>
          ))}
        </section>
      )}
    </>
  )
}
