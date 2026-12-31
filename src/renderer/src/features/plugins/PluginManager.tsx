/**
 * 插件管理中心主区协调器：统一承接「插件 / Skills / MCP 服务」三个一级分区，
 * 在插件分区下复用内置插件配置页、用户本地插件安装/启停/卸载流程，并保持焦点回落与无障碍提示。
 * 运行在 renderer；仅通过受限主进程桥接与 `PluginWorkspaceProvider` 协作，不直接访问本机文件系统。
 */
import { ArrowLeft, Plus, RefreshCw } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { MydshPluginInfo } from '../../../../shared/plugins.ts'
import type { SettingsContribution, SettingsPageProps } from '../../plugins/registry.ts'
import { usePluginSettings } from '../../plugins/react.tsx'
import { getDesktopBridge } from '../../services/desktop.ts'
import { SettingsButton } from '../settings/SettingsPrimitives.tsx'
import { McpManagerSection } from './McpManagerSection.tsx'
import { BUILTIN_SETTINGS_IDS } from './plugin-catalog.ts'
import {
  PluginActionModals,
  PluginDetailSection,
  resolvePluginDetailMeta,
} from './PluginDetailSection.tsx'
import { PluginOverviewSection, type PluginOverviewFilter } from './PluginOverviewSection.tsx'
import { useOptionalPluginWorkspace } from './PluginWorkspaceProvider.tsx'
import { SkillsManagerSection } from './SkillsManagerSection.tsx'
import { useRuntimePlugins, type RuntimePluginsHandle } from './useRuntimePlugins.ts'
import '../settings/settings.css'
import './plugins.css'

function PluginsSectionView({
  standalone,
  selected,
  settings,
  runtime,
  contributed,
  search,
  filter,
  modalActive,
  onSelect,
  onSearchChange,
  onFilterChange,
  onRefresh,
  onOpenAdd,
  onRequestRemove,
}: {
  readonly standalone: boolean
  readonly selected: string | null
  readonly settings: SettingsPageProps
  readonly runtime: RuntimePluginsHandle
  readonly contributed: readonly SettingsContribution[]
  readonly search: string
  readonly filter: PluginOverviewFilter
  readonly modalActive: boolean
  readonly onSelect: (key: string | null) => void
  readonly onSearchChange: (value: string) => void
  readonly onFilterChange: (value: PluginOverviewFilter) => void
  readonly onRefresh: () => void
  readonly onOpenAdd: () => void
  readonly onRequestRemove: (plugin: MydshPluginInfo) => void
}) {
  const detailMeta = resolvePluginDetailMeta(selected, runtime.plugins, contributed)
  const busy = runtime.busy !== null
  return (
    <>
      <header className="plugin-manager__header">
        <div>
          {selected && (
            <button
              className="plugin-manager__back"
              type="button"
              onClick={() => {
                onSelect(null)
              }}
            >
              <ArrowLeft size={15} aria-hidden="true" />
              所有插件
            </button>
          )}
          <h2>{selected ? (detailMeta.title ?? '插件详情') : '插件与能力扩展'}</h2>
          {!selected && <p>安装、启用和配置内置插件与受信任的本地扩展。</p>}
          {detailMeta.description !== undefined && <p>{detailMeta.description}</p>}
        </div>
        {!selected && (
          <div className="plugin-manager__actions">
            <SettingsButton
              variant="ghost"
              aria-label="刷新插件"
              title="刷新插件"
              disabled={busy || runtime.loading || settings.state.loading}
              icon={<RefreshCw size={15} className={runtime.loading ? 'spin' : undefined} />}
              onClick={onRefresh}
            />
            <SettingsButton
              variant="subtle"
              icon={<Plus size={14} aria-hidden="true" />}
              disabled={busy}
              onClick={onOpenAdd}
            >
              添加插件
            </SettingsButton>
          </div>
        )}
      </header>
      {!modalActive && runtime.error && (
        <p className="settings-inline-error" role="alert">
          {runtime.error}
        </p>
      )}
      {standalone && settings.state.error && (
        <p className="settings-inline-error" role="alert">
          {settings.state.error}
        </p>
      )}
      <span className="visually-hidden" role="status">
        {runtime.notice}
      </span>
      {selected ? (
        <PluginDetailSection
          selected={selected}
          settings={settings}
          runtime={runtime}
          contributed={contributed}
          onRequestRemove={onRequestRemove}
        />
      ) : (
        <PluginOverviewSection
          search={search}
          filter={filter}
          runtime={runtime}
          contributed={contributed}
          onSearchChange={onSearchChange}
          onFilterChange={onFilterChange}
          onSelect={onSelect}
        />
      )}
    </>
  )
}

