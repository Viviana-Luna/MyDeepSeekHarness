/**
 * 通用设置页的通知与提醒区块：运行在 renderer。
 * 管理双通道提醒总开关、审批/完成通知分类、应用内液态玻璃通知停靠方位与系统原生通知策略，
 * 切换停靠方位后通过 `notifyInAppToast` 触发即时位置预览。
 */
import {
  DEFAULT_DESKTOP_TOAST_POSITION,
  DESKTOP_TOAST_POSITIONS,
  type DesktopOsNotificationMode,
  type DesktopToastPosition,
} from '../../../../shared/appearance.ts'
import { IN_APP_TOAST_POSITION_LABELS, notifyInAppToast } from '../notifications/in-app-toast.ts'
import {
  SettingRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  SettingsTabs,
} from './SettingsPrimitives.tsx'

/** 通知设置区块读取的桌面设置字段子集。 */
export interface NotificationSettingsValues {
  readonly notificationsEnabled?: boolean
  readonly notifyOnApproval?: boolean
  readonly notifyOnComplete?: boolean
  readonly osNotificationMode?: DesktopOsNotificationMode
  readonly toastPosition?: DesktopToastPosition
}

/** 通知设置区块向外提交的增量补丁。 */
export interface NotificationSettingsPatch {
  notificationsEnabled?: boolean
  notifyOnApproval?: boolean
  notifyOnComplete?: boolean
  osNotificationMode?: DesktopOsNotificationMode
  toastPosition?: DesktopToastPosition
}

/** 通知与提醒设置区块属性。 */
export interface NotificationsSettingsSectionProps {
  readonly settings: NotificationSettingsValues | null | undefined
  onUpdate(patch: NotificationSettingsPatch): Promise<unknown> | void
}

/** 渲染通用设置中的「通知与提醒」分组，含应用内弹窗方位切换与实时预览。 */
export function NotificationsSettingsSection({
  settings,
  onUpdate,
}: NotificationsSettingsSectionProps) {
  const notificationsEnabled = settings?.notificationsEnabled ?? true
  const notifyOnApproval = settings?.notifyOnApproval ?? true
  const notifyOnComplete = settings?.notifyOnComplete ?? true
  const osNotificationMode = settings?.osNotificationMode ?? 'background'
  const toastPosition = settings?.toastPosition ?? DEFAULT_DESKTOP_TOAST_POSITION

  const handleToastPositionChange = (next: DesktopToastPosition) => {
    void Promise.resolve(onUpdate({ toastPosition: next })).then(() => {
      if (notificationsEnabled) {
        notifyInAppToast(`通知弹窗已切换至${IN_APP_TOAST_POSITION_LABELS[next]}`, 'info')
      }
    })
  }

  return (
    <SettingsSection
      title="通知与提醒"
      description="后台会话等待提权审批、人工确认或回复完成时，按当前焦点自动选择应用内液态玻璃浮层或系统原生通知。"
    >
      <SettingRow
        title="启用消息与审批提醒"
        description="总开关关闭后，不再弹出应用内浮层或系统通知，但仍可在项目选择器中查看实时状态。"
      >
        <SettingsSwitch
          aria-label="启用消息与审批提醒"
          checked={notificationsEnabled}
          onChange={enabled => {
            void onUpdate({ notificationsEnabled: enabled })
          }}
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
          onChange={enabled => {
            void onUpdate({ notifyOnApproval: enabled })
          }}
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
          onChange={enabled => {
            void onUpdate({ notifyOnComplete: enabled })
          }}
        />
      </SettingRow>
      <SettingRow
        title="应用内通知位置"
        description="可切换右上角、顶部居中或左上角停靠，多条通知堆叠时点击即可展开、收起或一键清空。"
      >
        <SettingsTabs<DesktopToastPosition>
          aria-label="应用内通知位置"
          size="sm"
          value={toastPosition}
          onValueChange={handleToastPositionChange}
          options={DESKTOP_TOAST_POSITIONS.map(position => ({
            value: position,
            label: IN_APP_TOAST_POSITION_LABELS[position],
            disabled: !notificationsEnabled,
          }))}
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
            void onUpdate({ osNotificationMode: next })
          }}
        />
      </SettingRow>
    </SettingsSection>
  )
}
