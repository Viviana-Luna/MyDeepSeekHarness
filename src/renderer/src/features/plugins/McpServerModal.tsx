/**
 * MCP 服务添加、编辑与 `mcpServers` JSON 一键导入弹窗组件：
 * 支持表单配置 stdio / Streamable HTTP / Legacy SSE 服务及敏感环境变量/请求头托管，
 * 并内置主流客户端 `mcpServers` JSON 片段粘贴解析，自动剥离敏感凭据转存 `credentials.yaml`。
 * 运行在 renderer；仅在提交时向主进程发送敏感字段并立即清空表单状态，绝不将明文写入本地存储。
 */
import { Modal } from 'antd'
import { KeyRound, Plus, Trash2 } from 'lucide-react'
import { GlassForm } from 'my-liquid-glass-ui'
import { useEffect, useState, type Dispatch, type SetStateAction } from 'react'
import {
  isSensitiveMcpFieldKey,
  parseMcpServersJsonSnippet,
  type McpServerPublicConfig,
  type McpServerSaveInput,
  type McpTransport,
} from '../../../../shared/skills-mcp.ts'
import {
  SettingsButton,
  SettingsInput,
  SettingsSelect,
  SettingsSwitch,
  SettingsTabs,
  SettingsTextarea,
  type SettingsSelectOption,
  type SettingsTabOption,
} from '../settings/SettingsPrimitives.tsx'

const MCP_MODAL_MODE_OPTIONS: readonly SettingsTabOption<'form' | 'json'>[] = [
  { value: 'form', label: '表单配置' },
  { value: 'json', label: '粘贴 mcpServers JSON' },
]

const MCP_TRANSPORT_OPTIONS: readonly SettingsSelectOption[] = [
  { value: 'stdio', label: 'stdio（本地子进程，全引擎通用）' },
  { value: 'http', label: 'Streamable HTTP（远端出站）' },
  { value: 'sse', label: 'Legacy SSE（远端出站）' },
]

interface KeyValueDraft {
  readonly id: number
  readonly key: string
  readonly value: string
  readonly secret: boolean
}

/** MCP 服务编辑/导入弹窗属性。 */
export interface McpServerModalProps {
  readonly open: boolean
  readonly initialMode: 'form' | 'json'
  readonly editing: McpServerPublicConfig | null
  readonly saving: boolean
  readonly error: string | null
  readonly onCancel: () => void
  readonly onSaveSingle: (input: McpServerSaveInput) => Promise<void>
  readonly onImportBatch: (items: readonly McpServerSaveInput[]) => Promise<void>
}

let draftSeq = 1
function createRow(key = '', value = '', secret = false): KeyValueDraft {
  draftSeq += 1
  return { id: draftSeq, key, value, secret }
}

function buildRowsFromRecord(
  record: Readonly<Record<string, string>> | undefined,
): KeyValueDraft[] {
  if (!record) return []
  return Object.entries(record).map(([key, value]) => createRow(key, value, false))
}

function toggleKeyInSet(setter: Dispatch<SetStateAction<Set<string>>>, key: string): void {
  setter(prev => {
    const next = new Set(prev)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    return next
  })
}

function splitKeyValueRows(rows: readonly KeyValueDraft[]): {
  readonly plain: Record<string, string>
  readonly secret: Record<string, string>
} {
  const plain: Record<string, string> = {}
  const secret: Record<string, string> = {}
  for (const row of rows) {
    const key = row.key.trim()
    if (!key) continue
    if (row.secret || isSensitiveMcpFieldKey(key)) {
      if (row.value) secret[key] = row.value
    } else {
      plain[key] = row.value
    }
  }
  return { plain, secret }
}

