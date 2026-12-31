/**
 * 快捷键设置页：按分组展示并自定义 MyDSH 桌面快捷键，支持实时按键录制、冲突检测与一键恢复默认。
 * 运行在 renderer；录制期间会设置根文档标记并通知主进程暂停菜单加速键，卸载或失焦时自动复位。
 */
import { RotateCcw, Search, ShieldAlert } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { formatKillSwitchLabel, resolveKillSwitchShortcut } from '../../../../shared/automation.ts'
import {
  SHORTCUT_DEFINITIONS,
  SHORTCUT_GROUPS,
  defaultShortcutFor,
  findShortcutConflict,
  formatShortcutDisplay,
  keyboardEventToAccelerator,
  resolveBrowserPlatform,
  resolveShortcut,
  type DesktopShortcutOverrides,
  type ShortcutActionId,
  type ShortcutDefinition,
} from '../../../../shared/shortcuts.ts'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import {
  SettingsButton,
  SettingsInput,
  SettingsPanel,
  SettingsSection,
} from './SettingsPrimitives.tsx'
import './shortcuts-settings.css'

interface PendingConflict {
  readonly actionId: ShortcutActionId
  readonly candidate: string
  readonly conflicting: ShortcutDefinition
}

function currentPlatform(): string {
  return resolveBrowserPlatform()
}

function buildNextOverrides(options: {
  readonly current: DesktopShortcutOverrides
  readonly actionId: ShortcutActionId
  readonly value: string | null
  readonly platform: string
  readonly clearConflictId?: ShortcutActionId
}): DesktopShortcutOverrides {
  const { current, actionId, value, platform, clearConflictId } = options
  const next: DesktopShortcutOverrides = { ...current }
  if (clearConflictId !== undefined) {
    if (defaultShortcutFor(clearConflictId, platform) === null) delete next[clearConflictId]
    else next[clearConflictId] = null
  }
  if (value === defaultShortcutFor(actionId, platform)) {
    delete next[actionId]
  } else {
    next[actionId] = value
  }
  return next
}

function buildRecorderClass(isRecording: boolean, display: string): string {
  if (isRecording) return 'shortcut-recorder is-recording'
  return display === '' ? 'shortcut-recorder is-empty' : 'shortcut-recorder'
}

function ShortcutRow({
  definition,
  platform,
  effective,
  isCustom,
  isRecording,
  conflict,
  onStartRecord,
  onCancelRecord,
  onReset,
  onReplaceConflict,
  onDismissConflict,
}: {
  readonly definition: ShortcutDefinition
  readonly platform: string
  readonly effective: string | null
  readonly isCustom: boolean
  readonly isRecording: boolean
  readonly conflict: PendingConflict | null
  onStartRecord(): void
  onCancelRecord(): void
  onReset(): void
  onReplaceConflict(): void
  onDismissConflict(): void
}) {
  const display = formatShortcutDisplay(effective, platform)
  const buttonText = isRecording ? '请按下组合键…' : display || '未设置'
  const recorderClass = buildRecorderClass(isRecording, display)
  return (
    <SettingsPanel
      padding="none"
      subtle={!isRecording}
      highlighted={isRecording}
      className={isRecording ? 'shortcut-row is-recording' : 'shortcut-row'}
      data-shortcut-action={definition.id}
    >
      <div className="shortcut-row__copy">
        <strong>{definition.label}</strong>
        <span>{definition.description}</span>
      </div>
      <div className="shortcut-row__controls">
        <button
          type="button"
          className={recorderClass}
          aria-label={
            isRecording
              ? `正在录制“${definition.label}”快捷键，按 Esc 取消，按 Backspace 清除`
              : `设置“${definition.label}”快捷键（当前：${display || '未设置'}）`
          }
          onClick={() => {
            if (isRecording) onCancelRecord()
            else onStartRecord()
          }}
        >
          {buttonText}
        </button>
        {isCustom && (
          <SettingsButton
            variant="ghost"
            aria-label={`恢复“${definition.label}”默认快捷键`}
            title="恢复默认"
            icon={<RotateCcw size={13} aria-hidden="true" />}
            onClick={onReset}
          />
        )}
      </div>
      {conflict !== null && (
        <div className="shortcut-conflict-banner" role="alert">
          <span>
            按键 <strong>{formatShortcutDisplay(conflict.candidate, platform)}</strong> 已分配给「
            {conflict.conflicting.label}」，是否替换并清空原命令的快捷键？
          </span>
          <div className="shortcut-conflict-banner__actions">
            <SettingsButton variant="subtle" onClick={onDismissConflict}>
              取消
            </SettingsButton>
            <SettingsButton variant="primary" onClick={onReplaceConflict}>
              替换绑定
            </SettingsButton>
          </div>
        </div>
      )}
    </SettingsPanel>
  )
}

