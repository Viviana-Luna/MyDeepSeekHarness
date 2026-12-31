/**
 * 空会话 Agent 预设选择器：从运行时读取真实预设目录，在空会话阶段呈现液态玻璃预设滑块，
 * 并在右侧并列放置独立的「ACP 智能体」下拉入口；原生会话开始后自动遵循核心锁定规则。
 * 运行在 renderer；仅维护异步请求代次，避免过期响应覆写当前会话状态。
 */
import { useEffect, useRef, useState } from 'react'
import { projectPathsOf, WORK_PROJECT_ID } from '../../../../../domain/project.ts'
import { normalizeAcpComparablePath } from '../../../../../features/acp/acp-types.ts'
import { useOptionalProjectWorkspace } from '../../../../../features/project-workspace/ProjectWorkspaceProvider.tsx'
import { resolveSessionProjectId } from '../../../../../features/project-workspace/workspace-project.ts'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../../../../hooks/useWorkspace.ts'
import type { WorkspaceSnapshot, WorkspaceStore } from '../../../../../models/workspace/store.ts'
import {
  parseAgentPresetRoster,
  type AgentPresetRoster,
} from '../../../../../features/settings/settings-model.ts'
import { AcpPresetTrigger } from './AcpPresetTrigger.tsx'
import { SessionPresetCompactTrigger } from './SessionPresetCompactTrigger.tsx'
import styles from './SessionPresetPicker.module.css'
import { SessionPresetPills } from './SessionPresetPills.tsx'

function resolvePresetProjectId(
  explicitProjectId: string | null,
  snapshot: WorkspaceSnapshot,
  sessionCwd: string | undefined,
): string | null {
  if (explicitProjectId !== null) return explicitProjectId
  if (snapshot.newSessionProjectId) return snapshot.newSessionProjectId
  const projects = snapshot.projects ?? []
  if (sessionCwd) {
    const target = normalizeAcpComparablePath(sessionCwd)
    if (
      snapshot.workProject?.cwd &&
      normalizeAcpComparablePath(snapshot.workProject.cwd) === target
    ) {
      return WORK_PROJECT_ID
    }
    const matched = projects.find(item =>
      projectPathsOf(item).some(entry => normalizeAcpComparablePath(entry.cwd) === target),
    )
    if (matched) return matched.id
  }
  if (snapshot.selectedProjectId) return snapshot.selectedProjectId
  return projects.find(item => item.source === 'workspace' || Boolean(item.cwd))?.id ?? null
}

function isNewSessionDraftReady(snapshot: WorkspaceSnapshot, hasSession: boolean): boolean {
  const draftProjectId = snapshot.newSessionProjectId ?? null
  if (hasSession || draftProjectId === null) return false
  if (draftProjectId === WORK_PROJECT_ID) {
    return snapshot.workProject !== null && snapshot.workProject !== undefined
  }
  return (snapshot.projects ?? []).some(
    item =>
      item.id === draftProjectId &&
      item.source === 'workspace' &&
      (snapshot.selectedProjectId === null ||
        snapshot.selectedProjectId === undefined ||
        snapshot.selectedProjectId === item.id),
  )
}

function resolveDisplayedPresetId(
  selected: string | undefined,
  roster: AgentPresetRoster | null,
): string | undefined {
  if (roster === null) return selected
  if (selected !== undefined && roster.presets.some(preset => preset.id === selected)) {
    return selected
  }
  return roster.presets.find(preset => preset.isDefault)?.id
}

async function applyAcpDraftNativePreset(input: {
  readonly store: WorkspaceStore
  readonly snapshot: WorkspaceSnapshot
  readonly session: WorkspaceSnapshot['sessions'][number] | undefined
  readonly currentPreset: string | undefined
  readonly agentPreset: string
  readonly draftReady: boolean
  readonly resolvedProjectId: string | null
  readonly createSession: ((projectId?: string, agentPreset?: string) => void) | undefined
}): Promise<void> {
  const {
    store,
    snapshot,
    session,
    currentPreset,
    agentPreset,
    draftReady,
    resolvedProjectId,
    createSession,
  } = input
  const sessionProjectId = session ? resolveSessionProjectId(snapshot, session.sessionId) : null
  const canReuseBlank =
    session !== undefined &&
    session.blank === true &&
    (resolvedProjectId === null || sessionProjectId === resolvedProjectId)
  if (canReuseBlank) {
    store.setView?.('conversation')
    if (agentPreset !== currentPreset) {
      await store.callHost('selectSessionAgentPreset', {
        sessionId: session.sessionId,
        agentPreset,
      })
      await store.refreshSessions()
    }
    return
  }
  if (
    draftReady &&
    (resolvedProjectId === null || snapshot.newSessionProjectId === resolvedProjectId)
  ) {
    store.setView?.('conversation')
    await store.ensureComposerSession(agentPreset)
    return
  }
  if (resolvedProjectId && createSession) {
    createSession(resolvedProjectId, agentPreset)
    return
  }
  store.setView?.('conversation')
}

