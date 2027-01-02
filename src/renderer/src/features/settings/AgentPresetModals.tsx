/**
 * Agent 预设管理弹窗组：在 renderer 提供预设只读预览弹窗、复制表单弹窗与危险删除确认弹窗。
 * 预览弹窗拥有剪贴板复制反馈定时器，在切换预览对象或组件卸载时统一清除。
 */
import { Modal } from 'antd'
import { AlertTriangle, Check, Copy } from 'lucide-react'
import { GlassForm } from 'my-liquid-glass-ui'
import { useEffect, useRef, useState } from 'react'

import { writeClipboard } from '../conversation/clipboard.ts'
import type { AgentPresetEntry } from './settings-model.ts'
import { CapabilityNotice, SettingsButton, SettingsInput } from './SettingsPrimitives.tsx'

/** 运行核心返回的单个 Agent 预设只读文档结构。 */
export interface PresetDocument {
  readonly agentPreset: string
  readonly trust: 'system' | 'user'
  readonly content: string
  readonly name?: string
  readonly description?: string
}

interface PresetSlugValidation {
  readonly valid: boolean
  readonly message: string
  readonly isError: boolean
}

const VALID_PRESET_SLUG = /^[a-z0-9][a-z0-9-]*$/u
const COPY_FEEDBACK_DURATION_MS = 2_000

function cleanPresetSlug(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9-]/gu, '')
}

function inspectPresetSlug(slug: string, takenIds: ReadonlySet<string>): PresetSlugValidation {
  if (slug === '') {
    return {
      valid: false,
      message: '仅支持小写字母、数字和连字符，且需以字母或数字开头。',
      isError: false,
    }
  }
  if (!VALID_PRESET_SLUG.test(slug)) {
    return {
      valid: false,
      message: '预设 ID 必须以小写字母或数字开头，不能以连字符开头。',
      isError: true,
    }
  }
  if (takenIds.has(slug)) {
    return {
      valid: false,
      message: '该预设 ID 已存在，请更换其他标识。',
      isError: true,
    }
  }
  return {
    valid: true,
    message: '可用作本地自定义预设的目录标识。',
    isError: false,
  }
}

function useTemporaryClipboardCopy(resetKey: unknown) {
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearTimer = () => {
    if (timeoutRef.current !== null) {
      clearTimeout(timeoutRef.current)
      timeoutRef.current = null
    }
  }

  useEffect(() => {
    setCopied(false)
    setError(null)
    clearTimer()
    return clearTimer
  }, [resetKey])

  const copyText = async (content: string) => {
    setError(null)
    const ok = await writeClipboard(content)
    if (!ok) {
      setError('无法写入剪贴板，请手动选中下方内容复制。')
      return
    }
    setCopied(true)
    clearTimer()
    timeoutRef.current = setTimeout(() => {
      setCopied(false)
      timeoutRef.current = null
    }, COPY_FEEDBACK_DURATION_MS)
  }

  return { copied, error, copyText }
}

/** 渲染 Agent 预设只读预览弹窗，支持行数统计与一键复制定义内容。 */
export function PresetViewerModal({
  viewer,
  onClose,
}: {
  readonly viewer: PresetDocument | null
  onClose(): void
}) {
  const clipboard = useTemporaryClipboardCopy(viewer)
  const titleText = viewer?.name ?? viewer?.agentPreset ?? '预设定义'
  const sourceBadge = viewer?.trust === 'system' ? '内置' : '自定义'
  const totalLines = viewer === null ? 0 : viewer.content.split(/\r?\n/u).length

  return (
    <Modal
      open={viewer !== null}
      centered
      destroyOnHidden
      width="min(680px, calc(100vw - 32px))"
      classNames={{
        container: 'mydsh-glass-dialog',
        mask: 'mydsh-glass-mask',
      }}
      focusable={{ trap: true, focusTriggerAfterClose: true }}
      title={
        <div className="gp-viewer-modal-title">
          <strong>{titleText}</strong>
          {viewer !== null && (
            <span className="gp-preset-trust-badge" data-trust={viewer.trust}>
              {sourceBadge}
            </span>
          )}
          <span className="gp-viewer-readonly-tag">只读</span>
        </div>
      }
      footer={<SettingsButton onClick={onClose}>关闭</SettingsButton>}
      onCancel={onClose}
    >
      {viewer !== null && (
        <div className="gp-viewer-modal-body">
          {viewer.description !== undefined && (
            <p className="gp-viewer-modal-desc">{viewer.description}</p>
          )}
          {clipboard.error !== null && (
            <p className="settings-inline-error" role="alert">
              {clipboard.error}
            </p>
          )}
          <div className="gp-viewer-code-frame">
            <div className="gp-viewer-code-toolbar">
              <div className="gp-viewer-code-meta">
                <code>{viewer.agentPreset}</code>
                <span>{totalLines} 行</span>
              </div>
              <SettingsButton
                variant={clipboard.copied ? 'primary' : 'subtle'}
                icon={
                  clipboard.copied ? (
                    <Check size={13} aria-hidden="true" />
                  ) : (
                    <Copy size={13} aria-hidden="true" />
                  )
                }
                onClick={() => {
                  void clipboard.copyText(viewer.content)
                }}
              >
                {clipboard.copied ? '已复制' : '复制内容'}
              </SettingsButton>
            </div>
            <pre className="gp-viewer-code-scroll">
              <code>{viewer.content}</code>
            </pre>
          </div>
        </div>
      )}
    </Modal>
  )
}

