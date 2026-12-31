/**
 * 设置中心「内置浏览器」与「外置浏览器」分区组件：运行在 renderer，承载网站白名单/黑名单、
 * 托管浏览器路径草稿缓冲与环回调试端口草稿校验，所有变更经回调以局部补丁提交至桌面桥。
 */
import { InputNumber, Segmented } from 'antd'
import { AlertCircle, PlugZap, RefreshCw } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type {
  AutomationDetectedBrowser,
  AutomationSettings as AutomationSettingsModel,
  AutomationSettingsPatch,
} from '../../../../shared/automation.ts'
import { AutomationOriginList } from './AutomationOriginList.tsx'
import {
  SettingRow,
  SettingsButton,
  SettingsInput,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  StatusDot,
} from './SettingsPrimitives.tsx'

const PORT_MIN = 1024
const PORT_MAX = 65535
const DEFAULT_DEBUG_PORT = 9222
const DIGITS_ONLY = /^\d+$/u

function isValidLoopbackPort(value: number | null): value is number {
  return (
    typeof value === 'number' && Number.isInteger(value) && value >= PORT_MIN && value <= PORT_MAX
  )
}

function useExecutablePathDraft(
  savedPath: string | null,
  onCommitPath: (path: string | null) => void,
) {
  const persisted = savedPath ?? ''
  const [draft, setDraft] = useState(persisted)

  useEffect(() => {
    setDraft(persisted)
  }, [persisted])

  const normalized = draft.trim() || null
  const isDirty = normalized !== savedPath

  const commit = () => {
    if (isDirty) onCommitPath(normalized)
  }

  return { draft, setDraft, isDirty, commit }
}

function useAttachPortDraft(savedPort: number, onCommitPort: (port: number) => void) {
  const [draft, setDraft] = useState<number | null>(savedPort)
  const [invalid, setInvalid] = useState(false)
  const committedRef = useRef(savedPort)
  const rawTextRef = useRef(String(savedPort))

  useEffect(() => {
    committedRef.current = savedPort
    rawTextRef.current = String(savedPort)
    setDraft(savedPort)
    setInvalid(false)
  }, [savedPort])

  const handleInput = (text: string) => {
    const trimmed = text.trim()
    rawTextRef.current = trimmed
    if (!trimmed) {
      setDraft(null)
      setInvalid(false)
      return
    }
    if (!DIGITS_ONLY.test(trimmed)) {
      setDraft(null)
      setInvalid(true)
      return
    }
    const parsed = Number(trimmed)
    setDraft(parsed)
    setInvalid(!isValidLoopbackPort(parsed))
  }

  const handleChange = (value: number | string | null) => {
    if (typeof value === 'number') {
      rawTextRef.current = String(value)
      setDraft(value)
      setInvalid(!isValidLoopbackPort(value))
      return
    }
    // 键入越界中间值（例如输入 8080 途中的 80）时 InputNumber 会回调 null，需保留输入态与错误提示。
    if (rawTextRef.current === '') {
      setDraft(null)
      setInvalid(false)
    }
  }

  const commit = () => {
    if (!isValidLoopbackPort(draft)) {
      rawTextRef.current = String(savedPort)
      setDraft(savedPort)
      setInvalid(false)
      return
    }
    if (draft !== committedRef.current) {
      committedRef.current = draft
      rawTextRef.current = String(draft)
      setInvalid(false)
      onCommitPort(draft)
    }
  }

  return {
    draft,
    invalid,
    isDirty: isValidLoopbackPort(draft) && draft !== savedPort,
    handleInput,
    handleChange,
    commit,
  }
}

function ManagedBrowserConfig({
  settings,
  browsers,
  saving,
  detecting,
  onPatch,
  onDetect,
}: {
  readonly settings: AutomationSettingsModel['externalBrowser']
  readonly browsers: readonly AutomationDetectedBrowser[]
  readonly saving: boolean
  readonly detecting: boolean
  onPatch(patch: AutomationSettingsPatch): void
  onDetect(): void
}) {
  const pathDraft = useExecutablePathDraft(settings.executablePath, executablePath => {
    onPatch({ externalBrowser: { executablePath } })
  })

  return (
    <div className="automation-block-row">
      <div className="automation-block-header">
        <div className="automation-block-header__copy">
          <div className="automation-block-header__title-row">
            <strong>目标浏览器</strong>
          </div>
          <small>
            留空时自动选择本机已安装的 Chrome、Edge、Brave 或 Chromium，也可手动指定可执行文件路径。
          </small>
        </div>
      </div>

      <div className="automation-connection-stack">
        <div className="automation-control-row">
          <SettingsSelect
            allowClear
            clearLabel="自动选择本机已安装浏览器"
            label="选择本机浏览器"
            placeholder="自动选择本机已安装浏览器"
            value={settings.executablePath ?? ''}
            disabled={saving}
            options={browsers.map(browser => ({
              value: browser.executablePath,
              label: browser.name,
            }))}
            onChange={value => {
              onPatch({ externalBrowser: { executablePath: value === '' ? null : value } })
            }}
          />
          <SettingsButton
            variant="subtle"
            icon={<RefreshCw size={13} aria-hidden="true" />}
            loading={detecting}
            disabled={saving}
            onClick={onDetect}
          >
            重新探测
          </SettingsButton>
        </div>

        <div className="automation-control-row">
          <SettingsInput
            clearable
            aria-label="自定义浏览器可执行路径"
            placeholder="自定义可执行文件绝对路径（选填）"
            value={pathDraft.draft}
            disabled={saving}
            onValueChange={pathDraft.setDraft}
            onPressEnter={pathDraft.commit}
          />
          <SettingsButton
            variant="subtle"
            disabled={saving || !pathDraft.isDirty}
            onClick={pathDraft.commit}
          >
            应用路径
          </SettingsButton>
        </div>
      </div>
    </div>
  )
}

