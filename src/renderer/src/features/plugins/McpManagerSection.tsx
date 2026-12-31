/**
 * 全通道 MCP 服务管理主区组件：统一管理 MyDSH 原生会话与外部 ACP 引擎共享的 MCP 服务，
 * 支持添加/编辑、`mcpServers` JSON 一键导入、启停热挂载、连接探测与已发现工具 Schema 展开预览。
 * 运行在 renderer；严格通过主进程白名单动作 `mydshMcp.*` 通信，仅展示脱敏配置。
 */
import { Modal } from 'antd'
import { FileJson, KeyRound, Pencil, Plug, Plus, RefreshCw, Trash2, Zap } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  McpServerPublicConfig,
  McpServerSaveInput,
  McpServerViewItem,
} from '../../../../shared/skills-mcp.ts'
import { getDesktopBridge } from '../../services/desktop.ts'
import { useOptionalAcp } from '../acp/AcpProvider.tsx'
import { SettingsButton, SettingsSwitch } from '../settings/SettingsPrimitives.tsx'
import { McpServerModal } from './McpServerModal.tsx'

function formatRuntimeStatus(item: McpServerViewItem): {
  readonly label: string
  readonly tone: 'active' | 'warning' | 'error' | 'disabled'
} {
  const status = item.runtime.status
  if (status === 'connected') return { label: '已连接', tone: 'active' }
  if (status === 'connecting') return { label: '连接中', tone: 'warning' }
  if (status === 'error') return { label: '连接异常', tone: 'error' }
  if (status === 'disabled' || !item.config.enabled) return { label: '已停用', tone: 'disabled' }
  return { label: '待连接', tone: 'warning' }
}

function formatTransportBadge(transport: McpServerPublicConfig['transport']): string {
  if (transport === 'stdio') return 'stdio'
  if (transport === 'http') return 'Streamable HTTP'
  return 'SSE'
}

function McpServerCard({
  item,
  busyId,
  onToggle,
  onTest,
  onEdit,
  onRemove,
}: {
  readonly item: McpServerViewItem
  readonly busyId: string | null
  readonly onToggle: (id: string, enabled: boolean) => void
  readonly onTest: (id: string) => void
  readonly onEdit: (config: McpServerPublicConfig) => void
  readonly onRemove: (config: McpServerPublicConfig) => void
}) {
  const { config, runtime } = item
  const badge = formatRuntimeStatus(item)
  const secretCount = (config.secretEnvKeys?.length ?? 0) + (config.secretHeaderKeys?.length ?? 0)
  const busy = busyId !== null

  return (
    <article className="mcp-manager__card" aria-label={`MCP 服务 ${config.name}`}>
      <div className="mcp-manager__card-head">
        <div className="mcp-manager__card-meta">
          <div className="mcp-manager__card-title">
            <Plug size={15} aria-hidden="true" />
            <strong>{config.name}</strong>
            <span className="skills-manager__badge">{formatTransportBadge(config.transport)}</span>
            <span className="mcp-manager__status" data-tone={badge.tone}>
              {badge.label}
            </span>
          </div>
          <small className="mcp-manager__endpoint">
            {config.transport === 'stdio'
              ? `${config.command ?? ''} ${(config.args ?? []).join(' ')}`.trim()
              : (config.url ?? '')}
          </small>
          <div className="mcp-manager__stats">
            <span>已发现工具：{runtime.tools.length}</span>
            <span>资源数：{runtime.resourceCount}</span>
            {secretCount > 0 && (
              <span className="mcp-manager__secret-tag">
                <KeyRound size={11} aria-hidden="true" />
                {secretCount} 项密钥托管于 credentials.yaml
              </span>
            )}
          </div>
        </div>
        <div className="mcp-manager__card-actions">
          <SettingsSwitch
            checked={config.enabled}
            aria-label={`启用 MCP 服务 ${config.name}`}
            disabled={busy}
            onChange={checked => {
              onToggle(config.id, checked)
            }}
          />
          <SettingsButton
            variant="subtle"
            icon={<Zap size={13} aria-hidden="true" />}
            loading={busyId === `test:${config.id}`}
            disabled={busy}
            onClick={() => {
              onTest(config.id)
            }}
          >
            测试连接
          </SettingsButton>
          <SettingsButton
            variant="ghost"
            aria-label={`编辑 ${config.name}`}
            icon={<Pencil size={13} aria-hidden="true" />}
            disabled={busy}
            onClick={() => {
              onEdit(config)
            }}
          />
          <SettingsButton
            variant="danger"
            aria-label={`删除 ${config.name}`}
            icon={<Trash2 size={13} aria-hidden="true" />}
            disabled={busy}
            onClick={() => {
              onRemove(config)
            }}
          />
        </div>
      </div>

      {runtime.error && (
        <p className="settings-inline-error" role="alert">
          {runtime.error}
        </p>
      )}

      {runtime.tools.length > 0 && (
        <details className="mcp-manager__tools">
          <summary>查看已发现工具（{runtime.tools.length}）</summary>
          <div className="mcp-manager__tools-list">
            {runtime.tools.map(tool => (
              <div key={tool.registeredName} className="mcp-manager__tool-row">
                <div className="mcp-manager__tool-head">
                  <code>{tool.registeredName}</code>
                  <span>原名：{tool.name}</span>
                </div>
                {tool.description && <p>{tool.description}</p>}
                {tool.inputSchemaJson && <pre>{tool.inputSchemaJson}</pre>}
              </div>
            ))}
          </div>
        </details>
      )}
    </article>
  )
}

