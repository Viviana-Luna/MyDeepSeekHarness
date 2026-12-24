/**
 * 通用设置页：配置新会话默认的 Agent 预设与权限，以及界面配色、运行时语言和繁忙时 Enter 行为。
 * 运行在 renderer；主机设置通过 `mutate` 写入后台，外观配色直接同步至桌面设置 Store，不持有外部资源。
 */
import { Modal } from 'antd'
import { AlertTriangle } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import type {
  DesktopCloseBehavior,
  DesktopColorScheme,
  DesktopMarkdownDefaultView,
  DesktopOsNotificationMode,
} from '../../../../shared/appearance.ts'
import { permissionPresetLabel } from '../../domain/session-controls.ts'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../hooks/useWorkspace.ts'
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
import { AppUpdatesSettingsSection } from '../updates/AppUpdatesSettingsSection.tsx'
import { ColorSchemeSelector } from './ColorSchemeSelector.tsx'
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

function permissionLabel(value: string): string {
  return permissionPresetLabel(value, value)
}

function parseCloseBehaviorValue(value: string): DesktopCloseBehavior {
  if (value === 'tray') return 'tray'
  if (value === 'quit') return 'quit'
  return 'ask'
}

function FullAccessConfirmModal({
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

function SessionDefaultsSection({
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
              label: permissionLabel(value),
            }))}
            onChange={onSelectPermission}
          />
        </SettingRow>
      )}
    </SettingsSection>
  )
}

function NotificationsSettingsSection({
  settings,
  onUpdate,
}: {
  readonly settings:
    | {
        readonly notificationsEnabled?: boolean
        readonly notifyOnApproval?: boolean
        readonly notifyOnComplete?: boolean
        readonly osNotificationMode?: DesktopOsNotificationMode
      }
    | null
    | undefined
  onUpdate(patch: {
    notificationsEnabled?: boolean
    notifyOnApproval?: boolean
    notifyOnComplete?: boolean
    osNotificationMode?: DesktopOsNotificationMode
  }): void
}) {
  const notificationsEnabled = settings?.notificationsEnabled ?? true
  const notifyOnApproval = settings?.notifyOnApproval ?? true
  const notifyOnComplete = settings?.notifyOnComplete ?? true
  const osNotificationMode = settings?.osNotificationMode ?? 'background'
  return (
    <SettingsSection
      title="通知与提醒"
      description="后台会话等待提权审批、人工确认或回复完成时，按当前焦点自动选择应用内浮层或系统原生通知。"
    >
      <SettingRow
        title="启用消息与审批提醒"
        description="总开关关闭后，不再弹出应用内浮层或系统通知，但仍可在项目选择器中查看实时状态。"
      >
        <SettingsSwitch
          aria-label="启用消息与审批提醒"
          checked={notificationsEnabled}
          onChange={enabled => onUpdate({ notificationsEnabled: enabled })}
        />
      </SettingRow>
      <SettingRow
        title="待提权与人工确认提醒"
        description="后台原生或 ACP 会话请求命令提权或人工确认时立即提醒，并支持在浮层中快捷允许或拒绝。"
      >
        <SettingsSwitch
          aria-label="待提权与人工确认提醒"
          checked={notifyOnApproval}
          disabled={!notificationsEnabled}
          onChange={enabled => onUpdate({ notifyOnApproval: enabled })}
        />
      </SettingRow>
      <SettingRow
        title="后台回复完成与出错提醒"
        description="切到其他项目或会话时，后台会话生成完毕或运行出错后发送一条不打扰的完成提醒。"
      >
        <SettingsSwitch
          aria-label="后台回复完成与出错提醒"
          checked={notifyOnComplete}
          disabled={!notificationsEnabled}
          onChange={enabled => onUpdate({ notifyOnComplete: enabled })}
        />
      </SettingRow>
      <SettingRow
        title="操作系统原生通知"
        description="控制何时通过系统通知中心提醒；点击系统通知会直接拉起窗口并定位到对应项目与会话。"
      >
        <SettingsSelect
          label="操作系统原生通知"
          value={osNotificationMode}
          disabled={!notificationsEnabled}
          options={[
            { value: 'background', label: '仅在应用后台时' },
            { value: 'always', label: '始终发送' },
            { value: 'off', label: '关闭系统通知' },
          ]}
          onChange={value => {
            const next: DesktopOsNotificationMode =
              value === 'always' || value === 'off' ? value : 'background'
            onUpdate({ osNotificationMode: next })
          }}
        />
      </SettingRow>
    </SettingsSection>
  )
}