function KeyValueEditor({
  title,
  rows,
  existingSecretKeys,
  removedSecretKeys,
  onChangeRows,
  onToggleRemoveSecret,
}: {
  readonly title: string
  readonly rows: readonly KeyValueDraft[]
  readonly existingSecretKeys: readonly string[]
  readonly removedSecretKeys: ReadonlySet<string>
  readonly onChangeRows: (next: KeyValueDraft[]) => void
  readonly onToggleRemoveSecret: (key: string) => void
}) {
  return (
    <div className="mcp-form__kv">
      <div className="mcp-form__kv-head">
        <span>{title}</span>
        <SettingsButton
          variant="ghost"
          icon={<Plus size={13} aria-hidden="true" />}
          onClick={() => {
            onChangeRows([...rows, createRow('', '', false)])
          }}
        >
          新增键值
        </SettingsButton>
      </div>
      {existingSecretKeys.length > 0 && (
        <div className="mcp-form__secret-chips">
          {existingSecretKeys.map(secretKey => {
            const markedRemove = removedSecretKeys.has(secretKey)
            return (
              <span
                key={secretKey}
                className={`mcp-form__secret-chip${markedRemove ? ' is-removed' : ''}`}
              >
                <KeyRound size={11} aria-hidden="true" />
                <span>{secretKey}（已托管）</span>
                <button
                  type="button"
                  onClick={() => {
                    onToggleRemoveSecret(secretKey)
                  }}
                >
                  {markedRemove ? '撤销删除' : '删除'}
                </button>
              </span>
            )
          })}
        </div>
      )}
      {rows.map(row => {
        const sensitiveByKey = isSensitiveMcpFieldKey(row.key)
        const effectiveSecret = row.secret || sensitiveByKey
        return (
          <div className="mcp-form__kv-row" key={row.id}>
            <SettingsInput
              type="text"
              aria-label={`${title}键名`}
              placeholder="键名（如 API_KEY 或 Authorization）"
              value={row.key}
              onValueChange={nextKey => {
                onChangeRows(
                  rows.map(item =>
                    item.id === row.id
                      ? {
                          ...item,
                          key: nextKey,
                          secret: item.secret || isSensitiveMcpFieldKey(nextKey),
                        }
                      : item,
                  ),
                )
              }}
            />
            <SettingsInput
              aria-label={`${title}值`}
              type={effectiveSecret ? 'password' : 'text'}
              placeholder={effectiveSecret ? '敏感值将写入 credentials.yaml' : '普通值'}
              value={row.value}
              onValueChange={nextValue => {
                onChangeRows(
                  rows.map(item => (item.id === row.id ? { ...item, value: nextValue } : item)),
                )
              }}
            />
            <label
              className="mcp-form__secret-flag"
              title={sensitiveByKey ? '敏感字段将自动加密托管至 credentials.yaml' : undefined}
            >
              <input
                type="checkbox"
                checked={effectiveSecret}
                disabled={sensitiveByKey}
                onChange={event => {
                  onChangeRows(
                    rows.map(item =>
                      item.id === row.id ? { ...item, secret: event.target.checked } : item,
                    ),
                  )
                }}
              />
              密钥
            </label>
            <SettingsButton
              variant="ghost"
              aria-label="删除键值行"
              icon={<Trash2 size={13} aria-hidden="true" />}
              onClick={() => {
                onChangeRows(rows.filter(item => item.id !== row.id))
              }}
            />
          </div>
        )
      })}
    </div>
  )
}

function McpStdioFields({
  editing,
  command,
  argsText,
  cwd,
  envRows,
  removedEnvKeys,
  onCommandChange,
  onArgsChange,
  onCwdChange,
  onEnvRowsChange,
  onToggleRemoveEnv,
}: {
  readonly editing: McpServerPublicConfig | null
  readonly command: string
  readonly argsText: string
  readonly cwd: string
  readonly envRows: readonly KeyValueDraft[]
  readonly removedEnvKeys: ReadonlySet<string>
  readonly onCommandChange: (value: string) => void
  readonly onArgsChange: (value: string) => void
  readonly onCwdChange: (value: string) => void
  readonly onEnvRowsChange: (next: KeyValueDraft[]) => void
  readonly onToggleRemoveEnv: (key: string) => void
}) {
  return (
    <>
      <div className="mcp-form__field">
        <label htmlFor="mcp-server-command">启动命令</label>
        <SettingsInput
          id="mcp-server-command"
          placeholder="例如 npx、uvx、node 或可执行文件绝对路径"
          value={command}
          onValueChange={onCommandChange}
        />
      </div>
      <div className="mcp-form__field">
        <label htmlFor="mcp-server-args">命令行参数（每行一个参数）</label>
        <SettingsTextarea
          id="mcp-server-args"
          rows={3}
          autoResize={false}
          className="mcp-form__mono-textarea"
          placeholder={'-y\n@upstash/context7-mcp'}
          value={argsText}
          onValueChange={onArgsChange}
        />
      </div>
      <div className="mcp-form__field">
        <label htmlFor="mcp-server-cwd">工作目录（可选）</label>
        <SettingsInput
          id="mcp-server-cwd"
          placeholder="留空则使用默认工作目录"
          value={cwd}
          onValueChange={onCwdChange}
        />
      </div>
      <KeyValueEditor
        title="环境变量"
        rows={envRows}
        existingSecretKeys={editing?.secretEnvKeys ?? []}
        removedSecretKeys={removedEnvKeys}
        onChangeRows={onEnvRowsChange}
        onToggleRemoveSecret={onToggleRemoveEnv}
      />
    </>
  )
}

