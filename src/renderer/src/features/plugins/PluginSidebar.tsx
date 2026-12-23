/**
 * 插件模式左侧导航栏：集中列出全部内置插件、已安装本地扩展与扩展配置入口，
 * 与主区插件管理页保持实时选中同步，并提供快速刷新和添加插件动作。
 * 运行在 renderer；仅读取插件工作区与 ACP 状态，不直接修改运行时文件。
 */
import { Bot, LayoutGrid, LoaderCircle, Plus, Puzzle, RefreshCw, Sparkles } from 'lucide-react'
import type { MydshPluginInfo } from '../../../../shared/plugins.ts'
import { usePluginSettings } from '../../plugins/react.tsx'
import type { SettingsContribution } from '../../plugins/registry.ts'
import { useOptionalAcp } from '../acp/AcpProvider.tsx'
import { PLUGIN_CONFIGURATIONS } from '../settings/PluginConfigurationFields.tsx'
import { ACP_BUILTIN_PLUGIN } from './AcpPluginSettings.tsx'
import {
  BUILTIN_PLUGIN_ICONS,
  BUILTIN_SETTINGS_IDS,
  CHATGPT_BUILTIN_PLUGIN,
  formatPluginStatusLabel,
} from './plugin-catalog.ts'
import { useOptionalPluginWorkspace } from './PluginWorkspaceProvider.tsx'
import { useRuntimePlugins } from './useRuntimePlugins.ts'
import './plugins.css'

function pluginDotTone(plugin: MydshPluginInfo): 'active' | 'disabled' | 'warning' | 'error' {
  if (plugin.status === 'error') return 'error'
  if (plugin.pending || plugin.status === 'waiting' || plugin.status === 'pending') return 'warning'
  return plugin.enabled && plugin.status === 'active' ? 'active' : 'disabled'
}

function BuiltinPluginNavSection({
  selectedKey,
  acpEnabled,
  onSelect,
}: {
  readonly selectedKey: string | null
  readonly acpEnabled: boolean
  readonly onSelect: (key: string) => void
}) {
  const builtinTotal = PLUGIN_CONFIGURATIONS.length + 2
  return (
    <section className="plugins-nav__group" aria-label="内置插件列表">
      <header className="plugins-nav__group-title">
        <span>内置</span>
        <em>{builtinTotal}</em>
      </header>
      <div className="plugins-nav__items">
        {PLUGIN_CONFIGURATIONS.map(item => {
          const key = `config:${item.ns}`
          const Icon = BUILTIN_PLUGIN_ICONS[item.ns]
          const active = selectedKey === key
          return (
            <button
              key={item.ns}
              type="button"
              className={`plugins-nav__item${active ? ' is-active' : ''}`}
              data-sidebar-plugin-key={key}
              aria-label={`打开 ${item.title}`}
              aria-current={active ? 'page' : undefined}
              title={item.description}
              onClick={() => {
                onSelect(key)
              }}
            >
              <span
                className={`plugins-nav__icon plugins-nav__icon--${item.ns}`}
                aria-hidden="true"
              >
                <Icon size={14} />
              </span>
              <span className="plugins-nav__label">{item.title}</span>
            </button>
          )
        })}
        <button
          type="button"
          className={`plugins-nav__item${selectedKey === CHATGPT_BUILTIN_PLUGIN.key ? ' is-active' : ''}`}
          data-sidebar-plugin-key={CHATGPT_BUILTIN_PLUGIN.key}
          aria-label={`打开 ${CHATGPT_BUILTIN_PLUGIN.title}`}
          aria-current={selectedKey === CHATGPT_BUILTIN_PLUGIN.key ? 'page' : undefined}
          title={CHATGPT_BUILTIN_PLUGIN.description}
          onClick={() => {
            onSelect(CHATGPT_BUILTIN_PLUGIN.key)
          }}
        >
          <span className="plugins-nav__icon plugins-nav__icon--chatgpt" aria-hidden="true">
            <Sparkles size={14} />
          </span>
          <span className="plugins-nav__label">{CHATGPT_BUILTIN_PLUGIN.title}</span>
        </button>
        <button
          type="button"
          className={`plugins-nav__item${selectedKey === ACP_BUILTIN_PLUGIN.key ? ' is-active' : ''}`}
          data-sidebar-plugin-key={ACP_BUILTIN_PLUGIN.key}
          aria-label={`打开 ${ACP_BUILTIN_PLUGIN.title}`}
          aria-current={selectedKey === ACP_BUILTIN_PLUGIN.key ? 'page' : undefined}
          title={ACP_BUILTIN_PLUGIN.description}
          onClick={() => {
            onSelect(ACP_BUILTIN_PLUGIN.key)
          }}
        >
          <span className="plugins-nav__icon plugins-nav__icon--acp" aria-hidden="true">
            <Bot size={14} />
          </span>
          <span className="plugins-nav__label">{ACP_BUILTIN_PLUGIN.title}</span>
          <span
            className="plugins-nav__dot"
            data-tone={acpEnabled ? 'active' : 'disabled'}
            title={acpEnabled ? '已启用' : '已停用'}
            aria-hidden="true"
          />
        </button>
      </div>
    </section>
  )
}

