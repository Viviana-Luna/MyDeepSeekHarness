/**
 * Agent 预设设置页：运行在 renderer，按「内置 / 自定义」分组展示预设卡片，
 * 支持切换默认预设、只读预览定义、复制自定义副本、打开本地目录、删除及唤起 Agent 协助创作。
 * 所有持久化与文件操作均经工作台 Store 的白名单 Host 动作执行，不持有长期订阅。
 */
import { Tooltip } from 'antd'
import { Check, Copy, FileText, FolderOpen, Sparkles, Trash2 } from 'lucide-react'
import { useMemo, useState, type ReactNode } from 'react'

import { isRecord } from '../../../../shared/validation.ts'
import { useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import {
  PresetCopyModal,
  PresetDeleteModal,
  PresetViewerModal,
  type PresetDocument,
} from './AgentPresetModals.tsx'
import {
  namespaceOf,
  type AgentPresetEntry,
  type AgentPresetRoster,
  type HostSettingsDocument,
  type HostSettingsPathOperation,
} from './settings-model.ts'
import { CapabilityNotice, SettingsButton } from './SettingsPrimitives.tsx'
import './general-presets.css'

interface AgentPresetsSettingsProps {
  readonly document: HostSettingsDocument | null
  readonly roster: AgentPresetRoster | null
  readonly saving: string | null
  mutate(
    namespace: string,
    operations: readonly HostSettingsPathOperation[],
    label?: string,
  ): Promise<boolean>
  reload(): Promise<void>
}

interface PendingPresetAction {
  readonly kind: 'read' | 'copy' | 'open' | 'remove'
  readonly presetId: string
}

const MAX_PRESET_DOCUMENT_LENGTH = 2_000_000
const LEGACY_PLACEHOLDER_PRESETS = new Set(['wish', 'mydsh'])

function resolveDocumentTrust(
  record: Record<string, unknown>,
  fallback: 'system' | 'user',
): 'system' | 'user' {
  if (record.trust === 'system' || record.trust === 'user') return record.trust
  if (record.source === 'user') return 'user'
  if (record.source === 'shipped') return 'system'
  return fallback
}

function parseReadPresetResult(
  raw: unknown,
  fallbackTrust: 'system' | 'user',
): PresetDocument | null {
  if (
    !isRecord(raw) ||
    typeof raw.agentPreset !== 'string' ||
    typeof raw.content !== 'string' ||
    raw.content.length > MAX_PRESET_DOCUMENT_LENGTH
  ) {
    return null
  }
  // 0.3.0 的 agentPresets.read 不再携带 trust，需要回退到列表项已确定的来源标记。
  const trust = resolveDocumentTrust(raw, fallbackTrust)
  const name = typeof raw.name === 'string' ? raw.name : undefined
  const description = typeof raw.description === 'string' ? raw.description : undefined
  return {
    agentPreset: raw.agentPreset,
    trust,
    content: raw.content,
    ...(name === undefined ? {} : { name }),
    ...(description === undefined ? {} : { description }),
  }
}

function findSelectedDefaultPreset(
  presetNamespace: ReturnType<typeof namespaceOf>,
  roster: AgentPresetRoster | null,
): string | undefined {
  const configured = presetNamespace?.value.selectedDefault ?? presetNamespace?.value.default
  if (typeof configured === 'string' && !LEGACY_PLACEHOLDER_PRESETS.has(configured)) {
    return configured
  }
  return roster?.presets.find(entry => entry.isDefault)?.id
}

function errorTextOf(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}

function usePresetOperations(reload: () => Promise<void>) {
  const store = useWorkspaceStore()
  const [activeAction, setActiveAction] = useState<PendingPresetAction | null>(null)
  const [viewer, setViewer] = useState<PresetDocument | null>(null)
  const [copySource, setCopySource] = useState<AgentPresetEntry | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<AgentPresetEntry | null>(null)
  const [pageError, setPageError] = useState<string | null>(null)
  const [modalError, setModalError] = useState<string | null>(null)
  const [fallbackDirPath, setFallbackDirPath] = useState<string | null>(null)

  const inspectPreset = async (preset: AgentPresetEntry) => {
    setActiveAction({ kind: 'read', presetId: preset.id })
    setPageError(null)
    try {
      const raw = await store.callHost('readAgentPreset', { agentPreset: preset.id })
      const doc = parseReadPresetResult(raw, preset.trust)
      if (doc === null) throw new Error('运行核心返回了无法识别的预设文档')
      setViewer(doc)
    } catch (error) {
      setPageError(errorTextOf(error, '读取 Agent 预设失败'))
    } finally {
      setActiveAction(null)
    }
  }

  const submitCopy = async (agentPreset: string, name: string) => {
    if (copySource === null) return
    setActiveAction({ kind: 'copy', presetId: copySource.id })
    setModalError(null)
    try {
      await store.callHost('copyAgentPreset', {
        from: copySource.id,
        agentPreset,
        ...(name === '' ? {} : { name }),
      })
      setCopySource(null)
      await reload()
    } catch (error) {
      setModalError(errorTextOf(error, '复制 Agent 预设失败'))
    } finally {
      setActiveAction(null)
    }
  }

  const openDirectory = async (preset: AgentPresetEntry) => {
    setActiveAction({ kind: 'open', presetId: preset.id })
    setPageError(null)
    setFallbackDirPath(null)
    try {
      const response = await store.callHost('openAgentPreset', { agentPreset: preset.id })
      if (isRecord(response) && response.opened === false && typeof response.path === 'string') {
        setFallbackDirPath(response.path)
      }
    } catch (error) {
      setPageError(errorTextOf(error, '打开 Agent 预设失败'))
    } finally {
      setActiveAction(null)
    }
  }

  const confirmDelete = async () => {
    if (deleteTarget === null) return
    const target = deleteTarget
    setActiveAction({ kind: 'remove', presetId: target.id })
    setModalError(null)
    try {
      await store.callHost('removeAgentPreset', { agentPreset: target.id })
      setDeleteTarget(null)
      if (viewer?.agentPreset === target.id) setViewer(null)
      await reload()
    } catch (error) {
      setModalError(errorTextOf(error, '删除 Agent 预设失败'))
    } finally {
      setActiveAction(null)
    }
  }

  const launchAuthoringSession = () => {
    setPageError(null)
    void store.createSession(undefined, 'standard').then(created => {
      if (created) store.closeSettings()
      else setPageError('无法创建会话，请检查运行核心状态后重试。')
    })
  }

  return {
    activeAction,
    viewer,
    copySource,
    deleteTarget,
    pageError,
    modalError,
    fallbackDirPath,
    inspectPreset,
    submitCopy,
    openDirectory,
    confirmDelete,
    launchAuthoringSession,
    closeViewer: () => {
      setViewer(null)
    },
    beginCopy: (preset: AgentPresetEntry) => {
      setModalError(null)
      setCopySource(preset)
    },
    dismissCopy: () => {
      if (activeAction?.kind !== 'copy') {
        setModalError(null)
        setCopySource(null)
      }
    },
    beginDelete: (preset: AgentPresetEntry) => {
      setModalError(null)
      setDeleteTarget(preset)
    },
    dismissDelete: () => {
      if (activeAction?.kind !== 'remove') {
        setModalError(null)
        setDeleteTarget(null)
      }
    },
  }
}

function PresetTile({
  preset,
  authorable,
  busy,
  activeAction,
  selected,
  canSelect,
  onSelect,
  onInspect,
  onCopy,
  onOpenDir,
  onDelete,
}: {
  readonly preset: AgentPresetEntry
  readonly authorable: boolean
  readonly busy: boolean
  readonly activeAction: PendingPresetAction | null
  readonly selected: boolean
  readonly canSelect: boolean
  onSelect(): void
  onInspect(): void
  onCopy(): void
  onOpenDir(): void
  onDelete(): void
}) {
  const displayName = preset.name ?? preset.id
  const trustLabel = preset.trust === 'system' ? '内置' : '自定义'
  const selectAriaLabel = selected ? `当前使用: ${displayName}` : `设为默认: ${displayName}`
  const isReading = activeAction?.kind === 'read' && activeAction.presetId === preset.id
  const isOpening = activeAction?.kind === 'open' && activeAction.presetId === preset.id

  return (
    <article
      className="settings-preset-card"
      data-broken={preset.broken === undefined ? undefined : true}
      data-selected={selected || undefined}
    >
      <button
        className="settings-preset-select"
        type="button"
        aria-label={selectAriaLabel}
        aria-pressed={selected}
        disabled={!canSelect || selected || preset.broken !== undefined}
        onClick={onSelect}
      >
        <div className="gp-preset-card__head">
          <div className="gp-preset-card__title-group">
            <strong title={displayName}>{displayName}</strong>
            <span className="gp-preset-trust-badge" data-trust={preset.trust}>
              {trustLabel}
            </span>
          </div>
          {selected && (
            <span className="gp-preset-default-pill">
              <Check size={12} aria-hidden="true" />
              <span>当前默认</span>
            </span>
          )}
        </div>
        {preset.description !== undefined && (
          <p className="gp-preset-card__desc">{preset.description}</p>
        )}
        {preset.broken !== undefined && (
          <span className="settings-inline-error">{preset.broken}</span>
        )}
      </button>

      <div className="settings-card-actions">
        <code className="gp-preset-card__id" title={preset.id}>
          {preset.id}
        </code>
        <div className="gp-preset-card__tools">
          {preset.broken === undefined && (
            <Tooltip title="查看定义">
              <SettingsButton
                className="gp-preset-action-btn"
                variant="ghost"
                aria-label={`查看: ${displayName}`}
                disabled={busy}
                loading={isReading}
                icon={<FileText size={14} aria-hidden="true" />}
                onClick={onInspect}
              />
            </Tooltip>
          )}
          {authorable && (
            <Tooltip title="复制预设">
              <SettingsButton
                className="gp-preset-action-btn"
                variant="ghost"
                aria-label={`复制: ${displayName}`}
                disabled={busy || preset.broken !== undefined}
                icon={<Copy size={14} aria-hidden="true" />}
                onClick={onCopy}
              />
            </Tooltip>
          )}
          {preset.trust === 'user' && (
            <>
              <Tooltip title="打开目录">
                <SettingsButton
                  className="gp-preset-action-btn"
                  variant="ghost"
                  aria-label={`打开目录: ${displayName}`}
                  disabled={busy}
                  loading={isOpening}
                  icon={<FolderOpen size={14} aria-hidden="true" />}
                  onClick={onOpenDir}
                />
              </Tooltip>
              <Tooltip title="删除预设">
                <SettingsButton
                  className="gp-preset-action-btn gp-preset-action-btn--danger"
                  variant="danger"
                  aria-label={`删除: ${displayName}`}
                  disabled={busy}
                  icon={<Trash2 size={14} aria-hidden="true" />}
                  onClick={onDelete}
                />
              </Tooltip>
            </>
          )}
        </div>
      </div>
    </article>
  )
}

function PresetSection({
  title,
  count,
  headerAction,
  emptyFallback,
  children,
}: {
  readonly title: string
  readonly count: number
  readonly headerAction?: ReactNode
  readonly emptyFallback?: ReactNode
  readonly children: ReactNode
}) {
  const headingId = `settings-preset-group-${title}`
  return (
    <section className="settings-preset-group" aria-labelledby={headingId}>
      <header className="gp-preset-group__header">
        <div className="gp-preset-group__title">
          <h3 id={headingId}>{title}</h3>
          <span className="settings-count-pill">{count}</span>
        </div>
        {headerAction}
      </header>
      {count > 0 ? <div className="settings-preset-list">{children}</div> : emptyFallback}
    </section>
  )
}

/** 渲染「Agent 预设」设置页，管理内置与自定义预设及关联预览、复制、删除弹窗。 */
export function AgentPresetsSettings({
  document,
  roster,
  saving,
  mutate,
  reload,
}: AgentPresetsSettingsProps) {
  const operations = usePresetOperations(reload)
  const presetNamespace = namespaceOf(document, 'agent-presets')
  const defaultPresetId = findSelectedDefaultPreset(presetNamespace, roster)
  const busy = saving !== null || operations.activeAction !== null
  const canSelectDefault = presetNamespace !== undefined && document?.writable === true && !busy

  const existingIds = useMemo(
    () => new Set((roster?.presets ?? []).map(entry => entry.id)),
    [roster],
  )
  const systemPresets = roster?.presets.filter(entry => entry.trust === 'system') ?? []
  const userPresets = roster?.presets.filter(entry => entry.trust === 'user') ?? []

  const selectAsDefault = (presetId: string) => {
    if (presetNamespace === undefined) return
    void mutate(
      presetNamespace.ns,
      [{ op: 'set', path: ['selectedDefault'], value: presetId }],
      'agent-preset',
    )
  }

  const renderTiles = (entries: readonly AgentPresetEntry[], authorable: boolean) =>
    entries.map(preset => (
      <PresetTile
        key={preset.id}
        preset={preset}
        authorable={authorable}
        busy={busy}
        activeAction={operations.activeAction}
        selected={preset.id === defaultPresetId}
        canSelect={canSelectDefault}
        onSelect={() => {
          selectAsDefault(preset.id)
        }}
        onInspect={() => {
          void operations.inspectPreset(preset)
        }}
        onCopy={() => {
          operations.beginCopy(preset)
        }}
        onOpenDir={() => {
          void operations.openDirectory(preset)
        }}
        onDelete={() => {
          operations.beginDelete(preset)
        }}
      />
    ))

  return (
    <div className="settings-page gp-presets-page" aria-labelledby="settings-presets-title">
      <header className="settings-page__heading">
        <h2 id="settings-presets-title">Agent 预设</h2>
        <p>
          预设决定新会话中 Agent
          的工具、提示词与能力组合。点击卡片设为默认，或复制已有预设进行定制。
        </p>
      </header>

      {roster === null ? (
        <CapabilityNotice title="Agent 预设能力不可用" tone="warning">
          暂无可用的预设清单；已有会话可以继续运行。
        </CapabilityNotice>
      ) : (
        <>
          {operations.pageError !== null && (
            <CapabilityNotice title="操作未完成" tone="error">
              {operations.pageError}
            </CapabilityNotice>
          )}
          {operations.fallbackDirPath !== null && (
            <CapabilityNotice title="暂时无法打开预设目录">
              预设目录位于：<span className="settings-monospace">{operations.fallbackDirPath}</span>
            </CapabilityNotice>
          )}

          <PresetSection title="内置" count={systemPresets.length}>
            {renderTiles(systemPresets, roster.authorable)}
          </PresetSection>

          <PresetSection
            title="自定义"
            count={userPresets.length}
            headerAction={
              roster.authorable && (
                <SettingsButton
                  variant="subtle"
                  icon={<Sparkles size={13} aria-hidden="true" />}
                  disabled={busy}
                  onClick={operations.launchAuthoringSession}
                >
                  让 Agent 协助创作
                </SettingsButton>
              )
            }
            emptyFallback={
              <div className="gp-preset-empty" role="status">
                <span className="gp-preset-empty__icon" aria-hidden="true">
                  <Sparkles size={16} />
                </span>
                <div className="gp-preset-empty__copy">
                  <strong>暂无自定义预设</strong>
                  <small>
                    {roster.authorable
                      ? '可点击右上角“让 Agent 协助创作”，或从内置预设复制一份快速起步。'
                      : '当前环境未开放自定义预设创作。'}
                  </small>
                </div>
              </div>
            }
          >
            {renderTiles(userPresets, roster.authorable)}
          </PresetSection>

          <PresetViewerModal viewer={operations.viewer} onClose={operations.closeViewer} />

          <PresetCopyModal
            source={operations.copySource}
            existingIds={existingIds}
            busy={operations.activeAction?.kind === 'copy'}
            error={operations.modalError}
            onCancel={operations.dismissCopy}
            onSubmit={(agentPreset, name) => {
              void operations.submitCopy(agentPreset, name)
            }}
          />

          <PresetDeleteModal
            preset={operations.deleteTarget}
            busy={operations.activeAction?.kind === 'remove'}
            error={operations.modalError}
            onCancel={operations.dismissDelete}
            onConfirm={() => {
              void operations.confirmDelete()
            }}
          />
        </>
      )}
    </div>
  )
}