function useShortcutRecorder(options: {
  readonly recordingId: ShortcutActionId | null
  readonly platform: string
  readonly overrides: DesktopShortcutOverrides
  readonly onCommit: (actionId: ShortcutActionId, value: string | null) => void
  readonly onConflict: (conflict: PendingConflict) => void
  readonly onStop: () => void
}): void {
  const { recordingId, platform, overrides, onCommit, onConflict, onStop } = options
  useEffect(() => {
    if (recordingId === null) return
    document.documentElement.dataset.recordingShortcut = 'true'
    void window.dshDesktop?.settings?.setShortcutCapture?.(true).catch(() => undefined)
    const handleKeyDown = (event: KeyboardEvent) => {
      event.preventDefault()
      event.stopImmediatePropagation()
      if (event.key === 'Escape') {
        onStop()
        return
      }
      if (
        (event.key === 'Backspace' || event.key === 'Delete') &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !event.shiftKey
      ) {
        onCommit(recordingId, null)
        onStop()
        return
      }
      const accelerator = keyboardEventToAccelerator(event, platform)
      if (accelerator === null) return
      const conflicting = findShortcutConflict(recordingId, accelerator, overrides, platform)
      if (conflicting !== undefined) {
        onConflict({ actionId: recordingId, candidate: accelerator, conflicting })
        onStop()
        return
      }
      onCommit(recordingId, accelerator)
      onStop()
    }
    const handleBlur = () => {
      onStop()
    }
    window.addEventListener('keydown', handleKeyDown, true)
    window.addEventListener('blur', handleBlur)
    return () => {
      delete document.documentElement.dataset.recordingShortcut
      void window.dshDesktop?.settings?.setShortcutCapture?.(false).catch(() => undefined)
      window.removeEventListener('keydown', handleKeyDown, true)
      window.removeEventListener('blur', handleBlur)
    }
  }, [onCommit, onConflict, onStop, overrides, platform, recordingId])
}

function ReservedKillSwitchSection({ platform }: { readonly platform: string }) {
  return (
    <SettingsSection
      surface="bare"
      title="系统安全保留键"
      description="为确保桌面自动化接管期间随时可中止，急停快捷键保持固定不可清空。"
    >
      <SettingsPanel padding="none" subtle className="shortcut-row">
        <div className="shortcut-row__copy">
          <strong>
            <ShieldAlert
              size={14}
              aria-hidden="true"
              style={{ verticalAlign: '-2px', marginRight: 6 }}
            />
            停止桌面操控接管（急停）
          </strong>
          <span>在系统任意前台窗口按下即可立即中断浏览器与桌面自动化控制</span>
        </div>
        <span className="shortcut-readonly-badge">
          {formatKillSwitchLabel(resolveKillSwitchShortcut(platform))}
        </span>
      </SettingsPanel>
    </SettingsSection>
  )
}