function useAgentPresetRoster(input: {
  readonly store: WorkspaceStore
  readonly ready: boolean
  readonly selectedSessionId: string | null
  readonly pluginRevision: number
}) {
  const { store, ready, selectedSessionId, pluginRevision } = input
  const [roster, setRoster] = useState<AgentPresetRoster | null>(null)
  const [error, setError] = useState<string | null>(null)
  const generation = useRef(0)

  useEffect(() => {
    const current = ++generation.current
    setError(null)
    if (!ready || typeof store.callHost !== 'function') {
      setRoster(null)
      return
    }
    void store
      .callHost('listAgentPresets', {})
      .then(value => {
        if (current !== generation.current) return
        const result = parseAgentPresetRoster(value)
        if (result === null) throw new Error('无法读取 Agent 预设清单')
        setRoster(result)
      })
      .catch(cause => {
        if (current === generation.current)
          setError(cause instanceof Error ? cause.message : '读取预设失败')
      })
    return () => {
      generation.current += 1
    }
  }, [store, ready, selectedSessionId, pluginRevision])

  return { roster, error, setError }
}

/**
 * 渲染当前空会话的 Agent 预设选择器：
 * - `bar`（默认）：画布居中模式下的液态玻璃分段胶囊及右侧独立「ACP 智能体」入口；
 * - `compact`：贴底模式下的紧凑下拉胶囊，与输入框上方工作区/分支同行并靠右对齐。
 * 原生会话开始后自动遵循核心锁定规则禁用切换，ACP 草稿态下点击原生预设可切回普通会话。
 */
export function SessionPresetPicker({
  acpDraft = false,
  projectId = null,
  variant = 'bar',
}: {
  readonly acpDraft?: boolean
  readonly projectId?: string | null
  readonly variant?: 'bar' | 'compact'
} = {}) {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const projectWorkspace = useOptionalProjectWorkspace()
  const sessions = snapshot.sessions ?? []
  const session = sessions.find(item => item.sessionId === snapshot.selectedSessionId)
  const [saving, setSaving] = useState(false)
  const savingRequest = useRef<symbol | null>(null)
  const ready = snapshot.hostStatus?.kind === 'ready'
  const { roster, error, setError } = useAgentPresetRoster({
    store,
    ready,
    selectedSessionId: snapshot.selectedSessionId,
    pluginRevision: snapshot.pluginRevision,
  })

  useEffect(() => {
    setSaving(false)
    return () => {
      savingRequest.current = null
    }
  }, [ready, snapshot.selectedSessionId])

  const projected = session?.projections?.values?.agentPreset
  const selected = typeof projected === 'string' ? projected : session?.agentPreset
  const currentPreset = resolveDisplayedPresetId(selected, roster)
  const resolvedProjectId = resolvePresetProjectId(projectId, snapshot, session?.cwd)
  const draftReady = isNewSessionDraftReady(snapshot, session !== undefined)
  const awaitingIds = snapshot.awaitingResponseSessionIds ?? []
  const nativeLocked =
    !acpDraft &&
    !draftReady &&
    (session?.blank !== true || session.running || awaitingIds.includes(session.sessionId))
  const busy =
    !ready ||
    snapshot.creatingSession ||
    snapshot.sendingMessage ||
    snapshot.sendingNewSession === true ||
    nativeLocked
  const disabled = busy || roster === null

  const select = async (agentPreset: string) => {
    if (
      disabled ||
      savingRequest.current !== null ||
      (!acpDraft && session === undefined && !draftReady) ||
      (!acpDraft && agentPreset === selected)
    )
      return
    const request = Symbol()
    savingRequest.current = request
    setSaving(true)
    setError(null)
    try {
      if (acpDraft) {
        await applyAcpDraftNativePreset({
          store,
          snapshot,
          session,
          currentPreset: selected,
          agentPreset,
          draftReady,
          resolvedProjectId,
          createSession: projectWorkspace?.createSession,
        })
        return
      }
      if (session === undefined) {
        const createdId = await store.ensureComposerSession(agentPreset)
        if (createdId === null && savingRequest.current === request) {
          setError(store.getSnapshot?.()?.error ?? '切换预设失败')
        }
        return
      }
      await store.callHost('selectSessionAgentPreset', {
        sessionId: session.sessionId,
        agentPreset,
      })
      await store.refreshSessions()
    } catch (cause) {
      if (savingRequest.current === request)
        setError(cause instanceof Error ? cause.message : '切换预设失败')
    } finally {
      if (savingRequest.current === request) {
        savingRequest.current = null
        setSaving(false)
      }
    }
  }

  const menuSide = snapshot.settings?.emptyConversationPosition === 'bottom' ? 'top' : 'bottom'

  if (variant === 'compact') {
    return (
      <SessionPresetCompactTrigger
        roster={roster}
        selectedPresetId={acpDraft ? undefined : currentPreset}
        acpDraft={acpDraft}
        projectId={resolvedProjectId}
        disabled={disabled}
        acpDisabled={busy}
        saving={saving}
        error={error}
        onSelectPreset={id => {
          void select(id)
        }}
      />
    )
  }

  return (
    <section className={styles.preset} aria-label="会话预设">
      <div className={styles.row}>
        {roster !== null && (
          <SessionPresetPills
            roster={roster}
            selected={acpDraft ? undefined : currentPreset}
            disabled={disabled}
            saving={saving}
            menuSide={menuSide}
            onSelect={id => {
              void select(id)
            }}
          />
        )}
        <AcpPresetTrigger
          active={acpDraft}
          projectId={resolvedProjectId}
          disabled={busy}
          menuSide={menuSide}
        />
      </div>
      {error !== null && <p role="alert">{error}</p>}
    </section>
  )
}