/** 插件管理中心主区组件（支持独立页面模式与嵌入设置模式）。 */
export function PluginManager({
  standalone = false,
  ...settings
}: SettingsPageProps & { readonly standalone?: boolean }) {
  const workspace = useOptionalPluginWorkspace()
  const fallbackRuntime = useRuntimePlugins({ enabled: workspace === null })
  const runtime = workspace?.runtime ?? fallbackRuntime
  const contributed = usePluginSettings().filter(item => !BUILTIN_SETTINGS_IDS.has(item.id))
  const [localSelected, setLocalSelected] = useState<string | null>(null)
  const selected = workspace ? workspace.selectedKey : localSelected
  const setSelected = workspace ? workspace.setSelectedKey : setLocalSelected
  const activeSection = workspace?.activeSection ?? 'plugins'
  const [adding, setAdding] = useState(false)
  const [path, setPath] = useState('')
  const [picking, setPicking] = useState(false)
  const [pickerError, setPickerError] = useState<string | null>(null)
  const [removing, setRemoving] = useState<MydshPluginInfo | null>(null)
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<PluginOverviewFilter>('all')
  const page = useRef<HTMLElement>(null)
  const previousSelection = useRef<string | null>(null)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  useEffect(() => {
    if (!workspace?.pendingInstall) return
    workspace.consumeInstallRequest()
    runtime.clearError()
    setPickerError(null)
    setAdding(true)
  }, [runtime, workspace])

  useEffect(() => {
    if (activeSection !== 'plugins') return
    if (selected) {
      page.current?.scrollTo?.(0, 0)
      page.current?.querySelector<HTMLElement>('.plugin-manager__back')?.focus()
    } else if (previousSelection.current) {
      ;(
        Array.from(page.current?.querySelectorAll<HTMLElement>('[data-plugin-key]') ?? []).find(
          element => element.dataset.pluginKey === previousSelection.current,
        ) ?? page.current?.querySelector<HTMLElement>('[aria-label="搜索插件"]')
      )?.focus()
    }
    previousSelection.current = selected
  }, [activeSection, selected])

  const choosePluginFolder = async () => {
    setPicking(true)
    setPickerError(null)
    try {
      const value = await getDesktopBridge().host.call('mydshPlugins.chooseDirectory', {})
      if (mounted.current && typeof value === 'string') setPath(value)
    } catch (error) {
      if (mounted.current) {
        setPickerError(error instanceof Error ? error.message : '无法选择插件文件夹')
      }
    } finally {
      if (mounted.current) setPicking(false)
    }
  }

  return (
    <section
      ref={page}
      className={`plugin-manager${standalone ? ' plugin-manager--standalone' : ''}`}
      aria-label="插件管理页面"
    >
      <div className="plugin-manager__body">
        {activeSection === 'skills' && (
          <SkillsManagerSection projectCwd={workspace?.activeProjectCwd ?? null} />
        )}
        {activeSection === 'mcp' && <McpManagerSection />}
        {activeSection === 'plugins' && (
          <PluginsSectionView
            standalone={standalone}
            selected={selected}
            settings={settings}
            runtime={runtime}
            contributed={contributed}
            search={search}
            filter={filter}
            modalActive={adding || removing !== null}
            onSelect={setSelected}
            onSearchChange={setSearch}
            onFilterChange={setFilter}
            onRefresh={() => {
              void runtime.load()
              void settings.load()
            }}
            onOpenAdd={() => {
              runtime.clearError()
              setPickerError(null)
              setAdding(true)
            }}
            onRequestRemove={setRemoving}
          />
        )}
      </div>
      <PluginActionModals
        adding={adding}
        path={path}
        picking={picking}
        pickerError={pickerError}
        removing={removing}
        runtime={runtime}
        onPathChange={setPath}
        onChooseDirectory={() => {
          void choosePluginFolder()
        }}
        onCloseAdd={() => {
          setAdding(false)
        }}
        onInstall={() => {
          void runtime.operate('install', { path: path.trim() }).then(ok => {
            if (ok) {
              setAdding(false)
              setPath('')
            }
          })
        }}
        onCloseRemove={() => {
          setRemoving(null)
        }}
        onConfirmRemove={target => {
          void runtime.operate('uninstall', { id: target.id }).then(ok => {
            if (ok) {
              setRemoving(null)
              setSelected(null)
            }
          })
        }}
      />
    </section>
  )
}
