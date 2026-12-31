/**
 * 外观设置页：在 renderer 管理界面字体、步进字号、主题色、空会话引导位置与画布背景配置。
 * 所有桌面外观变更经工作台 Store 写入 Electron 主进程并即时投影到界面，不持有外部资源。
 */
import { Check, Minus, Palette, Plus } from 'lucide-react'
import { useEffect, useRef, useState, type KeyboardEvent } from 'react'

import {
  DEFAULT_DESKTOP_EMPTY_CONVERSATION_POSITION,
  DESKTOP_EMPTY_CONVERSATION_POSITIONS,
  DESKTOP_FONT_FAMILIES,
  DESKTOP_FONT_SIZE_RANGE,
  type DesktopEmptyConversationPosition,
} from '../../../../shared/appearance.ts'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import type { DesktopFontFamily } from '../../platform/contracts.ts'
import {
  ACCENT_PRESETS,
  FONT_PRESETS,
  accentContrastColor,
} from '../appearance/appearance-system.tsx'
import '../appearance/appearance.css'
import { CanvasBackgroundSection } from './CanvasBackgroundSection.tsx'
import {
  CapabilityNotice,
  SettingRow,
  SettingsSection,
  SettingsSelect,
} from './SettingsPrimitives.tsx'

const DECIMAL_NUMBER_TEXT = /^\s*-?\d+(?:\.\d+)?\s*$/u

const EMPTY_CONVERSATION_LABELS: Readonly<Record<DesktopEmptyConversationPosition, string>> = {
  center: '画布居中',
  bottom: '输入框上方',
}

function normalizeFontSize(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, Math.round(value)))
}

function tryParseNumericDraft(text: string): number | null {
  if (!DECIMAL_NUMBER_TEXT.test(text)) return null
  const num = Number(text.trim())
  return Number.isFinite(num) ? num : null
}

function useFontSizeStepper(options: {
  readonly value: number
  readonly minimum: number
  readonly maximum: number
  onCommit(next: number): void
}) {
  const { value, minimum, maximum, onCommit } = options
  const [draft, setDraft] = useState(() => String(value))
  const [committed, setCommitted] = useState(value)
  const committedRef = useRef(value)

  useEffect(() => {
    setDraft(String(value))
    setCommitted(value)
    committedRef.current = value
  }, [value])

  const commitNumeric = (candidate: number) => {
    const clamped = normalizeFontSize(candidate, minimum, maximum)
    setDraft(String(clamped))
    setCommitted(clamped)
    if (clamped === committedRef.current) return
    committedRef.current = clamped
    onCommit(clamped)
  }

  const commitDraft = () => {
    const parsed = tryParseNumericDraft(draft)
    if (parsed === null) {
      setDraft(String(committedRef.current))
      return
    }
    commitNumeric(parsed)
  }

  const stepBy = (delta: number) => {
    const base = tryParseNumericDraft(draft) ?? committedRef.current
    commitNumeric(base + delta)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    switch (event.key) {
      case 'ArrowUp':
        event.preventDefault()
        stepBy(1)
        return
      case 'ArrowDown':
        event.preventDefault()
        stepBy(-1)
        return
      case 'Home':
        event.preventDefault()
        commitNumeric(minimum)
        return
      case 'End':
        event.preventDefault()
        commitNumeric(maximum)
        return
      case 'Enter':
        event.preventDefault()
        commitDraft()
        return
      case 'Escape':
        if (draft !== String(committedRef.current)) {
          // 存在未提交草稿时先回退输入值，避免按键冒泡直接关闭外层设置弹窗。
          event.stopPropagation()
          setDraft(String(committedRef.current))
        }
        return
      default:
        return
    }
  }

  const parsed = tryParseNumericDraft(draft)
  const effective = parsed === null ? committed : normalizeFontSize(parsed, minimum, maximum)

  return { draft, setDraft, committed, effective, stepBy, commitDraft, handleKeyDown }
}

