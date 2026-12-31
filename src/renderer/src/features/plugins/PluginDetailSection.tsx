/**
 * 插件详情视图与安装/卸载弹窗组件：承载内置插件设置页、用户插件详情与启停回滚操作，
 * 以及选择本地插件文件夹的安装弹窗与二次卸载确认弹窗。
 * 运行在 renderer；文件对话框通过主进程白名单动作 `mydshPlugins.chooseDirectory` 触发。
 */
import { Modal } from 'antd'
import { FolderOpen, Puzzle } from 'lucide-react'
import { GlassForm } from 'my-liquid-glass-ui'
import type { MydshPluginInfo } from '../../../../shared/plugins.ts'
import type { SettingsContribution, SettingsPageProps } from '../../plugins/registry.ts'
import { contributionKey, PluginBoundary } from '../../plugins/react.tsx'
import { ChatGPTSettings } from '../settings/ChatGPTSettings.tsx'
import {
  PLUGIN_CONFIGURATIONS,
  PluginConfigurationFields,
} from '../settings/PluginConfigurationFields.tsx'
import { SettingsButton, SettingsInput, SettingsSwitch } from '../settings/SettingsPrimitives.tsx'
import { ACP_BUILTIN_PLUGIN, AcpPluginSettings } from './AcpPluginSettings.tsx'
import { CHATGPT_BUILTIN_PLUGIN, formatPluginStatusLabel } from './plugin-catalog.ts'
import type { RuntimePluginsHandle } from './useRuntimePlugins.ts'

/** 解析当前选中插件键对应的详情页标题与说明。 */
export function resolvePluginDetailMeta(
  selected: string | null,
  plugins: readonly MydshPluginInfo[],
  contributed: readonly SettingsContribution[],
): { readonly title?: string; readonly description?: string } {
  if (!selected) return {}
  const config = PLUGIN_CONFIGURATIONS.find(item => `config:${item.ns}` === selected)
  if (config) return { title: config.title, description: config.description }
  if (selected === CHATGPT_BUILTIN_PLUGIN.key) {
    return {
      title: CHATGPT_BUILTIN_PLUGIN.title,
      description: CHATGPT_BUILTIN_PLUGIN.detailDescription,
    }
  }
  if (selected === ACP_BUILTIN_PLUGIN.key) {
    return {
      title: ACP_BUILTIN_PLUGIN.title,
      description: ACP_BUILTIN_PLUGIN.detailDescription,
    }
  }
  const extension = plugins.find(item => `plugin:${item.id}` === selected)
  if (extension) return { title: extension.name }
  const custom = contributed.find(item => `settings:${item.id}` === selected)
  if (custom) return { title: custom.label }
  return {}
}

/** 插件详情主体内容属性。 */
export interface PluginDetailSectionProps {
  readonly selected: string
  readonly settings: SettingsPageProps
  readonly runtime: RuntimePluginsHandle
  readonly contributed: readonly SettingsContribution[]
  readonly onRequestRemove: (plugin: MydshPluginInfo) => void
}

/** 渲染当前选中插件的内置配置页、扩展设置页或本地插件详情面板。 */
export function PluginDetailSection({
  selected,
  settings,
  runtime,
  contributed,
  onRequestRemove,
}: PluginDetailSectionProps) {
  const config = PLUGIN_CONFIGURATIONS.find(item => `config:${item.ns}` === selected)
  const isChatGPT = selected === CHATGPT_BUILTIN_PLUGIN.key
  const isAcp = selected === ACP_BUILTIN_PLUGIN.key
  const extension = runtime.plugins.find(item => `plugin:${item.id}` === selected)
  const customSettings = contributed.find(item => `settings:${item.id}` === selected)
  const busy = runtime.busy !== null

  if (config) return <PluginConfigurationFields {...settings} id={config.ns} />
  if (isChatGPT) return <ChatGPTSettings embedded />
  if (isAcp) return <AcpPluginSettings />
  if (customSettings) {
    return (
      <PluginBoundary key={contributionKey(customSettings)} name={customSettings.label}>
        <customSettings.component {...settings} />
      </PluginBoundary>
    )
  }
  if (!extension) {
    return <p className="plugin-manager__hint">此插件已移除或暂时不可用。</p>
  }
  return (
    <div className="plugin-manager__detail">
      <div className="plugin-manager__identity">
        <span className="plugin-manager__icon">
          <Puzzle size={25} />
        </span>
        <div>
          <strong>{extension.name}</strong>
          <p>
            {extension.id} · {extension.version}
          </p>
        </div>
        <SettingsSwitch
          checked={extension.enabled}
          aria-label={`启用 ${extension.name}`}
          disabled={busy || !!extension.pending}
          onChange={enabled => {
            void runtime.operate(enabled ? 'enable' : 'disable', { id: extension.id })
          }}
        />
      </div>
      <dl>
        <div>
          <dt>状态</dt>
          <dd>{formatPluginStatusLabel(extension)}</dd>
        </div>
        <div>
          <dt>版本</dt>
          <dd>{extension.version}</dd>
        </div>
        {extension.dependencies &&
          Object.entries(extension.dependencies).map(([id, version]) => (
            <div key={id}>
              <dt>依赖</dt>
              <dd>
                {id} · {version}
              </dd>
            </div>
          ))}
      </dl>
      {extension.error && (
        <p className="settings-inline-error" role="alert">
          {extension.error}
        </p>
      )}
      {extension.pending && (
        <p className="plugin-manager__hint">
          当前任务或未保存内容仍在使用此插件；退出并重新打开 MyDSH 后完成操作。
        </p>
      )}
      <div className="plugin-manager__actions">
        {extension.previousVersion && (
          <SettingsButton
            variant="subtle"
            disabled={busy || !!extension.pending}
            onClick={() => {
              void runtime.operate('rollback', { id: extension.id })
            }}
          >
            恢复到 {extension.previousVersion}
          </SettingsButton>
        )}
        <SettingsButton
          variant="danger"
          disabled={busy || !!extension.pending}
          onClick={() => {
            runtime.clearError()
            onRequestRemove(extension)
          }}
        >
          卸载插件
        </SettingsButton>
      </div>
    </div>
  )
}