function McpHttpFields({
  editing,
  url,
  headerRows,
  removedHeaderKeys,
  onUrlChange,
  onHeaderRowsChange,
  onToggleRemoveHeader,
}: {
  readonly editing: McpServerPublicConfig | null
  readonly url: string
  readonly headerRows: readonly KeyValueDraft[]
  readonly removedHeaderKeys: ReadonlySet<string>
  readonly onUrlChange: (value: string) => void
  readonly onHeaderRowsChange: (next: KeyValueDraft[]) => void
  readonly onToggleRemoveHeader: (key: string) => void
}) {
  return (
    <>
      <div className="mcp-form__field">
        <label htmlFor="mcp-server-url">远端服务 URL</label>
        <SettingsInput
          id="mcp-server-url"
          placeholder="https://mcp.example.com/mcp"
          value={url}
          onValueChange={onUrlChange}
        />
      </div>
      <KeyValueEditor
        title="HTTP 请求头"
        rows={headerRows}
        existingSecretKeys={editing?.secretHeaderKeys ?? []}
        removedSecretKeys={removedHeaderKeys}
        onChangeRows={onHeaderRowsChange}
        onToggleRemoveSecret={onToggleRemoveHeader}
      />
    </>
  )
}

function McpJsonImportPane({
  value,
  onChange,
}: {
  readonly value: string
  readonly onChange: (next: string) => void
}) {
  return (
    <div className="mcp-form__field">
      <label htmlFor="mcp-json-import-input">粘贴主流客户端 mcpServers JSON 片段</label>
      <SettingsTextarea
        id="mcp-json-import-input"
        rows={9}
        autoResize={false}
        className="mcp-form__mono-textarea"
        placeholder={`{\n  "mcpServers": {\n    "github": {\n      "command": "npx",\n      "args": ["-y", "@modelcontextprotocol/server-github"],\n      "env": { "GITHUB_TOKEN": "ghp_..." }\n    }\n  }\n}`}
        value={value}
        onValueChange={onChange}
      />
      <p className="plugin-manager__hint">
        包含 TOKEN、API_KEY、SECRET、Authorization
        等敏感字段的环境变量或请求头将自动剥离并加密保存至本机 credentials.yaml，不会以明文落盘至
        mcp-servers.json。
      </p>
    </div>
  )
}