function AttachedPortConfig({
  settings,
  saving,
  onPatch,
}: {
  readonly settings: AutomationSettingsModel['externalBrowser']
  readonly saving: boolean
  onPatch(patch: AutomationSettingsPatch): void
}) {
  const port = useAttachPortDraft(settings.attachPort ?? DEFAULT_DEBUG_PORT, attachPort => {
    onPatch({ externalBrowser: { attachPort } })
  })

  return (
    <div className="automation-block-row">
      <div className="automation-block-header">
        <div className="automation-block-header__copy">
          <div className="automation-block-header__title-row">
            <strong>本机调试端口</strong>
          </div>
          <small>仅允许连接本机环回地址（1024–65535），修改后按回车、失焦或点击保存生效。</small>
        </div>
      </div>

      <div className="automation-port-row">
        <div className="automation-port-group">
          <span className="automation-port-prefix" aria-hidden="true">
            127.0.0.1:
          </span>
          <InputNumber
            className="automation-port-input"
            aria-label="外置浏览器调试端口"
            min={PORT_MIN}
            max={PORT_MAX}
            precision={0}
            changeOnBlur={false}
            value={port.draft}
            disabled={saving}
            onInput={port.handleInput}
            onChange={port.handleChange}
            onBlur={port.commit}
            onPressEnter={port.commit}
          />
        </div>
        <SettingsButton variant="subtle" disabled={saving || !port.isDirty} onClick={port.commit}>
          保存端口
        </SettingsButton>
      </div>

      {port.invalid && (
        <p className="automation-inline-error" role="alert">
          <AlertCircle size={13} aria-hidden="true" />
          <span>端口号需为 1024 至 65535 之间的整数</span>
        </p>
      )}
    </div>
  )
}

/** 渲染内置隔离浏览器授权开关、本地免确认及网站白名单/黑名单配置分区。 */
export function EmbeddedBrowserSection({
  settings,
  saving,
  onPatch,
}: {
  readonly settings: AutomationSettingsModel['embeddedBrowser']
  readonly saving: boolean
  onPatch(patch: AutomationSettingsPatch): void
}) {
  return (
    <SettingsSection
      title="内置浏览器"
      description="直接操控 MyDSH 内置隔离浏览器，无需系统辅助功能权限。默认关闭。"
    >
      <SettingRow
        title="允许 Agent 操控内置浏览器"
        description="开启后，Agent 可在内置浏览器中打开页面、读取结构、截图、点击与填表。"
      >
        <SettingsSwitch
          aria-label="允许 Agent 操控内置浏览器"
          checked={settings.enabled}
          disabled={saving}
          onChange={enabled => {
            onPatch({ embeddedBrowser: { enabled } })
          }}
        />
      </SettingRow>

      {settings.enabled && (
        <>
          <SettingRow
            title="本地开发地址免确认"
            description="访问 http://localhost 或 127.0.0.1 时直接放行；公网站点首次访问仍弹确认。"
          >
            <SettingsSwitch
              aria-label="本地开发地址免确认"
              checked={settings.allowLocalhostWithoutConfirm}
              disabled={saving}
              onChange={allowLocalhostWithoutConfirm => {
                onPatch({ embeddedBrowser: { allowLocalhostWithoutConfirm } })
              }}
            />
          </SettingRow>

          <AutomationOriginList
            title="信任网站白名单"
            description="命中白名单的网站免重复弹出确认，支持输入完整地址或批量粘贴。"
            inputAriaLabel="内置浏览器信任网站地址"
            addButtonAriaLabel="添加到内置浏览器信任白名单"
            placeholder="输入网站地址，例如 https://docs.example.com"
            emptyText="尚未添加信任网站，首次访问公网站点时将弹出确认。"
            origins={settings.allowedOrigins}
            saving={saving}
            onSave={allowedOrigins => {
              onPatch({ embeddedBrowser: { allowedOrigins } })
            }}
          />

          <AutomationOriginList
            title="禁止访问黑名单"
            badge="全局优先"
            tone="danger"
            description="优先级高于白名单，对内置与外置浏览器同时生效，命中后拒绝访问与操控。"
            inputAriaLabel="禁止访问网站地址"
            addButtonAriaLabel="添加到禁止访问黑名单"
            placeholder="输入禁止访问的网站地址，例如 https://bank.example.com"
            emptyText="尚未配置禁止访问的网站。"
            origins={settings.blockedOrigins}
            saving={saving}
            onSave={blockedOrigins => {
              onPatch({ embeddedBrowser: { blockedOrigins } })
            }}
          />
        </>
      )}
    </SettingsSection>
  )
}