/** 安装本地插件与卸载插件确认弹窗组合属性。 */
export interface PluginActionModalsProps {
  readonly adding: boolean
  readonly path: string
  readonly picking: boolean
  readonly pickerError: string | null
  readonly removing: MydshPluginInfo | null
  readonly runtime: RuntimePluginsHandle
  readonly onPathChange: (value: string) => void
  readonly onChooseDirectory: () => void
  readonly onCloseAdd: () => void
  readonly onInstall: () => void
  readonly onCloseRemove: () => void
  readonly onConfirmRemove: (plugin: MydshPluginInfo) => void
}

/** 安装本地插件弹窗与卸载二次确认弹窗。 */
export function PluginActionModals({
  adding,
  path,
  picking,
  pickerError,
  removing,
  runtime,
  onPathChange,
  onChooseDirectory,
  onCloseAdd,
  onInstall,
  onCloseRemove,
  onConfirmRemove,
}: PluginActionModalsProps) {
  const busy = runtime.busy !== null
  return (
    <>
      <Modal
        title="添加插件"
        open={adding}
        centered
        width={520}
        destroyOnHidden
        classNames={{ container: 'mydsh-glass-dialog', mask: 'mydsh-glass-mask' }}
        okText="安装并启用"
        cancelText="取消"
        confirmLoading={runtime.busy === 'install'}
        okButtonProps={{ disabled: !path.trim() || picking || busy }}
        cancelButtonProps={{ disabled: busy || picking }}
        closable={!busy && !picking}
        mask={{ closable: !busy && !picking }}
        onCancel={() => {
          if (!busy && !picking) onCloseAdd()
        }}
        onOk={onInstall}
      >
        <GlassForm surface="field" className="plugin-install">
          <p>选择包含 mydsh.plugin.json 的 MyDSH 插件文件夹。</p>
          <label htmlFor="plugin-package-path">插件文件夹</label>
          <div className="plugin-install__path">
            <SettingsInput
              id="plugin-package-path"
              value={path}
              placeholder="粘贴路径或选择文件夹"
              disabled={busy || picking}
              onValueChange={onPathChange}
            />
            <SettingsButton
              variant="subtle"
              icon={<FolderOpen size={15} />}
              aria-label="选择插件文件夹"
              loading={picking}
              disabled={busy}
              onClick={onChooseDirectory}
            />
          </div>
          <p className="plugin-manager__hint">
            插件可以访问本机文件并执行代码，请仅安装信任的来源。DSH 插件需先适配为 MyDSH 插件。
          </p>
          {(runtime.error || pickerError) && (
            <p className="settings-inline-error" role="alert">
              {pickerError ?? runtime.error}
            </p>
          )}
        </GlassForm>
      </Modal>

      <Modal
        title={`卸载 ${removing?.name ?? '插件'}`}
        open={removing !== null}
        centered
        classNames={{ container: 'mydsh-glass-dialog', mask: 'mydsh-glass-mask' }}
        okText="卸载"
        cancelText="取消"
        okButtonProps={{ danger: true }}
        confirmLoading={busy}
        cancelButtonProps={{ disabled: busy }}
        closable={!busy}
        mask={{ closable: !busy }}
        onCancel={() => {
          if (!busy) onCloseRemove()
        }}
        onOk={() => {
          if (removing) onConfirmRemove(removing)
        }}
      >
        <p>将移除插件的安装文件，保留插件数据。正在使用的插件将在重新打开 MyDSH 后完成卸载。</p>
        {runtime.error && (
          <p className="settings-inline-error" role="alert">
            {runtime.error}
          </p>
        )}
      </Modal>
    </>
  )
}