function buildSingleMcpSavePayload(input: {
  readonly editing: McpServerPublicConfig | null
  readonly name: string
  readonly transport: McpTransport
  readonly enabled: boolean
  readonly command: string
  readonly argsText: string
  readonly cwd: string
  readonly url: string
  readonly envRows: readonly KeyValueDraft[]
  readonly headerRows: readonly KeyValueDraft[]
  readonly removedEnvKeys: ReadonlySet<string>
  readonly removedHeaderKeys: ReadonlySet<string>
}): McpServerSaveInput {
  const cleanName = input.name.trim()
  if (!cleanName) throw new Error('请填写 MCP 服务名称')
  if (input.transport === 'stdio') {
    if (!input.command.trim()) {
      throw new Error('请填写 stdio 启动命令（如 npx、uvx 或可执行文件绝对路径）')
    }
    const split = splitKeyValueRows(input.envRows)
    const args = input.argsText
      .split(/\r?\n/u)
      .map(line => line.trim())
      .filter(Boolean)
    return {
      ...(input.editing ? { id: input.editing.id } : {}),
      name: cleanName,
      enabled: input.enabled,
      transport: 'stdio',
      command: input.command.trim(),
      args,
      ...(input.cwd.trim() ? { cwd: input.cwd.trim() } : {}),
      ...(Object.keys(split.plain).length > 0 ? { env: split.plain } : {}),
      ...(Object.keys(split.secret).length > 0 ? { secretEnv: split.secret } : {}),
      ...(input.removedEnvKeys.size > 0 ? { removeSecretEnvKeys: [...input.removedEnvKeys] } : {}),
    }
  }
  if (!/^https?:\/\/\S+/iu.test(input.url.trim())) {
    throw new Error('请填写有效的 http:// 或 https:// MCP 服务地址')
  }
  const split = splitKeyValueRows(input.headerRows)
  return {
    ...(input.editing ? { id: input.editing.id } : {}),
    name: cleanName,
    enabled: input.enabled,
    transport: input.transport,
    url: input.url.trim(),
    ...(Object.keys(split.plain).length > 0 ? { headers: split.plain } : {}),
    ...(Object.keys(split.secret).length > 0 ? { secretHeaders: split.secret } : {}),
    ...(input.removedHeaderKeys.size > 0
      ? { removeSecretHeaderKeys: [...input.removedHeaderKeys] }
      : {}),
  }
}

function useMcpModalFormState(
  open: boolean,
  initialMode: 'form' | 'json',
  editing: McpServerPublicConfig | null,
) {
  const [mode, setMode] = useState<'form' | 'json'>(initialMode)
  const [name, setName] = useState('')
  const [transport, setTransport] = useState<McpTransport>('stdio')
  const [enabled, setEnabled] = useState(true)
  const [command, setCommand] = useState('')
  const [argsText, setArgsText] = useState('')
  const [cwd, setCwd] = useState('')
  const [url, setUrl] = useState('')
  const [envRows, setEnvRows] = useState<KeyValueDraft[]>([])
  const [headerRows, setHeaderRows] = useState<KeyValueDraft[]>([])
  const [removedEnvKeys, setRemovedEnvKeys] = useState<Set<string>>(() => new Set())
  const [removedHeaderKeys, setRemovedHeaderKeys] = useState<Set<string>>(() => new Set())
  const [jsonSnippet, setJsonSnippet] = useState('')
  const [localError, setLocalError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) {
      // 关闭弹窗后立即清空内存中的敏感输入草稿，避免下次打开前残留明文凭据。
      setLocalError(null)
      setJsonSnippet('')
      setEnvRows([])
      setHeaderRows([])
      setRemovedEnvKeys(new Set())
      setRemovedHeaderKeys(new Set())
      return
    }
    setMode(editing ? 'form' : initialMode)
    setLocalError(null)
    setJsonSnippet('')
    setRemovedEnvKeys(new Set())
    setRemovedHeaderKeys(new Set())
    setName(editing?.name ?? '')
    setTransport(editing?.transport ?? 'stdio')
    setEnabled(editing?.enabled ?? true)
    setCommand(editing?.command ?? '')
    setArgsText((editing?.args ?? []).join('\n'))
    setCwd(editing?.cwd ?? '')
    setUrl(editing?.url ?? '')
    setEnvRows(buildRowsFromRecord(editing?.env))
    setHeaderRows(buildRowsFromRecord(editing?.headers))
  }, [editing, initialMode, open])

  return {
    mode,
    setMode,
    name,
    setName,
    transport,
    setTransport,
    enabled,
    setEnabled,
    command,
    setCommand,
    argsText,
    setArgsText,
    cwd,
    setCwd,
    url,
    setUrl,
    envRows,
    setEnvRows,
    headerRows,
    setHeaderRows,
    removedEnvKeys,
    setRemovedEnvKeys,
    removedHeaderKeys,
    setRemovedHeaderKeys,
    jsonSnippet,
    setJsonSnippet,
    localError,
    setLocalError,
  }
}

