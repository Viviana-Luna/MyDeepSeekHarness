/**
 * ACP 引擎配置弹窗：支持编辑内置 Antigravity 的路径/沙箱/默认工具域，或新增/删除自定义 ACP CLI。
 * 运行在 renderer；复用 Ant Design Modal 管理焦点限制与 Escape 关闭。
 */
import { Modal } from 'antd'
import { memo, useEffect, useState } from 'react'
import { useAcp } from './AcpProvider.tsx'
import { ACP_TOOL_DOMAINS, type AcpToolDomain } from './acp-types.ts'

function parseArgsText(text: string): string[] {
  return text
    .split(/\r?\n/u)
    .map(line => line.trim())
    .filter(Boolean)
}

function AcpProfileFormBody(props: {
  readonly isBuiltin: boolean
  readonly name: string
  readonly command: string
  readonly argsText: string
  readonly sandbox: boolean
  readonly disabled: boolean
  readonly defaultDomains: readonly AcpToolDomain[]
  readonly onNameChange: (value: string) => void
  readonly onCommandChange: (value: string) => void
  readonly onArgsChange: (value: string) => void
  readonly onSandboxChange: (value: boolean) => void
  readonly onDisabledChange: (value: boolean) => void
  readonly onToggleDomain: (domain: AcpToolDomain) => void
}) {
  return (
    <>
      <label className="acp-field">
        <span>显示名称</span>
        <input
          type="text"
          value={props.name}
          disabled={props.isBuiltin}
          placeholder="例如：Claude Code ACP"
          onChange={event => props.onNameChange(event.target.value)}
        />
      </label>
      <label className="acp-field">
        <span>可执行命令或路径（默认留逻辑命令名以跨机器自动探测）</span>
        <input
          type="text"
          value={props.command}
          placeholder="例如：agy 或 /opt/homebrew/bin/agy"
          onChange={event => props.onCommandChange(event.target.value)}
        />
      </label>
      <label className="acp-field">
        <span>启动参数（每行一个参数；禁止写入跳过权限参数）</span>
        <textarea
          rows={3}
          value={props.argsText}
          placeholder="acp"
          onChange={event => props.onArgsChange(event.target.value)}
        />
      </label>
      <div className="acp-field-checks">
        {props.isBuiltin && (
          <label className="acp-inline-check">
            <input
              type="checkbox"
              checked={props.sandbox}
              onChange={event => props.onSandboxChange(event.target.checked)}
            />
            <span>启用 Antigravity 沙箱模式（附加 --sandbox）</span>
          </label>
        )}
        <label className="acp-inline-check">
          <input
            type="checkbox"
            checked={props.disabled}
            onChange={event => props.onDisabledChange(event.target.checked)}
          />
          <span>停用该引擎</span>
        </label>
      </div>
      <div className="acp-field">
        <span>默认经 MCP 开放的 MyDSH 外围能力</span>
        <div className="acp-domain-grid acp-domain-grid--compact">
          {ACP_TOOL_DOMAINS.map(item => (
            <label key={item.id} className="acp-inline-check">
              <input
                type="checkbox"
                checked={props.defaultDomains.includes(item.id)}
                onChange={() => props.onToggleDomain(item.id)}
              />
              <span>{item.label}</span>
            </label>
          ))}
        </div>
      </div>
    </>
  )
}

/** 新增或编辑 ACP 引擎配置的全局弹窗。 */
export const AcpProfileModal = memo(function AcpProfileModal() {
  const acp = useAcp()
  const editing = acp.editingProfile
  const isBuiltin = editing?.builtin === 'antigravity'
  const [name, setName] = useState('')
  const [command, setCommand] = useState('')
  const [argsText, setArgsText] = useState('')
  const [sandbox, setSandbox] = useState(false)
  const [disabled, setDisabled] = useState(false)
  const [defaultDomains, setDefaultDomains] = useState<readonly AcpToolDomain[]>([
    'database',
    'ssh',
  ])

  useEffect(() => {
    if (!acp.profileModalOpen) return
    if (editing) {
      setName(editing.name)
      setCommand(editing.command)
      setArgsText(editing.args.join('\n'))
      setSandbox(editing.sandbox)
      setDisabled(editing.disabled)
      setDefaultDomains([...editing.defaultDomains])
    } else {
      setName('')
      setCommand('')
      setArgsText('acp')
      setSandbox(false)
      setDisabled(false)
      setDefaultDomains(['database', 'ssh'])
    }
  }, [acp.profileModalOpen, editing])

  const toggleDomain = (domain: AcpToolDomain): void => {
    setDefaultDomains(current =>
      current.includes(domain) ? current.filter(item => item !== domain) : [...current, domain],
    )
  }

  const handleSave = async (): Promise<void> => {
    const ok = await acp.saveProfile({
      id: editing?.id ?? null,
      revision: editing?.revision ?? null,
      name: name.trim(),
      command: command.trim(),
      args: parseArgsText(argsText),
      sandbox,
      defaultDomains,
      disabled,
    })
    if (ok) acp.closeProfileModal()
  }

  const handleRemove = async (): Promise<void> => {
    if (!editing || isBuiltin) return
    const ok = await acp.removeProfile(editing.id, editing.revision)
    if (ok) acp.closeProfileModal()
  }

  return (
    <Modal
      open={acp.profileModalOpen}
      title={editing ? `配置 ACP 引擎：${editing.name}` : '添加自定义 ACP 引擎'}
      onCancel={acp.closeProfileModal}
      footer={null}
      destroyOnHidden
      width={520}
    >
      <div className="acp-modal-form">
        <AcpProfileFormBody
          isBuiltin={isBuiltin}
          name={name}
          command={command}
          argsText={argsText}
          sandbox={sandbox}
          disabled={disabled}
          defaultDomains={defaultDomains}
          onNameChange={setName}
          onCommandChange={setCommand}
          onArgsChange={setArgsText}
          onSandboxChange={setSandbox}
          onDisabledChange={setDisabled}
          onToggleDomain={toggleDomain}
        />
        <div className="acp-modal-footer">
          {editing && !isBuiltin && (
            <button
              type="button"
              className="acp-btn acp-btn--danger"
              disabled={acp.busy}
              onClick={() => {
                void handleRemove()
              }}
            >
              删除引擎
            </button>
          )}
          <div className="acp-modal-footer__right">
            <button type="button" className="acp-btn" onClick={acp.closeProfileModal}>
              取消
            </button>
            <button
              type="button"
              className="acp-btn acp-btn--primary"
              disabled={acp.busy || !name.trim() || !command.trim()}
              onClick={() => {
                void handleSave()
              }}
            >
              保存并探测
            </button>
          </div>
        </div>
      </div>
    </Modal>
  )
})
