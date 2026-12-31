/**
 * 内置插件配置表单：在 renderer 为终端、Agent 循环、子智能体与网页搜索等内置插件提供
 * 字段编辑、恢复默认、Subagent 模型授权与共享凭据配置。草稿仅驻留组件实例，后台刷新时保留未保存编辑。
 */
import { Checkbox, InputNumber, Modal, Tooltip } from 'antd'
import { AlertTriangle, KeyRound, RotateCcw, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import { isRecord } from '../../../../shared/validation.ts'
import type { SettingsPageProps } from '../../plugins/registry.ts'
import {
  namespaceOf,
  type HostSettingsNamespace,
  type HostSettingsPathOperation,
} from './settings-model.ts'
import {
  CapabilityNotice,
  SettingsButton,
  SettingsInput,
  SettingsPasswordInput,
  SettingsSwitch,
  StatusDot,
} from './SettingsPrimitives.tsx'
import './general-presets.css'

/** 内置可配置插件清单，声明设置命名空间、兼容别名、标题文案与字段下界约束。 */
export const PLUGIN_CONFIGURATIONS = [
  {
    ns: 'shell',
    // 0.3.0 起设置命名空间改用组合条目 ID，需按平台回退匹配当前激活的沙箱执行器。
    aliases: ['pwsh-sandbox', 'bash-sandbox'],
    title: '终端',
    description: '限制 Agent 运行的每一条命令。',
    fields: [
      ['timeoutMs', '命令超时（毫秒）', '单条命令允许运行多久，超时即终止。', 1],
      ['maxOutputBytes', '单流输出上限（字节）', '超出部分会转存到临时文件。', 1],
    ],
  },
  {
    ns: 'agent-loop',
    title: 'Agent 循环',
    description: 'Agent 如何派发工具调用。',
    fields: [
      ['maxParallelToolCalls', '并行工具调用数', '同一步内最多同时运行多少个可并行的调用。', 1],
    ],
  },
  {
    ns: 'subagent',
    title: '子智能体',
    description: '设置 Subagent 的递归层级、数量和模型。',
    fields: [
      ['maxDepth', '最大递归深度', '0 表示禁用；1 表示仅主 Agent 可以创建 Subagent。', 0],
      [
        'maxActiveSubagents',
        'Subagent 并行数量上限',
        '同一主 Agent 下同时存活的 Subagent 总数。',
        1,
      ],
    ],
  },
  {
    ns: 'web-search-deepseek',
    title: '网页搜索',
    description: 'DeepSeek 搜索提供商。',
    fields: [
      ['baseURL', '接口地址', '留空则使用提供商默认地址。', 'text'],
      ['maxUses', '单次请求最多搜索次数', '一次请求在必须作答前最多可以搜索多少次。', 1],
    ],
  },
] as const

interface SubagentModelChoice {
  readonly value: string
  readonly label: string
  readonly unavailable: boolean
}

function readAllowedModelKeys(namespace: HostSettingsNamespace | undefined): string[] {
  if (!Array.isArray(namespace?.value.allowedModels)) return []
  return namespace.value.allowedModels
    .filter(isRecord)
    .map(entry => JSON.stringify([entry.provider, entry.model]))
}

function buildSubagentModelChoices(
  groups: NonNullable<SettingsPageProps['state']['modelCatalog']>['groups'],
  allowedKeys: readonly string[],
): SubagentModelChoice[] {
  const choices: SubagentModelChoice[] = []
  const seen = new Set<string>()
  for (const group of groups) {
    for (const model of group.models) {
      const key = JSON.stringify([group.id, model.id])
      seen.add(key)
      choices.push({ value: key, label: `${group.name} / ${model.name}`, unavailable: false })
    }
  }
  for (const key of allowedKeys) {
    if (seen.has(key)) continue
    seen.add(key)
    const pair = JSON.parse(key) as string[]
    choices.push({ value: key, label: pair.join(' / '), unavailable: true })
  }
  return choices
}

function PluginSettingFieldRow({
  cardId,
  namespace,
  field,
  disabled,
  mutate,
}: {
  readonly cardId: string
  readonly namespace: HostSettingsNamespace
  readonly field: readonly [string, string, string, number | 'text']
  readonly disabled: boolean
  readonly mutate: SettingsPageProps['mutate']
}) {
  const [key, label, help, constraint] = field
  const rawValue = namespace.value[key]
  const persistedText = rawValue === undefined || rawValue === null ? '' : String(rawValue)
  const [draft, setDraft] = useState(persistedText)
  const lastSavedRef = useRef(persistedText)

  // 后台事件推送新设置时，只有草稿尚未被用户改动才同步覆盖，保护正在编辑中的输入。
  useEffect(() => {
    setDraft(current => (current === lastSavedRef.current ? persistedText : current))
    lastSavedRef.current = persistedText
  }, [persistedText])

  const inputId = `plugin-${cardId}-${key}`
  const isOverridden = Object.hasOwn(namespace.user ?? {}, key)
  const isChanged = draft !== persistedText
  const isTextField = constraint === 'text'
  const numericDraft = !isTextField && draft.trim() !== '' ? Number(draft) : null
  const isNumericValid =
    isTextField ||
    numericDraft === null ||
    (Number.isFinite(numericDraft) && numericDraft >= constraint)

  const commitField = () => {
    if (disabled || !isChanged || !isNumericValid) return
    const operation: HostSettingsPathOperation =
      draft.trim() === ''
        ? { op: 'unset', path: [key] }
        : {
            op: 'set',
            path: [key],
            value: isTextField ? draft.trim() : Number(draft),
          }
    void mutate(namespace.ns, [operation], `plugin:${namespace.ns}:${key}`)
  }

  return (
    <form
      className="settings-plugin-field gp-plugin-field"
      onSubmit={event => {
        event.preventDefault()
        commitField()
      }}
    >
      <label htmlFor={inputId}>
        <strong>
          <span>{label}</span>
          {isOverridden && <span className="gp-plugin-override-badge">已自定义</span>}
        </strong>
        <small>{help}</small>
      </label>
      <div className="settings-plugin-field__control gp-plugin-field__control">
        {isTextField ? (
          <SettingsInput
            id={inputId}
            type="url"
            value={draft}
            placeholder="使用默认值"
            disabled={disabled}
            clearable={!disabled}
            onValueChange={setDraft}
          />
        ) : (
          <InputNumber
            id={inputId}
            className="gp-plugin-number-input"
            min={constraint}
            step={1}
            precision={0}
            value={numericDraft !== null && Number.isFinite(numericDraft) ? numericDraft : null}
            placeholder="使用默认值"
            disabled={disabled}
            onChange={next => {
              setDraft(next === null ? '' : String(next))
            }}
          />
        )}
        <SettingsButton
          variant={isChanged ? 'primary' : 'subtle'}
          type="submit"
          disabled={disabled || !isChanged || !isNumericValid}
        >
          保存
        </SettingsButton>
        {isOverridden && (
          <Tooltip title="恢复默认值">
            <SettingsButton
              variant="ghost"
              className="gp-plugin-reset-btn"
              aria-label={`恢复 ${label} 默认值`}
              disabled={disabled}
              icon={<RotateCcw size={14} aria-hidden="true" />}
              onClick={() => {
                void mutate(namespace.ns, [{ op: 'unset', path: [key] }])
              }}
            />
          </Tooltip>
        )}
      </div>
    </form>
  )
}

function SubagentModelAuthorizationCard({ state, mutate }: SettingsPageProps) {
  const namespace = namespaceOf(state.document, 'subagent-model-selection')
  const [enabled, setEnabled] = useState(namespace?.value.enabled === true)
  const [allowedKeys, setAllowedKeys] = useState<string[]>(() => readAllowedModelKeys(namespace))
  const [dirty, setDirty] = useState(false)

  useEffect(() => {
    if (dirty) return
    setEnabled(namespace?.value.enabled === true)
    setAllowedKeys(readAllowedModelKeys(namespace))
  }, [namespace, dirty])

  if (namespace === undefined) {
    return (
      <CapabilityNotice title="模型授权暂不可用">
        运行核心尚未加载 Subagent 模型授权配置。
      </CapabilityNotice>
    )
  }

  const choices = buildSubagentModelChoices(state.modelCatalog?.groups ?? [], allowedKeys)
  const disabled = !state.document?.writable || state.saving !== null
  const missingSelection = enabled && allowedKeys.length === 0

  const toggleAllowedKey = (key: string, checked: boolean) => {
    setAllowedKeys(current => (checked ? [...current, key] : current.filter(item => item !== key)))
    setDirty(true)
  }

  const saveAuthorization = () => {
    const allowedModels = allowedKeys.map(key => {
      const [provider, model] = JSON.parse(key) as string[]
      return { provider, model }
    })
    void mutate(
      namespace.ns,
      [
        { op: 'set', path: ['enabled'], value: enabled },
        { op: 'set', path: ['allowedModels'], value: allowedModels },
      ],
      'subagent-models',
    ).then(ok => {
      if (ok) setDirty(false)
    })
  }

  return (
    <section className="gp-plugin-card" aria-label="Subagent 模型授权">
      <div className="gp-subagent-header">
        <div className="gp-subagent-header__copy">
          <strong>允许 Agent 为 Subagent 选择模型</strong>
          <small>
            {enabled
              ? '从授权模型中选择提供商、模型和推理强度，仅影响新会话。'
              : '使用默认模型或继承父 Agent 的模型；已选模型会保留。'}
          </small>
        </div>
        <SettingsSwitch
          aria-label="允许 Agent 为 Subagent 选择模型"
          checked={enabled}
          disabled={disabled}
          onChange={checked => {
            setEnabled(checked)
            setDirty(true)
          }}
        />
      </div>

      {enabled && (
        <div className="gp-subagent-list-wrap">
          {choices.length === 0 ? (
            <p className="gp-subagent-empty">暂无可选择的模型，请先在「模型」设置中配置提供商。</p>
          ) : (
            <div className="settings-model-permissions gp-subagent-list">
              {choices.map(choice => (
                <label className="gp-subagent-option" key={choice.value}>
                  <Checkbox
                    disabled={disabled}
                    checked={allowedKeys.includes(choice.value)}
                    onChange={event => {
                      toggleAllowedKey(choice.value, event.target.checked)
                    }}
                  >
                    <span className="gp-subagent-option__label">{choice.label}</span>
                  </Checkbox>
                  {choice.unavailable && (
                    <span className="gp-plugin-override-badge">当前不可用</span>
                  )}
                </label>
              ))}
            </div>
          )}
          {missingSelection && (
            <p className="settings-inline-error" role="alert">
              请至少选择一个模型。
            </p>
          )}
        </div>
      )}

      <div className="gp-plugin-card__footer">
        <SettingsButton
          variant={dirty ? 'primary' : 'subtle'}
          disabled={disabled || !dirty || missingSelection}
          loading={state.saving === 'subagent-models'}
          onClick={saveAuthorization}
        >
          保存模型授权
        </SettingsButton>
      </div>
    </section>
  )
}

function DeepSeekSearchCredentialCard({
  state,
  setCredential,
  unsetCredential,
}: SettingsPageProps) {
  const namespace = namespaceOf(state.document, 'web-search-deepseek')
  const reference =
    typeof namespace?.value.apiKeyEnv === 'string' ? namespace.value.apiKeyEnv : 'DEEPSEEK_API_KEY'
  const credential = state.credentials[reference]
  const [draft, setDraft] = useState('')
  const [confirmRemoveOpen, setConfirmRemoveOpen] = useState(false)

  const disabled =
    !state.document?.writable || state.saving !== null || credential?.writable === false
  const configured = credential?.configured === true

  return (
    <section className="gp-plugin-card settings-search-credential" aria-label="网页搜索密钥">
      <div className="gp-credential-head">
        <div className="gp-credential-identity">
          <span className="gp-credential-icon" aria-hidden="true">
            <KeyRound size={15} />
          </span>
          <div className="gp-credential-title-group">
            <strong>API Key</strong>
            <span
              className="settings-state-label gp-credential-status"
              data-state={configured ? 'positive' : undefined}
            >
              <StatusDot state={configured ? 'positive' : 'neutral'} />
              {configured ? '已配置' : '未配置'}
            </span>
          </div>
        </div>
        {configured && (
          <SettingsButton
            variant="danger"
            icon={<Trash2 size={13} aria-hidden="true" />}
            disabled={disabled}
            onClick={() => {
              setConfirmRemoveOpen(true)
            }}
          >
            移除密钥
          </SettingsButton>
        )}
      </div>

      <form
        className="settings-plugin-field gp-plugin-field gp-plugin-field--credential"
        onSubmit={event => {
          event.preventDefault()
          const secret = draft.trim()
          if (disabled || !secret) return
          void setCredential(reference, secret).then(ok => {
            if (ok) setDraft('')
          })
        }}
      >
        <label htmlFor="web-search-api-key">
          <strong>{reference}</strong>
          <small>
            {configured ? '已保存，留空保留当前密钥。' : '配置后即可使用网页搜索。'}
            与使用同一密钥的 DeepSeek 提供商共用。
          </small>
        </label>
        <div className="settings-plugin-field__control gp-plugin-field__control">
          <SettingsPasswordInput
            id="web-search-api-key"
            autoComplete="off"
            spellCheck={false}
            placeholder={configured ? '输入新密钥以替换' : '输入 DeepSeek API Key'}
            disabled={disabled}
            value={draft}
            onValueChange={setDraft}
          />
          <SettingsButton
            variant={draft.trim() ? 'primary' : 'subtle'}
            disabled={disabled || !draft.trim()}
            type="submit"
          >
            保存
          </SettingsButton>
        </div>
      </form>

      <Modal
        open={confirmRemoveOpen}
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
            <span>移除共用密钥？</span>
          </span>
        }
        okText="确认移除"
        cancelText="取消"
        okButtonProps={{ danger: true, disabled }}
        cancelButtonProps={{ disabled: state.saving !== null }}
        confirmLoading={state.saving !== null}
        onCancel={() => {
          if (state.saving === null) setConfirmRemoveOpen(false)
        }}
        onOk={() => {
          void unsetCredential(reference).then(ok => {
            if (ok) setConfirmRemoveOpen(false)
          })
        }}
      >
        <div className="gp-danger-modal-body">
          <p>
            将移除共用的密钥（<code className="gp-inline-code">{reference}</code>
            ），使用它的 DeepSeek 提供商和网页搜索都需要重新配置。
          </p>
        </div>
      </Modal>
    </section>
  )
}