function InstalledPluginNavSection({
  extensions,
  loading,
  selectedKey,
  onSelect,
}: {
  readonly extensions: readonly MydshPluginInfo[]
  readonly loading: boolean
  readonly selectedKey: string | null
  readonly onSelect: (key: string) => void
}) {
  return (
    <section className="plugins-nav__group" aria-label="已安装插件列表">
      <header className="plugins-nav__group-title">
        <span>已安装</span>
        <em>{extensions.length}</em>
        {loading && <LoaderCircle className="spin" size={12} aria-label="正在加载已安装插件" />}
      </header>
      {extensions.length > 0 ? (
        <div className="plugins-nav__items">
          {extensions.map(plugin => {
            const key = `plugin:${plugin.id}`
            const active = selectedKey === key
            const status = formatPluginStatusLabel(plugin)
            return (
              <button
                key={plugin.id}
                type="button"
                className={`plugins-nav__item${active ? ' is-active' : ''}`}
                data-sidebar-plugin-key={key}
                aria-label={`打开 ${plugin.name}`}
                aria-current={active ? 'page' : undefined}
                title={`${plugin.name} (${plugin.version}) · ${status}`}
                onClick={() => {
                  onSelect(key)
                }}
              >
                <span className="plugins-nav__icon plugins-nav__icon--user" aria-hidden="true">
                  <Puzzle size={14} />
                </span>
                <span className="plugins-nav__label">{plugin.name}</span>
                <span
                  className="plugins-nav__dot"
                  data-tone={pluginDotTone(plugin)}
                  title={status}
                  aria-hidden="true"
                />
              </button>
            )
          })}
        </div>
      ) : (
        !loading && <p className="plugins-nav__empty">尚未安装本地扩展</p>
      )}
    </section>
  )
}

function ExtraSettingsNavSection({
  contributed,
  selectedKey,
  onSelect,
}: {
  readonly contributed: readonly SettingsContribution[]
  readonly selectedKey: string | null
  readonly onSelect: (key: string) => void
}) {
  if (contributed.length === 0) return null
  return (
    <section className="plugins-nav__group" aria-label="扩展配置列表">
      <header className="plugins-nav__group-title">
        <span>扩展配置</span>
        <em>{contributed.length}</em>
      </header>
      <div className="plugins-nav__items">
        {contributed.map(item => {
          const key = `settings:${item.id}`
          const active = selectedKey === key
          return (
            <button
              key={item.id}
              type="button"
              className={`plugins-nav__item${active ? ' is-active' : ''}`}
              data-sidebar-plugin-key={key}
              aria-label={`打开 ${item.label}`}
              aria-current={active ? 'page' : undefined}
              onClick={() => {
                onSelect(key)
              }}
            >
              <span className="plugins-nav__icon plugins-nav__icon--user" aria-hidden="true">
                <Puzzle size={14} />
              </span>
              <span className="plugins-nav__label">{item.label}</span>
            </button>
          )
        })}
      </div>
    </section>
  )
}

/** 左侧插件列表导航面板：展示内置插件与已安装用户扩展，点击直达对应配置或详情页。 */
export function PluginSidebar() {
  const workspace = useOptionalPluginWorkspace()
  const fallbackRuntime = useRuntimePlugins({ enabled: workspace === null })
  const runtime = workspace?.runtime ?? fallbackRuntime
  const acp = useOptionalAcp()
  const contributed = usePluginSettings().filter(item => !BUILTIN_SETTINGS_IDS.has(item.id))

  const selectedKey = workspace?.selectedKey ?? null
  const openPlugin = (key: string | null) => {
    workspace?.openPlugin(key)
  }

  const userExtensions = runtime.plugins.filter(item => item.source === 'user')
  const totalCount = PLUGIN_CONFIGURATIONS.length + 2 + userExtensions.length
  const busy = runtime.busy !== null

  return (
    <nav className="plugins-navigation" aria-label="插件列表">
      <div className="project-section-heading plugins-nav__header">
        <h2>插件</h2>
        <div>
          <button
            className="icon-button"
            type="button"
            aria-label="刷新插件列表"
            title="刷新插件列表"
            disabled={busy || runtime.loading}
            onClick={() => {
              void runtime.load()
            }}
          >
            <RefreshCw
              size={14}
              className={runtime.loading ? 'spin' : undefined}
              aria-hidden="true"
            />
          </button>
          <button
            className="icon-button"
            type="button"
            aria-label="安装本地插件"
            title="添加插件"
            disabled={busy}
            onClick={() => {
              workspace?.requestInstall()
            }}
          >
            <Plus size={15} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="plugins-nav__list">
        <button
          type="button"
          className={`plugins-nav__item plugins-nav__item--overview${selectedKey === null ? ' is-active' : ''}`}
          data-sidebar-plugin-key="all"
          aria-current={selectedKey === null ? 'page' : undefined}
          onClick={() => {
            openPlugin(null)
          }}
        >
          <span className="plugins-nav__icon plugins-nav__icon--overview" aria-hidden="true">
            <LayoutGrid size={14} />
          </span>
          <span className="plugins-nav__label">全部插件</span>
          <span className="plugins-nav__count">{totalCount}</span>
        </button>

        <BuiltinPluginNavSection
          selectedKey={selectedKey}
          acpEnabled={acp?.enabled ?? true}
          onSelect={openPlugin}
        />

        <InstalledPluginNavSection
          extensions={userExtensions}
          loading={runtime.loading}
          selectedKey={selectedKey}
          onSelect={openPlugin}
        />

        <ExtraSettingsNavSection
          contributed={contributed}
          selectedKey={selectedKey}
          onSelect={openPlugin}
        />
      </div>
    </nav>
  )
}
