/**
 * 设置中心「系统桌面操控」配置分区：运行在 renderer，呈现总开关、原生驱动与系统权限清单，
 * 以及窗口/显示器操控范围和逐步确认策略。所有系统调用均由父组件回调转交主进程桌面桥执行。
 */
import { Cpu, ExternalLink, Hand, Monitor, RefreshCw } from 'lucide-react'
import type { ReactNode } from 'react'
import {
  formatKillSwitchLabel,
  resolveKillSwitchShortcut,
  type AutomationPermissionStatus,
  type AutomationSettings as AutomationSettingsModel,
  type AutomationSettingsPatch,
} from '../../../../shared/automation.ts'
import {
  SettingRow,
  SettingsButton,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  StatusDot,
} from './SettingsPrimitives.tsx'

/** 系统桌面操控分区组件属性。 */
export interface ComputerUseSectionProps {
  readonly settings: AutomationSettingsModel['computerUse']
  readonly permissions: AutomationPermissionStatus
  readonly saving: boolean
  readonly refreshing: boolean
  onPatch(patch: AutomationSettingsPatch): void
  onRefreshPermissions(): void
  onOpenPermission(kind: 'accessibility' | 'screen-recording'): void
}

interface PermissionCheckRowModel {
  readonly key: string
  readonly label: string
  readonly icon: ReactNode
  readonly granted: boolean
  readonly dotState: 'positive' | 'warning' | 'neutral'
  readonly pillDataState: 'positive' | 'warning' | undefined
  readonly statusLabel: string
  readonly actionAriaLabel?: string
  readonly actionKind?: 'accessibility' | 'screen-recording'
}

function resolvePermissionFootnote(permissions: AutomationPermissionStatus): string {
  if (permissions.note !== undefined) return permissions.note
  // macOS 的 TCC 授权变更常需冷重启进程生效，Windows 则无独立录屏权限但受 UAC 提权隔离。
  if (permissions.platform === 'darwin') {
    return 'macOS 开启权限后若状态未刷新，请完全退出并重启 MyDSH 使授权生效。'
  }
  return 'Windows 无需单独授予屏幕录制权限；普通权限无法操控以管理员身份运行的窗口。'
}

function buildPermissionRows(permissions: AutomationPermissionStatus): PermissionCheckRowModel[] {
  const isMac = permissions.platform === 'darwin'
  return [
    {
      key: 'native',
      label: '原生驱动',
      icon: <Cpu size={14} aria-hidden="true" />,
      granted: permissions.nativeLoaded,
      dotState: permissions.nativeLoaded ? 'positive' : 'neutral',
      pillDataState: permissions.nativeLoaded ? 'positive' : undefined,
      statusLabel: permissions.nativeLoaded ? '已就绪' : '未加载',
    },
    {
      key: 'screen-recording',
      label: '屏幕录制',
      icon: <Monitor size={14} aria-hidden="true" />,
      granted: permissions.screenRecording,
      dotState: permissions.screenRecording ? 'positive' : 'warning',
      pillDataState: permissions.screenRecording ? 'positive' : 'warning',
      statusLabel: permissions.screenRecording ? '已授权' : '未授权',
      ...(isMac && !permissions.screenRecording
        ? {
            actionAriaLabel: '打开屏幕录制系统设置',
            actionKind: 'screen-recording' as const,
          }
        : {}),
    },
    {
      key: 'accessibility',
      label: '辅助功能',
      icon: <Hand size={14} aria-hidden="true" />,
      granted: permissions.accessibility,
      dotState: permissions.accessibility ? 'positive' : 'warning',
      pillDataState: permissions.accessibility ? 'positive' : 'warning',
      statusLabel: permissions.accessibility ? '已授权' : '未授权',
      ...(isMac && !permissions.accessibility
        ? {
            actionAriaLabel: '打开辅助功能系统设置',
            actionKind: 'accessibility' as const,
          }
        : {}),
    },
  ]
}