/** 渲染单个内置插件的配置表单、共享凭据或 Subagent 模型授权卡片。 */
export function PluginConfigurationFields({ id, ...props }: SettingsPageProps & { id: string }) {
  const entry = PLUGIN_CONFIGURATIONS.find(item => item.ns === id)
  if (entry === undefined) return null

  const namespace = namespaceOf(
    props.state.document,
    entry.ns,
    ...('aliases' in entry ? entry.aliases : []),
  )
  const disabled = !props.state.document?.writable || props.state.saving !== null

  return (
    <div className="plugin-configuration-fields gp-plugin-config" data-namespace={id}>
      {namespace === undefined ? (
        <CapabilityNotice title="配置暂不可用">运行核心尚未加载此配置。</CapabilityNotice>
      ) : (
        <>
          {props.state.document?.writable === false && (
            <CapabilityNotice title="当前配置为只读">
              运行时配置文档当前不可写入，仅可查看已有参数。
            </CapabilityNotice>
          )}
          {entry.ns === 'web-search-deepseek' && <DeepSeekSearchCredentialCard {...props} />}
          <section className="gp-plugin-card" aria-label={`${entry.title}参数设置`}>
            {entry.fields.map(field => (
              <PluginSettingFieldRow
                key={field[0]}
                cardId={entry.ns}
                namespace={namespace}
                field={field}
                disabled={disabled}
                mutate={props.mutate}
              />
            ))}
          </section>
          {entry.ns === 'subagent' && <SubagentModelAuthorizationCard {...props} />}
        </>
      )}
    </div>
  )
}