/** 渲染外置浏览器授权开关、托管/调试连接模式、白名单及连通性测试分区。 */
export function ExternalBrowserSection({
  settings,
  browsers,
  connected,
  targetLabel,
  saving,
  detecting,
  testing,
  onPatch,
  onDetect,
  onTest,
}: {
  readonly settings: AutomationSettingsModel['externalBrowser']
  readonly browsers: readonly AutomationDetectedBrowser[]
  readonly connected: boolean
  readonly targetLabel: string | null
  readonly saving: boolean
  readonly detecting: boolean
  readonly testing: boolean
  onPatch(patch: AutomationSettingsPatch): void
  onDetect(): void
  onTest(): void
}) {
  const statusText = `已连接 · ${targetLabel ?? '外置浏览器'}`

  return (
    <SettingsSection
      title="外置浏览器"
      description="可拉起独立隔离的 Chrome / Edge 实例，或连接已开启调试端口的本机浏览器，无需安装浏览器扩展。"
    >
      <SettingRow
        title="允许 Agent 操控外置浏览器"
        description={
          connected
            ? '当前连接已就绪，关闭后将立即断开并释放托管实例。'
            : '关闭后立即释放托管实例，不连接外部调试端口。'
        }
      >
        <div className="automation-row-inline">
          {connected && (
            <span className="automation-status-pill" data-state="positive" title={statusText}>
              <StatusDot state="positive" />
              <span className="automation-status-pill__text">{statusText}</span>
            </span>
          )}
          <SettingsSwitch
            aria-label="允许 Agent 操控外置浏览器"
            checked={settings.enabled}
            disabled={saving}
            onChange={enabled => {
              onPatch({ externalBrowser: { enabled } })
            }}
          />
        </div>
      </SettingRow>

      {settings.enabled && (
        <>
          <SettingRow
            title="连接方式"
            description="托管隔离实例使用独立配置并在退出时自动回收；调试端口模式连接本机已开启调试的浏览器。"
          >
            <Segmented<'managed' | 'attached'>
              className="automation-mode-segmented"
              aria-label="外置浏览器连接方式"
              disabled={saving}
              value={settings.mode}
              options={[
                { value: 'managed', label: '托管隔离实例（推荐）' },
                { value: 'attached', label: '连接本机调试端口' },
              ]}
              onChange={mode => {
                onPatch({ externalBrowser: { mode } })
              }}
            />
          </SettingRow>

          {settings.mode === 'managed' ? (
            <ManagedBrowserConfig
              settings={settings}
              browsers={browsers}
              saving={saving}
              detecting={detecting}
              onPatch={onPatch}
              onDetect={onDetect}
            />
          ) : (
            <AttachedPortConfig settings={settings} saving={saving} onPatch={onPatch} />
          )}

          <AutomationOriginList
            title="外置浏览器已信任网站"
            description="命中后外置浏览器访问该网站免重复确认；仍受禁止访问黑名单约束。"
            inputAriaLabel="外置浏览器信任网站地址"
            addButtonAriaLabel="添加到外置浏览器信任白名单"
            placeholder="输入网站地址，例如 https://app.example.com"
            emptyText="尚未添加外置浏览器信任网站。"
            origins={settings.allowedOrigins}
            saving={saving}
            onSave={allowedOrigins => {
              onPatch({ externalBrowser: { allowedOrigins } })
            }}
          />

          <SettingRow title="连通性检测" description="验证当前配置是否能正常连接外置浏览器。">
            <SettingsButton
              variant="subtle"
              icon={<PlugZap size={13} aria-hidden="true" />}
              loading={testing}
              disabled={saving}
              onClick={onTest}
            >
              测试连接
            </SettingsButton>
          </SettingRow>
        </>
      )}
    </SettingsSection>
  )
}