function InterfaceInputSection({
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
            onSelectCloseBehavior(parseCloseBehaviorValue(value))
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

function extractPresetMapKeys(source: unknown): readonly string[] {
  if (typeof source !== 'object' || source === null || Array.isArray(source)) return []
  return Object.keys(source).filter(key => key !== 'custom')
}

function resolvePermissionOptions(
  permission: HostSettingsNamespace | undefined,
  catalog: readonly { readonly value: string; readonly selectable: boolean }[] | null,
  current: string | undefined,
): readonly string[] {
  if (permission === undefined) return []
  const fromSchema = enumStringsAtField(permission.schema, 'defaultPreset')
  const fromPresets = [
    ...extractPresetMapKeys(permission.value.presets),
    ...extractPresetMapKeys(permission.base?.presets),
  ]
  const fromCatalog =
    catalog === null
      ? []
      : catalog
          .filter(item => item.selectable && item.value !== 'auto' && item.value !== 'auto-review')
          .map(item => item.value)
  return [
    ...new Set([
      ...fromSchema,
      ...fromPresets,
      ...fromCatalog,
      ...(current === undefined ? [] : [current]),
    ]),
  ]
}

function extractDefaultPresetValue(
  permission: HostSettingsNamespace | undefined,
): string | undefined {
  if (typeof permission?.value.defaultPreset === 'string') return permission.value.defaultPreset
  if (typeof permission?.base?.defaultPreset === 'string') return permission.base.defaultPreset
  return undefined
}

function useResolvedPermissionSettings(permission: HostSettingsNamespace | undefined) {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const requestedRef = useRef(false)
  const rawCurrent = extractDefaultPresetValue(permission)
  // 校验本地是否已有可用选项时不得把 rawCurrent 自身计入，否则会永远阻断默认权限目录的按需拉取。
  const localOptions = resolvePermissionOptions(permission, null, undefined)

  useEffect(() => {
    if (
      permission === undefined ||
      requestedRef.current ||
      (localOptions.length > 0 && rawCurrent !== undefined) ||
      snapshot.permissionCatalog !== null ||
      snapshot.permissionCatalogError !== null ||
      snapshot.loadingPermissionCatalog
    ) {
      return
    }
    requestedRef.current = true
    void store.loadPermissionCatalog()
  }, [
    localOptions.length,
    permission,
    rawCurrent,
    snapshot.loadingPermissionCatalog,
    snapshot.permissionCatalog,
    snapshot.permissionCatalogError,
    store,
  ])

  const options = resolvePermissionOptions(permission, snapshot.permissionCatalog, rawCurrent)
  const fallback = options.includes('workspace-write') ? 'workspace-write' : options[0]
  return { current: rawCurrent ?? fallback, options }
}

/** 渲染「通用设置」页，分为「新会话默认」与「界面与输入」两个分组卡片。 */
export function GeneralSettings({ document, presetRoster, saving, mutate }: GeneralSettingsProps) {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const [pendingDanger, setPendingDanger] = useState(false)
  const writable = document?.writable === true
  const hostDisabled = !writable || saving !== null
  const permission = namespaceOf(document, 'permission', 'permissionPresets')
  const { current: permissionCurrent, options: permissionOptions } =
    useResolvedPermissionSettings(permission)
  const presetNamespace = namespaceOf(document, 'agent-presets')
  const configuredPreset = presetNamespace?.value.selectedDefault ?? presetNamespace?.value.default
  const presetCurrent =
    typeof configuredPreset === 'string'
      ? configuredPreset
      : presetRoster?.presets.find(item => item.isDefault)?.id
  const healthyPresets = presetRoster?.presets.filter(item => item.broken === undefined) ?? []
  const localeNamespace = namespaceOf(document, 'locale')
  const locale = preferenceOf(document, 'locale', 'preference')
  const conversationNamespace = namespaceOf(document, 'ui-conversation')
  const storedBusyEnter = preferenceOf(document, 'ui-conversation', 'busyEnter')
  const busyEnter =
    storedBusyEnter === 'queue' || storedBusyEnter === 'steer'
      ? storedBusyEnter
      : snapshot.busyEnter
  const hasSessionDefaults = healthyPresets.length > 0 || permission !== undefined

  const choosePermission = (value: string) => {
    if (value === 'danger-full-access') {
      setPendingDanger(true)
      return
    }
    if (permission === undefined) return
    void mutate(permission.ns, [{ op: 'set', path: ['defaultPreset'], value }], 'permission')
  }

  const confirmFullAccess = () => {
    setPendingDanger(false)
    if (permission === undefined) return
    void mutate(
      permission.ns,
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

      {hasSessionDefaults && (
        <SessionDefaultsSection
          healthyPresets={healthyPresets}
          presetNamespace={presetNamespace}
          presetCurrent={presetCurrent}
          permission={permission}
          permissionCurrent={permissionCurrent}
          permissionOptions={permissionOptions}
          disabled={hostDisabled}
          onSelectPreset={value => {
            if (presetNamespace === undefined) return
            void mutate(
              presetNamespace.ns,
              [{ op: 'set', path: ['selectedDefault'], value }],
              'agent-preset',
            )
          }}
          onSelectPermission={choosePermission}
        />
      )}

      <InterfaceInputSection
        colorScheme={snapshot.settings?.colorScheme}
        editorAutoSave={snapshot.settings?.editorAutoSave ?? true}
        editorMarkdownDefaultView={snapshot.settings?.editorMarkdownDefaultView ?? 'preview'}
        closeBehavior={snapshot.settings?.closeBehavior ?? 'ask'}
        localeNamespace={localeNamespace}
        locale={locale}
        conversationNamespace={conversationNamespace}
        busyEnter={busyEnter}
        disabled={hostDisabled}
        onSelectColorScheme={scheme => {
          void store.updateSettings({ colorScheme: scheme })
        }}
        onToggleEditorAutoSave={enabled => {
          void store.updateSettings({ editorAutoSave: enabled })
        }}
        onSelectMarkdownDefaultView={view => {
          void store.updateSettings({ editorMarkdownDefaultView: view })
        }}
        onSelectCloseBehavior={behavior => {
          void store.updateSettings({ closeBehavior: behavior })
        }}
        onSelectLocale={value => {
          if (localeNamespace === undefined) return
          void mutate(
            localeNamespace.ns,
            value === 'auto'
              ? [{ op: 'unset', path: ['preference'] }]
              : [{ op: 'set', path: ['preference'], value }],
            'locale',
          )
        }}
        onSelectBusyEnter={value => {
          if (conversationNamespace === undefined) return
          void mutate(
            conversationNamespace.ns,
            [{ op: 'set', path: ['busyEnter'], value }],
            'busy-enter',
          )
        }}
      />

      <NotificationsSettingsSection
        settings={snapshot.settings}
        onUpdate={patch => {
          void store.updateSettings(patch)
        }}
      />

      <AppUpdatesSettingsSection />

      <FullAccessConfirmModal
        open={pendingDanger}
        writable={writable}
        saving={saving === 'permission'}
        onCancel={() => {
          setPendingDanger(false)
        }}
        onConfirm={confirmFullAccess}
      />
    </div>
  )
}