function FontSizeStepper({
  value,
  minimum,
  maximum,
  onCommit,
}: {
  readonly value: number
  readonly minimum: number
  readonly maximum: number
  onCommit(value: number): void
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  const stepper = useFontSizeStepper({ value, minimum, maximum, onCommit })

  return (
    <div className="font-size-control">
      <span className="font-size-control__range" aria-hidden="true">
        {minimum}–{maximum} px
      </span>
      <div className="font-size-stepper">
        <button
          className="font-size-stepper__button"
          type="button"
          aria-label="减小界面字号"
          disabled={stepper.effective <= minimum}
          onClick={() => {
            stepper.stepBy(-1)
          }}
        >
          <Minus size={13} aria-hidden="true" />
        </button>
        <div
          className="font-size-stepper__field"
          onClick={() => {
            inputRef.current?.focus()
          }}
        >
          <input
            ref={inputRef}
            className="font-size-stepper__input"
            type="text"
            inputMode="numeric"
            role="spinbutton"
            aria-label="界面字号"
            aria-valuemin={minimum}
            aria-valuemax={maximum}
            aria-valuenow={stepper.committed}
            aria-valuetext={`${String(stepper.committed)} px`}
            value={stepper.draft}
            onChange={event => {
              stepper.setDraft(event.currentTarget.value)
            }}
            onBlur={stepper.commitDraft}
            onKeyDown={stepper.handleKeyDown}
          />
          <span className="font-size-stepper__unit" aria-hidden="true">
            px
          </span>
        </div>
        <button
          className="font-size-stepper__button"
          type="button"
          aria-label="增大界面字号"
          disabled={stepper.effective >= maximum}
          onClick={() => {
            stepper.stepBy(1)
          }}
        >
          <Plus size={13} aria-hidden="true" />
        </button>
      </div>
    </div>
  )
}

function AccentColorPicker({
  accentColor,
  onSelect,
}: {
  readonly accentColor: string
  onSelect(color: string): void
}) {
  const lowerHex = accentColor.toLowerCase()
  const upperHex = accentColor.toUpperCase()
  const isBuiltinSwatch = ACCENT_PRESETS.some(preset => preset.value === lowerHex)

  return (
    <div className="accent-picker">
      <span className="accent-value-pill" aria-label={`当前主题色 ${upperHex}`}>
        <span
          className="accent-value-pill__swatch"
          style={{ backgroundColor: accentColor }}
          aria-hidden="true"
        />
        <code>{upperHex}</code>
      </span>
      <div className="accent-options" role="radiogroup" aria-label="主题色">
        {ACCENT_PRESETS.map(preset => {
          const selected = lowerHex === preset.value
          return (
            <button
              className={selected ? 'accent-option is-selected' : 'accent-option'}
              key={preset.value}
              type="button"
              role="radio"
              title={`${preset.label} · ${preset.value.toUpperCase()}`}
              aria-label={preset.label}
              aria-checked={selected}
              style={{
                backgroundColor: preset.value,
                color: accentContrastColor(preset.value),
              }}
              onClick={() => {
                onSelect(preset.value)
              }}
            >
              {selected && <Check size={12} strokeWidth={2.75} aria-hidden="true" />}
            </button>
          )
        })}
        <label
          className={isBuiltinSwatch ? 'accent-custom' : 'accent-custom is-selected'}
          title="自定义主题色"
        >
          <Palette size={13} aria-hidden="true" />
          <span className="visually-hidden">自定义主题色</span>
          <input
            aria-label="自定义主题色"
            type="color"
            value={accentColor}
            onChange={event => {
              onSelect(event.currentTarget.value)
            }}
          />
        </label>
      </div>
    </div>
  )
}

/** 渲染桌面「外观」设置页，包含字体排版、主题交互与画布背景分组。 */
export function AppearanceSettings() {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const settings = snapshot.settings

  if (settings === null) {
    return (
      <div className="settings-page" aria-labelledby="settings-appearance-title">
        <header className="settings-page__heading">
          <h2 id="settings-appearance-title">外观</h2>
        </header>
        <CapabilityNotice title="正在读取桌面外观">
          设置由 Electron 主进程校验并保存在本机。
        </CapabilityNotice>
      </div>
    )
  }

  return (
    <div className="settings-page settings-appearance" aria-labelledby="settings-appearance-title">
      <header className="settings-page__heading">
        <h2 id="settings-appearance-title">外观</h2>
        <p>管理 MyDSH 的画布背景、字体字号、主题色与交互细节。</p>
      </header>

      {snapshot.settingsError !== null && (
        <CapabilityNotice title="外观设置操作未完成" tone="error">
          {snapshot.settingsError}
        </CapabilityNotice>
      )}

      {settings.warning !== undefined && (
        <CapabilityNotice title="部分外观设置已安全回退" tone="warning">
          {settings.warning}
        </CapabilityNotice>
      )}

      <SettingsSection title="字体与排版">
        <SettingRow title="界面字体" description={FONT_PRESETS[settings.fontFamily].detail}>
          <SettingsSelect
            label="界面字体"
            value={settings.fontFamily}
            options={DESKTOP_FONT_FAMILIES.map(id => ({
              value: id,
              label: FONT_PRESETS[id].label,
            }))}
            onChange={value => {
              void store.updateSettings({ fontFamily: value as DesktopFontFamily })
            }}
          />
        </SettingRow>
        <SettingRow title="界面字号" description="同步调整标题、正文、控件和辅助信息。">
          <FontSizeStepper
            value={settings.fontSize}
            minimum={DESKTOP_FONT_SIZE_RANGE.minimum}
            maximum={DESKTOP_FONT_SIZE_RANGE.maximum}
            onCommit={fontSize => {
              void store.updateSettings({ fontSize })
            }}
          />
        </SettingRow>
      </SettingsSection>

      <SettingsSection title="主题与交互">
        <SettingRow title="主题色" description="用于主要按钮、选中状态与交互高亮。">
          <AccentColorPicker
            accentColor={settings.accentColor}
            onSelect={accentColor => {
              void store.updateSettings({ accentColor })
            }}
          />
        </SettingRow>
        <SettingRow
          title="空会话引导位置"
          description="控制空白对话的预设与 ACP 选择器位置；设为输入框上方时隐藏提示文字，避免遮挡背景图片主体。"
        >
          <SettingsSelect
            label="空会话引导位置"
            value={
              settings.emptyConversationPosition ?? DEFAULT_DESKTOP_EMPTY_CONVERSATION_POSITION
            }
            options={DESKTOP_EMPTY_CONVERSATION_POSITIONS.map(position => ({
              value: position,
              label: EMPTY_CONVERSATION_LABELS[position],
            }))}
            onChange={value => {
              void store.updateSettings({
                emptyConversationPosition: value as DesktopEmptyConversationPosition,
              })
            }}
          />
        </SettingRow>
      </SettingsSection>

      <CanvasBackgroundSection settings={settings} />
    </div>
  )
}
