/**
 * 通用设置页：在 renderer 管理新会话默认预设与权限、界面配色、编辑器行为、关闭窗口策略、
 * 运行核心语言、繁忙时 Enter 键行为，并整合桌面通知与应用更新区块。
 * 运行时偏好经 `mutate` 写入后台，桌面偏好直写工作台 Store，不持有长期订阅资源。
 */
import { Modal } from 'antd'
import { AlertTriangle } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import type {
  DesktopCloseBehavior,
  DesktopColorScheme,
  DesktopMarkdownDefaultView,
} from '../../../../shared/appearance.ts'
import { permissionPresetLabel } from '../../domain/session-controls.ts'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { AppUpdatesSettingsSection } from '../updates/AppUpdatesSettingsSection.tsx'
import { ColorSchemeSelector } from './ColorSchemeSelector.tsx'
import { NotificationsSettingsSection } from './NotificationsSettingsSection.tsx'
import {
  enumStringsAtField,
  namespaceOf,
  preferenceOf,
  type AgentPresetEntry,
  type AgentPresetRoster,
  type HostSettingsDocument,
  type HostSettingsNamespace,
  type HostSettingsPathOperation,
} from './settings-model.ts'
import {
  CapabilityNotice,
  SettingRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from './SettingsPrimitives.tsx'
import './general-presets.css'

interface GeneralSettingsProps {
  readonly document: HostSettingsDocument | null
  readonly presetRoster: AgentPresetRoster | null
  readonly saving: string | null
  mutate(
    namespace: string,
    operations: readonly HostSettingsPathOperation[],
    label?: string,
  ): Promise<boolean>
}

interface CatalogPermissionEntry {
  readonly value: string
  readonly selectable: boolean
}

function toCloseBehavior(value: string): DesktopCloseBehavior {
  if (value === 'tray') return 'tray'
  if (value === 'quit') return 'quit'
  return 'ask'
}

function readPresetMapKeys(source: unknown): readonly string[] {
  if (typeof source !== 'object' || source === null || Array.isArray(source)) return []
  return Object.keys(source).filter(key => key !== 'custom')
}

function readConfiguredDefaultPreset(
  permission: HostSettingsNamespace | undefined,
): string | undefined {
  if (typeof permission?.value.defaultPreset === 'string') return permission.value.defaultPreset
  if (typeof permission?.base?.defaultPreset === 'string') return permission.base.defaultPreset
  return undefined
}

function collectPermissionOptions(options: {
  readonly permission: HostSettingsNamespace | undefined
  readonly catalog: readonly CatalogPermissionEntry[] | null
  readonly current: string | undefined
}): readonly string[] {
  const { permission, catalog, current } = options
  if (permission === undefined) return []

  const ordered = new Set<string>()
  for (const item of enumStringsAtField(permission.schema, 'defaultPreset')) ordered.add(item)
  for (const item of readPresetMapKeys(permission.value.presets)) ordered.add(item)
  for (const item of readPresetMapKeys(permission.base?.presets)) ordered.add(item)
  if (catalog !== null) {
    for (const item of catalog) {
      if (item.selectable && item.value !== 'auto' && item.value !== 'auto-review') {
        ordered.add(item.value)
      }
    }
  }
  if (current !== undefined) ordered.add(current)
  return [...ordered]
}

function usePermissionDefaults(permission: HostSettingsNamespace | undefined) {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const fetchedRef = useRef(false)
  const rawCurrent = readConfiguredDefaultPreset(permission)
  // 判断本地是否已有可选列表时排除 rawCurrent 本身，确保仅有当前值时仍按需拉取完整权限目录。
  const localOnly = collectPermissionOptions({
    permission,
    catalog: null,
    current: undefined,
  })

  useEffect(() => {
    const needsCatalog =
      permission !== undefined &&
      !fetchedRef.current &&
      (localOnly.length === 0 || rawCurrent === undefined) &&
      snapshot.permissionCatalog === null &&
      snapshot.permissionCatalogError === null &&
      !snapshot.loadingPermissionCatalog
    if (!needsCatalog) return
    fetchedRef.current = true
    void store.loadPermissionCatalog()
  }, [
    localOnly.length,
    permission,
    rawCurrent,
    snapshot.loadingPermissionCatalog,
    snapshot.permissionCatalog,
    snapshot.permissionCatalogError,
    store,
  ])

  const options = collectPermissionOptions({
    permission,
    catalog: snapshot.permissionCatalog,
    current: rawCurrent,
  })
  const fallback = options.includes('workspace-write') ? 'workspace-write' : options[0]
  return { current: rawCurrent ?? fallback, options }
}

function DangerFullAccessModal({
  open,
  writable,
  saving,
  onCancel,
  onConfirm,
}: {
  readonly open: boolean
  readonly writable: boolean
  readonly saving: boolean
  onCancel(): void
  onConfirm(): void
}) {
  return (
    <Modal
      open={open}
      centered
      destroyOnHidden
      width="min(440px, calc(100vw - 32px))"
      classNames={{
        container: 'mydsh-glass-dialog',
        mask: 'mydsh-glass-mask',
      }}
      focusable={{ trap: true, focusTriggerAfterClose: true }}
      title={
        <span className="gp-modal-danger-title">
          <AlertTriangle size={18} aria-hidden="true" />
          <span>允许新会话使用完全权限？</span>
        </span>
      }
      okText="确认使用完全权限"
      cancelText="取消"
      okButtonProps={{ danger: true, disabled: !writable || saving }}
      cancelButtonProps={{ disabled: saving }}
      confirmLoading={saving}
      closable={!saving}
      keyboard={!saving}
      mask={{ closable: !saving }}
      onCancel={() => {
        if (!saving) onCancel()
      }}
      onOk={onConfirm}
    >
      <div className="gp-danger-modal-body">
        <p>
          启用后，随后新建的会话将跳过文件沙箱与人工审批，可直接修改文件、执行命令并访问工作区外的内容。
        </p>
        <div className="gp-danger-modal-callout" role="note">
          只有在你完全信任当前项目内容与模型行为时，才建议将其设为默认权限。
        </div>
      </div>
    </Modal>
  )
}

function SessionDefaultsCard({
  healthyPresets,
  presetNamespace,
  presetCurrent,
  permission,
  permissionCurrent,
  permissionOptions,
  disabled,
  onSelectPreset,
  onSelectPermission,
}: {
  readonly healthyPresets: readonly AgentPresetEntry[]
  readonly presetNamespace: HostSettingsNamespace | undefined
  readonly presetCurrent: string | undefined
  readonly permission: HostSettingsNamespace | undefined
  readonly permissionCurrent: string | undefined
  readonly permissionOptions: readonly string[]
  readonly disabled: boolean
  onSelectPreset(value: string): void
  onSelectPermission(value: string): void
}) {
  return (
    <SettingsSection title="新会话默认" description="仅应用于随后新建的会话，不影响已开始的对话。">
      {healthyPresets.length > 0 && (
        <SettingRow
          title="Agent 预设"
          description="只对随后新建的会话生效；当前会话保持开始时的组装。"
        >
          <SettingsSelect
            label="默认 Agent 预设"
            value={presetCurrent ?? ''}
            disabled={disabled || presetNamespace === undefined}
            placeholder="选择默认预设"
            options={healthyPresets.map(preset => ({
              value: preset.id,
              label: preset.name ?? preset.id,
            }))}
            onChange={onSelectPreset}
          />
        </SettingRow>
      )}

      {permission !== undefined && (
        <SettingRow title="默认权限" description="选择新会话的默认文件沙箱与审批策略。">
          <SettingsSelect
            label="默认权限"
            value={permissionCurrent ?? ''}
            disabled={disabled}
            placeholder="请选择权限"
            options={permissionOptions.map(value => ({
              value,
              label: permissionPresetLabel(value, value),
            }))}
            onChange={onSelectPermission}
          />
        </SettingRow>
      )}
    </SettingsSection>
  )
}

function InterfaceAndInputCard({
  colorScheme,
  editorAutoSave,
  editorMarkdownDefaultView,
  closeBehavior,
  localeNamespace,
  locale,
  conversationNamespace,
  busyEnter,
  disabled,
  onSelectColorScheme,
  onToggleEditorAutoSave,
  onSelectMarkdownDefaultView,
  onSelectCloseBehavior,
  onSelectLocale,
  onSelectBusyEnter,
}: {
  readonly colorScheme: DesktopColorScheme | undefined
  readonly editorAutoSave: boolean
  readonly editorMarkdownDefaultView: DesktopMarkdownDefaultView
  readonly closeBehavior: DesktopCloseBehavior
  readonly localeNamespace: HostSettingsNamespace | undefined
  readonly locale: string | undefined
  readonly conversationNamespace: HostSettingsNamespace | undefined
  readonly busyEnter: 'queue' | 'steer'
  readonly disabled: boolean
  onSelectColorScheme(scheme: DesktopColorScheme): void
  onToggleEditorAutoSave(enabled: boolean): void
  onSelectMarkdownDefaultView(view: DesktopMarkdownDefaultView): void
  onSelectCloseBehavior(behavior: DesktopCloseBehavior): void
  onSelectLocale(value: string): void
  onSelectBusyEnter(value: string): void
}) {
  return (
    <SettingsSection
      title="界面与输入"
      description="调整全局外观配色、文件编辑与预览、运行核心语言与消息发送交互。"
    >
      <SettingRow
        title="外观配色"
        description="同时用于启动页与工作台。字体、字号与主题色可在“外观”分类中继续调整。"
        layout="vertical"
      >
        <ColorSchemeSelector current={colorScheme} onSelect={onSelectColorScheme} />
      </SettingRow>

      <SettingRow
        title="自动保存文件"
        description="在内置编辑器停顿输入 1 秒后自动保存，切出标签或窗口失焦时立即保存；遇磁盘冲突自动暂停保护。"
      >
        <SettingsSwitch
          aria-label="自动保存文件"
          checked={editorAutoSave}
          onChange={onToggleEditorAutoSave}
        />
      </SettingRow>

      <SettingRow
        title="Markdown 默认视图"
        description="打开 Markdown 文档时的默认展示方式，仍可在文件底栏随时切换预览、分屏或源码。"
      >
        <SettingsSelect
          label="Markdown 默认视图"
          value={editorMarkdownDefaultView}
          options={[
            { value: 'preview', label: '预览' },
            { value: 'source', label: '源码' },
          ]}
          onChange={value => {
            onSelectMarkdownDefaultView(value === 'source' ? 'source' : 'preview')
          }}
        />
      </SettingRow>

      <SettingRow
        title="关闭窗口时"
        description="点击左上角菜单「关闭窗口」或按下关闭窗口快捷键时的默认动作；托盘菜单仍可直接退出应用。"
      >
        <SettingsSelect
          label="关闭窗口时"
          value={closeBehavior}
          options={[
            { value: 'ask', label: '每次询问' },
            { value: 'tray', label: '最小化到系统托盘' },
            { value: 'quit', label: '退出整个应用' },
          ]}
          onChange={value => {
            onSelectCloseBehavior(toCloseBehavior(value))
          }}
        />
      </SettingRow>

      {localeNamespace !== undefined && (
        <SettingRow
          title="运行时语言"
          description="设置运行核心的语言偏好；MyDSH 界面保持简体中文。"
        >
          <SettingsSelect
            label="运行时语言"
            value={locale ?? 'auto'}
            disabled={disabled}
            options={[
              { value: 'auto', label: '自动' },
              { value: 'zh', label: '简体中文' },
              { value: 'en', label: 'English' },
            ]}
            onChange={onSelectLocale}
          />
        </SettingRow>
      )}

      {conversationNamespace !== undefined && (
        <SettingRow
          title="繁忙时 Enter 键行为"
          description="仅在智能体运行时生效；Cmd/Ctrl + Enter 使用另一种行为。"
        >
          <SettingsSelect
            label="繁忙时 Enter 键行为"
            value={busyEnter}
            disabled={disabled}
            options={[
              { value: 'queue', label: '排队发送' },
              { value: 'steer', label: '插话发送' },
            ]}
            onChange={onSelectBusyEnter}
          />
        </SettingRow>
      )}
    </SettingsSection>
  )
}

/** 渲染「通用设置」分类页，涵盖新会话默认、界面与输入、桌面通知和应用更新。 */
export function GeneralSettings({ document, presetRoster, saving, mutate }: GeneralSettingsProps) {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const [confirmingFullAccess, setConfirmingFullAccess] = useState(false)

  const writable = document?.writable === true
  const hostDisabled = !writable || saving !== null
  const permissionNs = namespaceOf(document, 'permission', 'permissionPresets')
  const permissionDefaults = usePermissionDefaults(permissionNs)

  const presetNs = namespaceOf(document, 'agent-presets')
  const configuredPreset = presetNs?.value.selectedDefault ?? presetNs?.value.default
  const currentPreset =
    typeof configuredPreset === 'string'
      ? configuredPreset
      : presetRoster?.presets.find(entry => entry.isDefault)?.id
  const healthyPresets = presetRoster?.presets.filter(entry => entry.broken === undefined) ?? []

  const localeNs = namespaceOf(document, 'locale')
  const localeValue = preferenceOf(document, 'locale', 'preference')
  const conversationNs = namespaceOf(document, 'ui-conversation')
  const storedBusyEnter = preferenceOf(document, 'ui-conversation', 'busyEnter')
  const busyEnter =
    storedBusyEnter === 'queue' || storedBusyEnter === 'steer'
      ? storedBusyEnter
      : snapshot.busyEnter

  const showSessionDefaults = healthyPresets.length > 0 || permissionNs !== undefined

  const handlePermissionSelect = (value: string) => {
    if (value === 'danger-full-access') {
      setConfirmingFullAccess(true)
      return
    }
    if (permissionNs === undefined) return
    void mutate(permissionNs.ns, [{ op: 'set', path: ['defaultPreset'], value }], 'permission')
  }

  const handleConfirmFullAccess = () => {
    setConfirmingFullAccess(false)
    if (permissionNs === undefined) return
    void mutate(
      permissionNs.ns,
      [{ op: 'set', path: ['defaultPreset'], value: 'danger-full-access' }],
      'permission',
    )
  }

  return (
    <div className="settings-page" aria-labelledby="settings-general-title">
      <header className="settings-page__heading">
        <h2 id="settings-general-title">通用设置</h2>
        <p>配置新会话的默认预设、权限、界面配色与输入偏好。</p>
      </header>

      {document === null && (
        <CapabilityNotice title="运行时设置暂不可用" tone="warning">
          运行核心就绪后即可读取和保存偏好；桌面配色仍可在下方使用。
        </CapabilityNotice>
      )}

      {showSessionDefaults && (
        <SessionDefaultsCard
          healthyPresets={healthyPresets}
          presetNamespace={presetNs}
          presetCurrent={currentPreset}
          permission={permissionNs}
          permissionCurrent={permissionDefaults.current}
          permissionOptions={permissionDefaults.options}
          disabled={hostDisabled}
          onSelectPreset={value => {
            if (presetNs === undefined) return
            void mutate(
              presetNs.ns,
              [{ op: 'set', path: ['selectedDefault'], value }],
              'agent-preset',
            )
          }}
          onSelectPermission={handlePermissionSelect}
        />
      )}

      <InterfaceAndInputCard
        colorScheme={snapshot.settings?.colorScheme}
        editorAutoSave={snapshot.settings?.editorAutoSave ?? true}
        editorMarkdownDefaultView={snapshot.settings?.editorMarkdownDefaultView ?? 'preview'}
        closeBehavior={snapshot.settings?.closeBehavior ?? 'ask'}
        localeNamespace={localeNs}
        locale={localeValue}
        conversationNamespace={conversationNs}
        busyEnter={busyEnter}
        disabled={hostDisabled}
        onSelectColorScheme={colorScheme => {
          void store.updateSettings({ colorScheme })
        }}
        onToggleEditorAutoSave={editorAutoSave => {
          void store.updateSettings({ editorAutoSave })
        }}
        onSelectMarkdownDefaultView={editorMarkdownDefaultView => {
          void store.updateSettings({ editorMarkdownDefaultView })
        }}
        onSelectCloseBehavior={closeBehavior => {
          void store.updateSettings({ closeBehavior })
        }}
        onSelectLocale={value => {
          if (localeNs === undefined) return
          const ops: HostSettingsPathOperation[] =
            value === 'auto'
              ? [{ op: 'unset', path: ['preference'] }]
              : [{ op: 'set', path: ['preference'], value }]
          void mutate(localeNs.ns, ops, 'locale')
        }}
        onSelectBusyEnter={value => {
          if (conversationNs === undefined) return
          void mutate(conversationNs.ns, [{ op: 'set', path: ['busyEnter'], value }], 'busy-enter')
        }}
      />

      <NotificationsSettingsSection
        settings={snapshot.settings}
        onUpdate={patch => store.updateSettings(patch)}
      />

      <AppUpdatesSettingsSection />

      <DangerFullAccessModal
        open={confirmingFullAccess}
        writable={writable}
        saving={saving === 'permission'}
        onCancel={() => {
          setConfirmingFullAccess(false)
        }}
        onConfirm={handleConfirmFullAccess}
      />
    </div>
  )
}