/** 渲染复制 Agent 预设的表单弹窗，实时规范化 ID 并校验唯一性。 */
export function PresetCopyModal({
  source,
  existingIds,
  busy,
  error,
  onCancel,
  onSubmit,
}: {
  readonly source: AgentPresetEntry | null
  readonly existingIds: ReadonlySet<string>
  readonly busy: boolean
  readonly error: string | null
  onCancel(): void
  onSubmit(agentPreset: string, name: string): void
}) {
  const [slug, setSlug] = useState('')
  const [displayName, setDisplayName] = useState('')

  useEffect(() => {
    if (source === null) {
      setSlug('')
      setDisplayName('')
      return
    }
    setSlug(cleanPresetSlug(`${source.id}-copy`))
    setDisplayName(`${source.name ?? source.id} 副本`)
  }, [source])

  const check = inspectPresetSlug(slug, existingIds)
  const submittable = source !== null && !busy && check.valid
  const sourceLabel = source?.name ?? source?.id ?? ''

  const handleConfirm = () => {
    if (!submittable) return
    onSubmit(slug, displayName.trim())
  }

  return (
    <Modal
      open={source !== null}
      centered
      destroyOnHidden
      width="min(460px, calc(100vw - 32px))"
      classNames={{
        container: 'mydsh-glass-dialog',
        mask: 'mydsh-glass-mask',
      }}
      focusable={{ trap: true, focusTriggerAfterClose: true }}
      title={`复制“${sourceLabel}”`}
      okText="创建副本"
      cancelText="取消"
      okButtonProps={{
        icon: <Copy size={14} aria-hidden="true" />,
        disabled: !submittable,
      }}
      cancelButtonProps={{ disabled: busy }}
      confirmLoading={busy}
      onCancel={onCancel}
      onOk={handleConfirm}
    >
      <GlassForm
        as="form"
        surface="field"
        className="gp-copy-modal-form"
        onSubmit={event => {
          event.preventDefault()
          handleConfirm()
        }}
      >
        <p className="gp-copy-modal-lead">
          复制会保留整个预设目录及其中的配置，创建后可在本地目录中自由编辑。
        </p>

        <div className="gp-form-field">
          <label htmlFor="preset-copy-id">预设 ID</label>
          <SettingsInput
            id="preset-copy-id"
            value={slug}
            placeholder="my-preset"
            status={check.isError ? 'error' : ''}
            disabled={busy}
            autoComplete="off"
            spellCheck={false}
            onValueChange={next => {
              setSlug(cleanPresetSlug(next))
            }}
          />
          <small className={check.isError ? 'gp-form-hint gp-form-hint--error' : 'gp-form-hint'}>
            {check.message}
          </small>
        </div>

        <div className="gp-form-field">
          <label htmlFor="preset-copy-name">显示名称（可选）</label>
          <SettingsInput
            id="preset-copy-name"
            value={displayName}
            maxLength={160}
            placeholder="留空则使用预设 ID"
            disabled={busy}
            onValueChange={setDisplayName}
          />
        </div>

        {error !== null && (
          <CapabilityNotice title="复制未完成" tone="error">
            {error}
          </CapabilityNotice>
        )}
      </GlassForm>
    </Modal>
  )
}

/** 渲染删除本地自定义预设的危险确认弹窗。 */
export function PresetDeleteModal({
  preset,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  readonly preset: AgentPresetEntry | null
  readonly busy: boolean
  readonly error: string | null
  onCancel(): void
  onConfirm(): void
}) {
  const titleName = preset?.name ?? preset?.id ?? ''

  return (
    <Modal
      open={preset !== null}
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
          <span>删除“{titleName}”？</span>
        </span>
      }
      okText="确认删除"
      cancelText="取消"
      okButtonProps={{ danger: true, disabled: busy }}
      cancelButtonProps={{ disabled: busy }}
      confirmLoading={busy}
      onCancel={onCancel}
      onOk={onConfirm}
    >
      <div className="gp-danger-modal-body">
        <p>
          这将永久移除本地自定义预设目录
          {preset !== null && (
            <>
              （<code className="gp-inline-code">{preset.id}</code>）
            </>
          )}
          ，删除后无法恢复。内置预设不受影响。
        </p>
        {error !== null && (
          <CapabilityNotice title="删除未完成" tone="error">
            {error}
          </CapabilityNotice>
        )}
      </div>
    </Modal>
  )
}