/** 渲染「快捷键」设置页：支持搜索、录制绑定、冲突替换与恢复默认。 */
export function ShortcutsSettings() {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const platform = currentPlatform()
  const overrides = useMemo<DesktopShortcutOverrides>(
    () => snapshot.settings?.shortcuts ?? {},
    [snapshot.settings?.shortcuts],
  )
  const [query, setQuery] = useState('')
  const [recordingId, setRecordingId] = useState<ShortcutActionId | null>(null)
  const [conflict, setConflict] = useState<PendingConflict | null>(null)

  const commitBinding = useCallback(
    (actionId: ShortcutActionId, value: string | null, clearConflictId?: ShortcutActionId) => {
      const next = buildNextOverrides({
        current: overrides,
        actionId,
        value,
        platform,
        ...(clearConflictId === undefined ? {} : { clearConflictId }),
      })
      setConflict(null)
      void store.updateSettings({ shortcuts: next })
    },
    [overrides, platform, store],
  )

  const stopRecording = useCallback(() => {
    setRecordingId(null)
  }, [])

  useShortcutRecorder({
    recordingId,
    platform,
    overrides,
    onCommit: (actionId, value) => {
      commitBinding(actionId, value)
    },
    onConflict: pending => {
      setConflict(pending)
    },
    onStop: stopRecording,
  })

  const normalizedQuery = query.trim().toLocaleLowerCase()
  const hasCustomOverrides = Object.keys(overrides).length > 0
  const grouped = useMemo(() => {
    return SHORTCUT_GROUPS.map(group => {
      const items = SHORTCUT_DEFINITIONS.filter(definition => {
        if (definition.group !== group.id) return false
        if (normalizedQuery === '') return true
        const display = formatShortcutDisplay(
          resolveShortcut(definition.id, overrides, platform),
          platform,
        )
        return (
          definition.label.toLocaleLowerCase().includes(normalizedQuery) ||
          definition.description.toLocaleLowerCase().includes(normalizedQuery) ||
          display.toLocaleLowerCase().includes(normalizedQuery)
        )
      })
      return { ...group, items }
    }).filter(group => group.items.length > 0)
  }, [normalizedQuery, overrides, platform])

  return (
    <div className="settings-page" aria-labelledby="settings-shortcuts-title">
      <header className="settings-page__heading">
        <h2 id="settings-shortcuts-title">快捷键</h2>
        <p>
          点击任意快捷键进入录制态并直接按下新的组合键；按 Esc 取消录制，按 Backspace 清除绑定。
        </p>
      </header>

      <div className="shortcuts-toolbar">
        <SettingsInput
          clearable
          value={query}
          placeholder="搜索命令名称或按键…"
          aria-label="搜索快捷键"
          start={<Search size={14} aria-hidden="true" />}
          onValueChange={next => {
            setQuery(next)
          }}
        />
        <SettingsButton
          variant="subtle"
          disabled={!hasCustomOverrides}
          icon={<RotateCcw size={14} aria-hidden="true" />}
          onClick={() => {
            setRecordingId(null)
            setConflict(null)
            void store.updateSettings({ shortcuts: {} })
          }}
        >
          全部恢复默认
        </SettingsButton>
      </div>

      {grouped.length === 0 && <p className="shortcuts-empty">没有找到匹配的快捷键命令。</p>}

      {grouped.map(group => (
        <SettingsSection key={group.id} surface="bare" title={group.label}>
          <div className="shortcuts-list">
            {group.items.map(definition => {
              const effective = resolveShortcut(definition.id, overrides, platform)
              const isCustom = Object.hasOwn(overrides, definition.id)
              return (
                <ShortcutRow
                  key={definition.id}
                  definition={definition}
                  platform={platform}
                  effective={effective}
                  isCustom={isCustom}
                  isRecording={recordingId === definition.id}
                  conflict={conflict?.actionId === definition.id ? conflict : null}
                  onStartRecord={() => {
                    setConflict(null)
                    setRecordingId(definition.id)
                  }}
                  onCancelRecord={stopRecording}
                  onReset={() => {
                    commitBinding(definition.id, defaultShortcutFor(definition.id, platform))
                  }}
                  onReplaceConflict={() => {
                    if (conflict === null) return
                    commitBinding(conflict.actionId, conflict.candidate, conflict.conflicting.id)
                  }}
                  onDismissConflict={() => {
                    setConflict(null)
                  }}
                />
              )
            })}
          </div>
        </SettingsSection>
      ))}

      <ReservedKillSwitchSection platform={platform} />
    </div>
  )
}