/** 新增、编辑或通过 `mcpServers` JSON 一键导入 MCP 服务的受控弹窗。 */
export function McpServerModal({
  open,
  initialMode,
  editing,
  saving,
  error,
  onCancel,
  onSaveSingle,
  onImportBatch,
}: McpServerModalProps) {
  const form = useMcpModalFormState(open, initialMode, editing)

  const handleSubmit = async () => {
    form.setLocalError(null)
    try {
      if (form.mode === 'json') {
        await onImportBatch(parseMcpServersJsonSnippet(form.jsonSnippet))
        return
      }
      await onSaveSingle(buildSingleMcpSavePayload({ editing, ...form }))
    } catch (err) {
      form.setLocalError(err instanceof Error ? err.message : '保存 MCP 配置失败')
    }
  }

  return (
    <Modal
      title={editing ? `编辑 MCP 服务：${editing.name}` : '添加 MCP 服务'}
      open={open}
      centered
      width={600}
      destroyOnHidden
      classNames={{ container: 'mydsh-glass-dialog', mask: 'mydsh-glass-mask' }}
      okText={form.mode === 'json' ? '解析并导入' : '保存'}
      cancelText="取消"
      confirmLoading={saving}
      cancelButtonProps={{ disabled: saving }}
      closable={!saving}
      mask={{ closable: !saving }}
      onCancel={() => {
        if (!saving) onCancel()
      }}
      onOk={() => {
        void handleSubmit()
      }}
    >
      <GlassForm surface="field" className="mcp-form">
        {!editing && (
          <SettingsTabs<'form' | 'json'>
            aria-label="添加方式"
            value={form.mode}
            options={MCP_MODAL_MODE_OPTIONS}
            onValueChange={nextMode => {
              form.setMode(nextMode)
              form.setLocalError(null)
            }}
          />
        )}

        {form.mode === 'json' ? (
          <McpJsonImportPane value={form.jsonSnippet} onChange={form.setJsonSnippet} />
        ) : (
          <>
            <div className="mcp-form__row-2">
              <div className="mcp-form__field">
                <label htmlFor="mcp-server-name">服务名称</label>
                <SettingsInput
                  id="mcp-server-name"
                  placeholder="例如 context7、github、linear"
                  value={form.name}
                  onValueChange={form.setName}
                />
              </div>
              <div className="mcp-form__field">
                <label>传输方式</label>
                <SettingsSelect
                  label="传输方式"
                  value={form.transport}
                  options={MCP_TRANSPORT_OPTIONS}
                  onChange={next => {
                    if (next === 'stdio' || next === 'http' || next === 'sse') {
                      form.setTransport(next)
                    }
                  }}
                />
              </div>
            </div>
            <label className="mcp-form__switch-row">
              <span>保存后立即启用</span>
              <SettingsSwitch
                checked={form.enabled}
                onChange={form.setEnabled}
                aria-label="保存后立即启用 MCP 服务"
              />
            </label>
            {form.transport === 'stdio' ? (
              <McpStdioFields
                editing={editing}
                command={form.command}
                argsText={form.argsText}
                cwd={form.cwd}
                envRows={form.envRows}
                removedEnvKeys={form.removedEnvKeys}
                onCommandChange={form.setCommand}
                onArgsChange={form.setArgsText}
                onCwdChange={form.setCwd}
                onEnvRowsChange={form.setEnvRows}
                onToggleRemoveEnv={key => toggleKeyInSet(form.setRemovedEnvKeys, key)}
              />
            ) : (
              <McpHttpFields
                editing={editing}
                url={form.url}
                headerRows={form.headerRows}
                removedHeaderKeys={form.removedHeaderKeys}
                onUrlChange={form.setUrl}
                onHeaderRowsChange={form.setHeaderRows}
                onToggleRemoveHeader={key => toggleKeyInSet(form.setRemovedHeaderKeys, key)}
              />
            )}
          </>
        )}

        {(form.localError || error) && (
          <p className="settings-inline-error" role="alert">
            {form.localError ?? error}
          </p>
        )}
      </GlassForm>
    </Modal>
  )
}
