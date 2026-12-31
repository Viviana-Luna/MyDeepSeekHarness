/**
 * 插件模式左侧导航栏：提供「插件 / Skills / MCP 服务」三分区切换入口，
 * 在插件分区下列出全部内置插件、已安装本地扩展与扩展配置入口，与主区管理页实时同步。
 * 运行在 renderer；仅读取插件工作区与 ACP 状态，不直接修改运行时文件。
 */
import {
  BookOpen,
  Bot,
  LayoutGrid,
  LoaderCircle,
  Plug,
  Plus,
  Puzzle,
  RefreshCw,
  Sparkles,
} from 'lucide-react'
import type { MydshPluginInfo } from '../../../../shared/plugins.ts'
import { usePluginSettings } from '../../plugins/react.tsx'
import type { SettingsContribution } from '../../plugins/registry.ts'
import { IconButton } from '../../shared/ui/IconButton.tsx'
import { useOptionalAcp } from '../acp/AcpProvider.tsx'
import { PLUGIN_CONFIGURATIONS } from '../settings/PluginConfigurationFields.tsx'
import { SettingsTabs, type SettingsTabOption } from '../settings/SettingsPrimitives.tsx'
import { ACP_BUILTIN_PLUGIN } from './AcpPluginSettings.tsx'
import {
  BUILTIN_PLUGIN_ICONS,
  BUILTIN_SETTINGS_IDS,
  CHATGPT_BUILTIN_PLUGIN,
  formatPluginStatusLabel,
} from './plugin-catalog.ts'
import { useOptionalPluginWorkspace, type PluginCenterSection } from './PluginWorkspaceProvider.tsx'
import { useRuntimePlugins } from './useRuntimePlugins.ts'
import '../settings/settings.css'
import './plugins.css'

const PLUGIN_SECTION_OPTIONS: readonly SettingsTabOption<PluginCenterSection>[] = [
  {
    value: 'plugins',
    label: '插件',
    icon: <Puzzle size={13} aria-hidden="true" />,
    dataAttributes: { 'data-plugin-section': 'plugins' },
  },
  {
    value: 'skills',
    label: 'Skills',
    icon: <BookOpen size={13} aria-hidden="true" />,
    dataAttributes: { 'data-plugin-section': 'skills' },
  },
  {
    value: 'mcp',
    label: 'MCP 服务',
    icon: <Plug size={13} aria-hidden="true" />,
    dataAttributes: { 'data-plugin-section': 'mcp' },
  },
]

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

function SectionSummarySidebar({ activeSection }: { readonly activeSection: 'skills' | 'mcp' }) {
  if (activeSection === 'skills') {
    return (
      <div className="plugins-nav__note">
        <strong>Skills 技能说明</strong>
        <p>
          按「项目 .dsh → 项目 .agents → 用户 MyDSH → 用户 .agents →
          内置」优先级自动发现，停用开关立即对模型上下文与 / 菜单生效。
        </p>
      </div>
    )
  }
  return (
    <div className="plugins-nav__note">
      <strong>全通道 MCP 说明</strong>
      <p>
        在此配置的 stdio / HTTP / SSE 服务同时作用于 MyDSH 原生会话与兼容的外部 ACP 代理。敏感 Token
        与请求头自动分离托管至本机 credentials.yaml。
      </p>
    </div>
  )
}

/** 左侧插件中心导航面板：支持「插件 / Skills / MCP 服务」三分区切换及插件直达列表。 */
export function PluginSidebar() {
  const workspace = useOptionalPluginWorkspace()
  const fallbackRuntime = useRuntimePlugins({ enabled: workspace === null })
  const runtime = workspace?.runtime ?? fallbackRuntime
  const acp = useOptionalAcp()
  const contributed = usePluginSettings().filter(item => !BUILTIN_SETTINGS_IDS.has(item.id))

  const activeSection: PluginCenterSection = workspace?.activeSection ?? 'plugins'
  const selectedKey = workspace?.selectedKey ?? null
  const openPlugin = (key: string | null) => {
    workspace?.openPlugin(key)
  }
  const openSection = (section: PluginCenterSection) => {
    workspace?.openSection(section)
  }

  const userExtensions = runtime.plugins.filter(item => item.source === 'user')
  const totalCount = PLUGIN_CONFIGURATIONS.length + 2 + userExtensions.length
  const busy = runtime.busy !== null

  return (
    <nav className="plugins-navigation" aria-label="插件列表">
      <div className="project-section-heading plugins-nav__header">
        <h2>插件</h2>
        <div>
          <IconButton
            label="刷新插件列表"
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
          </IconButton>
          <IconButton
            label="安装本地插件"
            title="添加插件"
            disabled={busy}
            onClick={() => {
              workspace?.requestInstall()
            }}
          >
            <Plus size={15} aria-hidden="true" />
          </IconButton>
        </div>
      </div>

      <SettingsTabs<PluginCenterSection>
        aria-label="插件中心分区"
        fullWidth
        className="plugins-nav__sections"
        options={PLUGIN_SECTION_OPTIONS}
        value={activeSection}
        onValueChange={openSection}
      />

      <div className="plugins-nav__list">
        {activeSection === 'plugins' ? (
          <>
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
          </>
        ) : (
          <SectionSummarySidebar activeSection={activeSection} />
        )}
      </div>
    </nav>
  )
}