function PermissionChecklistPanel({
  permissions,
  refreshing,
  onRefreshPermissions,
  onOpenPermission,
}: {
  readonly permissions: AutomationPermissionStatus
  readonly refreshing: boolean
  onRefreshPermissions(): void
  onOpenPermission(kind: 'accessibility' | 'screen-recording'): void
}) {
  const rows = buildPermissionRows(permissions)
  const note = resolvePermissionFootnote(permissions)

  return (
    <div className="automation-block-row">
      <div className="automation-block-header">
        <div className="automation-block-header__copy">
          <div className="automation-block-header__title-row">
            <strong>系统权限</strong>
          </div>
          <small>检查桌面操控所需的原生驱动与系统授权状态。</small>
        </div>
        <SettingsButton
          variant="subtle"
          icon={
            <RefreshCw size={13} className={refreshing ? 'spin' : undefined} aria-hidden="true" />
          }
          disabled={refreshing}
          onClick={onRefreshPermissions}
        >
          刷新状态
        </SettingsButton>
      </div>

      <ul className="automation-permission-list" aria-label="系统权限状态清单">
        {rows.map(row => (
          <li key={row.key} className="automation-permission-item">
            <span className="automation-permission-item__name">
              {row.icon}
              <span>{row.label}</span>
            </span>
            <div className="automation-permission-item__state">
              <span className="automation-status-pill" data-state={row.pillDataState}>
                <StatusDot state={row.dotState} />
                <span>{row.statusLabel}</span>
              </span>
              {row.actionKind !== undefined && row.actionAriaLabel !== undefined && (
                <SettingsButton
                  variant="subtle"
                  aria-label={row.actionAriaLabel}
                  icon={<ExternalLink size={12} aria-hidden="true" />}
                  onClick={() => {
                    onOpenPermission(row.actionKind!)
                  }}
                >
                  打开系统设置
                </SettingsButton>
              )}
            </div>
          </li>
        ))}
      </ul>

      <p className="automation-permission-note">{note}</p>
    </div>
  )
}

/** 渲染系统桌面操控总开关、权限检查清单与操控范围及审批边界。 */
export function ComputerUseSection({
  settings,
  permissions,
  saving,
  refreshing,
  onPatch,
  onRefreshPermissions,
  onOpenPermission,
}: ComputerUseSectionProps) {
  const shortcutLabel = formatKillSwitchLabel(resolveKillSwitchShortcut(permissions.platform))

  return (
    <SettingsSection
      title="系统桌面操控"
      description={`允许 Agent 截屏、前置窗口并发送系统级鼠标与键盘操作。默认关闭，可随时按 ${shortcutLabel} 急停。`}
    >
      <SettingRow
        title="启用桌面操控"
        description="自动屏蔽钥匙串、密码管理器、系统授权框与 MyDSH 自身窗口。"
      >
        <SettingsSwitch
          aria-label="启用桌面操控"
          checked={settings.enabled}
          disabled={saving || !permissions.supported}
          onChange={enabled => {
            onPatch({ computerUse: { enabled } })
          }}
        />
      </SettingRow>

      <PermissionChecklistPanel
        permissions={permissions}
        refreshing={refreshing}
        onRefreshPermissions={onRefreshPermissions}
        onOpenPermission={onOpenPermission}
      />

      {settings.enabled && (
        <>
          <SettingRow
            title="操控范围"
            description="推荐限定在已授权的目标窗口内操作；完整显示器允许跨窗口操作整个屏幕。"
          >
            <SettingsSelect
              className="automation-scope-select"
              label="桌面操控范围"
              value={settings.scope}
              disabled={saving}
              options={[
                { value: 'window', label: '限定目标窗口（推荐）' },
                { value: 'display', label: '完整显示器' },
              ]}
              onChange={scope => {
                onPatch({
                  computerUse: { scope: scope === 'display' ? 'display' : 'window' },
                })
              }}
            />
          </SettingRow>

          <SettingRow
            title="每步操作单独确认"
            description="关闭时按目标应用会话级授权；开启后每次点击、输入与快捷键均需确认。"
          >
            <SettingsSwitch
              aria-label="每步操作单独确认"
              checked={settings.confirmEveryAction}
              disabled={saving}
              onChange={confirmEveryAction => {
                onPatch({ computerUse: { confirmEveryAction } })
              }}
            />
          </SettingRow>
        </>
      )}
    </SettingsSection>
  )
}