function useMcpServersController() {
  const [servers, setServers] = useState<readonly McpServerViewItem[]>([])
  const [loading, setLoading] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const [modalError, setModalError] = useState<string | null>(null)
  const mounted = useRef(true)
  const loadGenRef = useRef(0)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const upsertServer = useCallback((next: McpServerViewItem) => {
    setServers(prev => {
      const exists = prev.some(item => item.config.id === next.config.id)
      return exists
        ? prev.map(item => (item.config.id === next.config.id ? next : item))
        : [...prev, next]
    })
  }, [])

  const loadServers = useCallback(async () => {
    const gen = ++loadGenRef.current
    setLoading(true)
    setError(null)
    try {
      const items = (await getDesktopBridge().host.call('mydshMcp.list', {})) as McpServerViewItem[]
      if (mounted.current && gen === loadGenRef.current) {
        setServers(Array.isArray(items) ? items : [])
      }
    } catch (err) {
      if (mounted.current && gen === loadGenRef.current) {
        setError(err instanceof Error ? err.message : '读取 MCP 服务列表失败')
      }
    } finally {
      if (mounted.current && gen === loadGenRef.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadServers()
  }, [loadServers])

  const saveSingle = async (input: McpServerSaveInput): Promise<boolean> => {
    setBusyId('save')
    setModalError(null)
    try {
      const saved = (await getDesktopBridge().host.call('mydshMcp.save', {
        ...input,
      } as Record<string, unknown>)) as McpServerViewItem
      if (!mounted.current) return false
      upsertServer(saved)
      setNotice(`已保存 MCP 服务「${saved.config.name}」`)
      return true
    } catch (err) {
      if (mounted.current) {
        setModalError(err instanceof Error ? err.message : '保存 MCP 服务配置失败')
      }
      return false
    } finally {
      if (mounted.current) setBusyId(null)
    }
  }

  const importBatch = async (items: readonly McpServerSaveInput[]): Promise<boolean> => {
    setBusyId('save')
    setModalError(null)
    try {
      for (const item of items) {
        // oxlint-disable-next-line no-await-in-loop -- 串行落盘多条配置避免 credentials.yaml 并发写锁竞争。
        const saved = (await getDesktopBridge().host.call('mydshMcp.save', {
          ...item,
        } as Record<string, unknown>)) as McpServerViewItem
        if (mounted.current) upsertServer(saved)
      }
      if (!mounted.current) return false
      setNotice(`已导入 ${items.length} 个 MCP 服务配置`)
      return true
    } catch (err) {
      if (mounted.current) setModalError(err instanceof Error ? err.message : '导入 MCP 配置失败')
      return false
    } finally {
      if (mounted.current) setBusyId(null)
    }
  }

  const toggleEnabled = async (id: string, enabled: boolean) => {
    setBusyId(`toggle:${id}`)
    setError(null)
    try {
      const updated = (await getDesktopBridge().host.call('mydshMcp.setEnabled', {
        id,
        enabled,
      })) as McpServerViewItem
      if (!mounted.current) return
      upsertServer(updated)
      setNotice(enabled ? `已启用「${updated.config.name}」` : `已停用「${updated.config.name}」`)
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : '切换 MCP 服务状态失败')
    } finally {
      if (mounted.current) setBusyId(null)
    }
  }

  const testServer = async (id: string) => {
    setBusyId(`test:${id}`)
    setError(null)
    try {
      const tested = (await getDesktopBridge().host.call('mydshMcp.test', {
        id,
      })) as McpServerViewItem
      if (!mounted.current) return
      upsertServer(tested)
      setNotice(`已完成「${tested.config.name}」连通性探测`)
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : '测试 MCP 连接失败')
    } finally {
      if (mounted.current) setBusyId(null)
    }
  }

  const removeServer = async (target: McpServerPublicConfig): Promise<boolean> => {
    setBusyId(`remove:${target.id}`)
    setError(null)
    try {
      await getDesktopBridge().host.call('mydshMcp.remove', { id: target.id })
      if (!mounted.current) return false
      setServers(prev => prev.filter(item => item.config.id !== target.id))
      setNotice(`已删除 MCP 服务「${target.name}」并清理关联凭据`)
      return true
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : '删除 MCP 服务失败')
      return false
    } finally {
      if (mounted.current) setBusyId(null)
    }
  }

  return {
    servers,
    loading,
    busyId,
    error,
    notice,
    modalError,
    setModalError,
    loadServers,
    saveSingle,
    importBatch,
    toggleEnabled,
    testServer,
    removeServer,
  }
}

/** 全通道 MCP 服务管理主区组件。 */
export function McpManagerSection() {
  const acp = useOptionalAcp()
  const ctrl = useMcpServersController()
  const [modalOpen, setModalOpen] = useState(false)
  const [modalMode, setModalMode] = useState<'form' | 'json'>('form')
  const [editing, setEditing] = useState<McpServerPublicConfig | null>(null)
  const [removing, setRemoving] = useState<McpServerPublicConfig | null>(null)

  const openModal = (mode: 'form' | 'json', target: McpServerPublicConfig | null = null) => {
    setEditing(target)
    setModalMode(mode)
    ctrl.setModalError(null)
    setModalOpen(true)
  }

  const httpCapableAcpCount = Object.values(acp?.probes ?? {}).filter(
    probe => probe.mcpCapabilities?.http || probe.mcpCapabilities?.sse,
  ).length

  return (
    <div className="mcp-manager" aria-label="MCP 服务管理面板">
      <header className="plugin-manager__header">
        <div>
          <h2>MCP 服务管理</h2>
          <p>
            一次配置即可同时供 MyDSH 原生内置会话与外部 ACP 引擎使用；所有敏感 Token
            仅存于本机受保护的 credentials.yaml。
          </p>
        </div>
        <div className="plugin-manager__actions">
          <SettingsButton
            variant="ghost"
            aria-label="刷新 MCP 服务"
            title="刷新 MCP 服务"
            disabled={ctrl.loading || ctrl.busyId !== null}
            icon={<RefreshCw size={15} className={ctrl.loading ? 'spin' : undefined} />}
            onClick={() => {
              void ctrl.loadServers()
            }}
          />
          <SettingsButton
            variant="subtle"
            icon={<FileJson size={14} aria-hidden="true" />}
            disabled={ctrl.busyId !== null}
            onClick={() => {
              openModal('json')
            }}
          >
            JSON 导入
          </SettingsButton>
          <SettingsButton
            variant="primary"
            icon={<Plus size={14} aria-hidden="true" />}
            disabled={ctrl.busyId !== null}
            onClick={() => {
              openModal('form')
            }}
          >
            添加 MCP 服务
          </SettingsButton>
        </div>
      </header>

      <p className="mcp-manager__compat-hint">
        传输兼容性：stdio 服务全引擎通用；Streamable HTTP / SSE 服务始终在 MyDSH 原生会话可用，外部
        ACP 会话按引擎握手声明自动注入（当前已探测支持远端 HTTP/SSE 的 ACP 引擎：
        {httpCapableAcpCount}）。
      </p>

      {ctrl.error && (
        <p className="settings-inline-error" role="alert">
          {ctrl.error}
        </p>
      )}
      <span className="visually-hidden" role="status">
        {ctrl.notice}
      </span>

      <div className="mcp-manager__list">
        {ctrl.servers.map(item => (
          <McpServerCard
            key={item.config.id}
            item={item}
            busyId={ctrl.busyId}
            onToggle={(id, enabled) => {
              void ctrl.toggleEnabled(id, enabled)
            }}
            onTest={id => {
              void ctrl.testServer(id)
            }}
            onEdit={config => {
              openModal('form', config)
            }}
            onRemove={setRemoving}
          />
        ))}
        {!ctrl.loading && ctrl.servers.length === 0 && (
          <p className="plugin-manager__hint">
            尚未配置 MCP 服务。点击「添加 MCP 服务」或「JSON 导入」快速接入外部工具生态。
          </p>
        )}
      </div>

      <McpServerModal
        open={modalOpen}
        initialMode={modalMode}
        editing={editing}
        saving={ctrl.busyId === 'save'}
        error={ctrl.modalError}
        onCancel={() => {
          setModalOpen(false)
          setEditing(null)
          ctrl.setModalError(null)
        }}
        onSaveSingle={async input => {
          if (await ctrl.saveSingle(input)) {
            setModalOpen(false)
            setEditing(null)
          }
        }}
        onImportBatch={async items => {
          if (await ctrl.importBatch(items)) {
            setModalOpen(false)
            setEditing(null)
          }
        }}
      />

      <Modal
        title={`删除 MCP 服务「${removing?.name ?? ''}」`}
        open={removing !== null}
        centered
        classNames={{ container: 'mydsh-glass-dialog', mask: 'mydsh-glass-mask' }}
        okText="确认删除"
        cancelText="取消"
        okButtonProps={{ danger: true }}
        confirmLoading={removing !== null && ctrl.busyId === `remove:${removing.id}`}
        cancelButtonProps={{ disabled: ctrl.busyId !== null }}
        onCancel={() => {
          if (ctrl.busyId === null) setRemoving(null)
        }}
        onOk={() => {
          if (!removing) return
          void ctrl.removeServer(removing).then(ok => {
            if (ok) setRemoving(null)
          })
        }}
      >
        <p>删除后将立即断开该服务、注销原生工具并清理关联在 credentials.yaml 中的敏感密钥。</p>
      </Modal>
    </div>
  )
}
