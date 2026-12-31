/**
 * ACP 输入区子部件集合：拆分审批卡片栈、待发图片缩略条、底栏工具条与输入区悬浮提示，
 * 让 `AcpComposer` 主体专注草稿生命周期、命令面板与消息提交编排。
 * 运行在 renderer；无独立持久化状态。
 */
import {
  ArrowUp,
  FileText,
  Folder,
  FolderPlus,
  Image,
  LoaderCircle,
  Paperclip,
  Square,
  Terminal,
  X,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AppAlert } from '../../shared/ui/AppAlert.tsx'
import { ElasticPress } from '../../shared/ui/ElasticPress.tsx'
import { ImagePreviewLightbox } from '../../shared/ui/ImagePreviewLightbox.tsx'
import { ComposerPlusMenu, type ComposerPlusMenuItem } from '../composer/ComposerPlusMenu.tsx'
import { AcpAuthActions } from './AcpAuthActions.tsx'
import { AcpModeSelector, AcpModelSelector } from './AcpComposerControls.tsx'
import { AcpInteractionCard, AcpPermissionCard } from './AcpPermissionCard.tsx'
import { AcpQuestionCard } from './AcpQuestionCard.tsx'
import { useAcp } from './AcpProvider.tsx'
import {
  isAcpAuthErrorMessage,
  type AcpFolderAttachment,
  type AcpImageAttachment,
  type AcpInteractionAnswerItem,
  type AcpOptionItem,
  type AcpPendingFileAttachment,
  type AcpPermissionRequest,
  type AcpSessionSummary,
  type AcpUserInteractionRequest,
} from './acp-types.ts'
import { formatAcpAttachmentSize } from './useAcpComposerAttachments.ts'

/** ACP 输入区当前解析出的模型、推理强度与权限模式展示选择集。 */
export interface AcpComposerControlSelections {
  readonly currentModeId: string | null
  readonly availableModes: readonly AcpOptionItem[]
  readonly currentModelId: string | null
  readonly availableModels: readonly AcpOptionItem[]
  readonly currentThoughtLevelId: string | null
  readonly defaultThoughtLevelId: string | null
  readonly availableThoughtLevels: readonly AcpOptionItem[]
  readonly turbo: boolean
}

/** 在输入框上方叠放待确认的 ACP 权限卡、ACP 选择/表单提问卡与 MyDSH 外围工具确认卡。 */
export function AcpApprovalStack(props: {
  readonly sessionId: string
  readonly pendingPermissions: readonly AcpPermissionRequest[]
  readonly pendingInteractions: readonly AcpUserInteractionRequest[]
}) {
  const { sessionId, pendingPermissions, pendingInteractions } = props
  const acp = useAcp()
  if (pendingPermissions.length === 0 && pendingInteractions.length === 0) return null
  const hasQuestionCard = pendingInteractions.some(item => item.source === 'acp-elicitation')
  return (
    <div
      className={
        hasQuestionCard ? 'acp-approval-stack acp-approval-stack--question' : 'acp-approval-stack'
      }
    >
      {pendingPermissions.map(request => (
        <AcpPermissionCard
          key={request.requestId}
          request={request}
          onRespond={optionId => acp.answerPermission(sessionId, request.requestId, optionId)}
        />
      ))}
      {pendingInteractions.map(request => {
        const handleSubmit = (cancelled: boolean, answers: readonly AcpInteractionAnswerItem[]) =>
          acp.answerInteraction({
            sessionId,
            interactionId: request.interactionId,
            cancelled,
            answers,
          })
        if (request.source === 'acp-elicitation') {
          return (
            <AcpQuestionCard
              key={request.interactionId}
              request={request}
              onSubmit={handleSubmit}
            />
          )
        }
        return (
          <AcpInteractionCard
            key={request.interactionId}
            request={request}
            onSubmit={handleSubmit}
          />
        )
      })}
    </div>
  )
}

function AcpComposerSubmitButton(props: {
  readonly isRunning: boolean
  readonly sessionId: string | null
  readonly hostReady: boolean
  readonly canSend: boolean
  readonly creating: boolean
  readonly onCancel: (sessionId: string) => void
  readonly onSubmit: () => void
}) {
  const { isRunning, sessionId, hostReady, canSend, creating, onCancel, onSubmit } = props
  if (isRunning && sessionId !== null) {
    return (
      <>
        {canSend && (
          <ElasticPress hoverSwell>
            <button
              className="send-button"
              type="button"
              aria-label="加入待发队列"
              title="加入待发队列（Enter）"
              onClick={onSubmit}
            >
              <ArrowUp size={19} aria-hidden="true" />
            </button>
          </ElasticPress>
        )}
        <ElasticPress hoverSwell>
          <button
            className="stop-button"
            type="button"
            aria-label="停止当前 ACP 轮次"
            title="停止运行"
            disabled={!hostReady}
            onClick={() => onCancel(sessionId)}
          >
            <Square size={11} fill="currentColor" aria-hidden="true" />
          </button>
        </ElasticPress>
      </>
    )
  }
  return (
    <ElasticPress hoverSwell>
      <button
        className="send-button"
        type="button"
        aria-label="发送给 ACP 引擎"
        title="发送"
        disabled={!canSend}
        onClick={onSubmit}
      >
        {creating ? (
          <LoaderCircle className="spin" size={17} aria-hidden="true" />
        ) : (
          <ArrowUp size={19} aria-hidden="true" />
        )}
      </button>
    </ElasticPress>
  )
}

/** 渲染待发送的图片附件预览列表与单张移除按钮，点击缩略图可在灯箱中放大查看。 */
export function AcpComposerAttachmentsList(props: {
  readonly items: readonly AcpImageAttachment[]
  readonly onRemove: (index: number) => void
}) {
  const { items, onRemove } = props
  const [previewIndex, setPreviewIndex] = useState<number | null>(null)
  useEffect(() => {
    if (items.length === 0) setPreviewIndex(null)
  }, [items.length])
  const previewItems = useMemo(
    () =>
      items.map(attachment => ({
        src: `data:${attachment.mediaType};base64,${attachment.base64}`,
        name: attachment.name,
        meta: formatAcpAttachmentSize(attachment.bytes),
      })),
    [items],
  )
  if (items.length === 0) return null
  return (
    <>
      <ul className="composer-attachments" aria-label="待发送图片">
        {items.map((attachment, index) => (
          <li
            key={`${attachment.name}:${String(index)}`}
            title={`${attachment.name} · ${formatAcpAttachmentSize(attachment.bytes)} · 点击放大查看`}
          >
            <button
              type="button"
              className="composer-attachment-preview"
              aria-label={`放大查看图片 ${attachment.name}`}
              onClick={() => setPreviewIndex(index)}
            >
              <img
                src={`data:${attachment.mediaType};base64,${attachment.base64}`}
                alt={attachment.name}
              />
            </button>
            <button
              type="button"
              aria-label={`移除附件 ${attachment.name}`}
              title="移除图片"
              onClick={() => {
                setPreviewIndex(null)
                onRemove(index)
              }}
            >
              <X size={13} aria-hidden="true" />
            </button>
          </li>
        ))}
      </ul>
      <ImagePreviewLightbox
        items={previewItems}
        index={previewIndex}
        onClose={() => setPreviewIndex(null)}
      />
    </>
  )
}

function formatFileUploadStatus(file: AcpPendingFileAttachment): string {
  if (file.status === 'uploading') return '正在上传…'
  if (file.status === 'ready') return '已就绪'
  return file.error ?? '上传失败'
}

/** 渲染待发送的普通文件附件列表，支持展示上传状态、失败重试与单项移除。 */
export function AcpComposerFileAttachmentsList(props: {
  readonly items: readonly AcpPendingFileAttachment[]
  readonly onRetry: (id: string) => void
  readonly onRemove: (id: string) => void
}) {
  const { items, onRetry, onRemove } = props
  if (items.length === 0) return null
  return (
    <ul className="composer-file-attachments" aria-label="待发送文件">
      {items.map(file => (
        <li key={file.id} data-upload-status={file.status} title={file.error ?? file.name}>
          <FileText size={18} aria-hidden="true" />
          <div>
            <strong>{file.name}</strong>
            <small>
              {formatAcpAttachmentSize(file.bytes)} · {formatFileUploadStatus(file)}
            </small>
          </div>
          {file.status === 'error' && (
            <button
              type="button"
              aria-label={`重试上传 ${file.name}`}
              onClick={() => onRetry(file.id)}
            >
              重试
            </button>
          )}
          <button
            type="button"
            aria-label={`移除附件 ${file.name}`}
            title="移除文件"
            onClick={() => onRemove(file.id)}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </li>
      ))}
    </ul>
  )
}

/** 渲染待发送的文件夹附件芯片列表，展示目录名称、条目统计与移除按钮。 */
export function AcpComposerFolderAttachmentsList(props: {
  readonly items: readonly AcpFolderAttachment[]
  readonly onRemove: (id: string) => void
}) {
  const { items, onRemove } = props
  if (items.length === 0) return null
  return (
    <ul className="composer-file-attachments" aria-label="待发送文件夹">
      {items.map(folder => (
        <li
          key={folder.id}
          data-upload-status="ready"
          title={`${folder.path} · ${String(folder.entryCount)} 项${folder.truncated ? '+' : ''}`}
        >
          <Folder size={18} aria-hidden="true" />
          <div>
            <strong>{folder.name}</strong>
            <small>
              文件夹 · {String(folder.entryCount)} 项{folder.truncated ? '+' : ''}
            </small>
          </div>
          <button
            type="button"
            aria-label={`移除文件夹 ${folder.name}`}
            title="移除文件夹"
            onClick={() => onRemove(folder.id)}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </li>
      ))}
    </ul>
  )
}

function buildAcpPlusMenuItems(input: {
  readonly attaching: boolean
  readonly onChooseImages: () => void
  readonly onChooseFiles: () => void
  readonly onChooseFolders: () => void
  readonly onOpenPalette: () => void
}): readonly ComposerPlusMenuItem[] {
  return [
    {
      id: 'attach-images',
      label: '附加图片',
      icon: <Image size={15} aria-hidden="true" />,
      title: '附加图片（支持直接粘贴截图或拖入 PNG、JPEG、WebP、GIF）',
      disabled: input.attaching,
      onSelect: input.onChooseImages,
    },
    {
      id: 'attach-files',
      label: '附加文件',
      icon: <Paperclip size={15} aria-hidden="true" />,
      title: '选择本地文件或图片附加到当前消息',
      disabled: input.attaching,
      onSelect: input.onChooseFiles,
    },
    {
      id: 'attach-folders',
      label: '附加文件夹',
      icon: <FolderPlus size={15} aria-hidden="true" />,
      title: '选择本地文件夹附加到当前消息（注入目录树摘要与目录资源链接）',
      disabled: input.attaching,
      onSelect: input.onChooseFolders,
    },
    {
      id: 'commands',
      label: '斜杠命令',
      icon: <Terminal size={15} aria-hidden="true" />,
      shortcut: '/',
      dividerBefore: true,
      title: '浏览或搜索 ACP 斜杠命令（输入 / 快速呼出）',
      onSelect: input.onOpenPalette,
    },
  ]
}

/** 渲染 ACP 输入区底部工具栏（统一 `+` 菜单、权限模式、模型选择与发送/停止按钮）。 */
export function AcpComposerFooter(props: {
  readonly sessionId: string | null
  readonly summary: AcpSessionSummary | undefined
  readonly selections: AcpComposerControlSelections
  readonly hostReady: boolean
  readonly isClosed: boolean
  readonly isDraft: boolean
  readonly isStarting: boolean
  readonly isRunning: boolean
  readonly canAttach: boolean
  readonly attaching: boolean
  readonly canSend: boolean
  readonly plusMenuOpen: boolean
  readonly pickerButtonRef: { readonly current: HTMLButtonElement | null }
  readonly onPlusMenuOpenChange: (open: boolean) => void
  readonly onOpenPalette: () => void
  readonly onChooseImages: () => void
  readonly onChooseFolders?: (() => void) | undefined
  readonly onPickFiles?: ((files: readonly File[]) => void) | undefined
  readonly onSubmit: () => void
}) {
  const {
    sessionId,
    summary,
    selections,
    hostReady,
    isClosed,
    isDraft,
    isStarting,
    isRunning,
    canAttach,
    attaching,
    canSend,
    plusMenuOpen,
    pickerButtonRef,
    onPlusMenuOpenChange,
    onOpenPalette,
    onChooseImages,
    onChooseFolders,
    onPickFiles,
    onSubmit,
  } = props
  const acp = useAcp()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const controlsDisabled = !hostReady || isClosed || (isDraft && acp.busy)
  const plusItems = useMemo(
    () =>
      buildAcpPlusMenuItems({
        attaching,
        onChooseImages,
        onChooseFiles: () => {
          fileInputRef.current?.click()
        },
        onChooseFolders: () => {
          onChooseFolders?.()
        },
        onOpenPalette,
      }),
    [attaching, onChooseFolders, onChooseImages, onOpenPalette],
  )
  return (
    <footer>
      <div className="composer-tools">
        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          aria-hidden="true"
          tabIndex={-1}
          onChange={event => {
            const picked = Array.from(event.currentTarget.files ?? [])
            event.currentTarget.value = ''
            if (picked.length > 0) onPickFiles?.(picked)
          }}
        />
        <ComposerPlusMenu
          open={plusMenuOpen}
          disabled={!canAttach}
          busy={attaching}
          buttonRef={pickerButtonRef}
          title="添加文件、图片或斜杠命令"
          items={plusItems}
          onOpenChange={onPlusMenuOpenChange}
        />
        <AcpModeSelector
          sessionKey={sessionId ?? 'draft'}
          currentModeId={selections.currentModeId}
          modes={selections.availableModes}
          turbo={selections.turbo}
          disabled={controlsDisabled}
          onSelectMode={modeId => {
            if (summary) {
              void acp.changeMode(summary.id, modeId)
            } else {
              acp.setDraftTurbo(false)
              acp.setDraftModeId(modeId)
            }
          }}
          onToggleTurbo={enabled => {
            if (summary) void acp.changeTurbo(summary.id, enabled)
            else acp.setDraftTurbo(enabled)
          }}
        />
      </div>
      <div className="composer-actions">
        <AcpModelSelector
          currentModelId={selections.currentModelId}
          models={selections.availableModels}
          currentThoughtLevelId={selections.currentThoughtLevelId}
          defaultThoughtLevelId={selections.defaultThoughtLevelId}
          thoughtLevels={selections.availableThoughtLevels}
          disabled={controlsDisabled}
          onSelect={(modelId, thoughtLevelId) => {
            if (summary) {
              void acp.changeModelSelection(summary.id, modelId, thoughtLevelId)
            } else {
              acp.setDraftModelId(modelId)
              acp.setDraftThoughtLevelId(thoughtLevelId)
            }
          }}
        />
        <AcpComposerSubmitButton
          isRunning={isRunning}
          sessionId={sessionId}
          hostReady={hostReady}
          canSend={canSend}
          creating={isStarting || (isDraft && acp.busy)}
          onCancel={id => {
            void acp.cancelTurn(id)
          }}
          onSubmit={onSubmit}
        />
      </div>
    </footer>
  )
}

/** 渲染 ACP 输入区的拖入文件覆盖提示与操作错误浮条（遇到鉴权失效时内嵌重新登录按钮）。 */
export function AcpComposerDockAlerts(props: {
  readonly dragging: boolean
  readonly alertMessage: string | null
  readonly profileId?: string | null | undefined
  readonly sessionId?: string | null | undefined
  readonly onDismiss: () => void
}) {
  const { dragging, alertMessage, profileId, sessionId, onDismiss } = props
  const acp = useAcp()
  const targetProfileId = profileId ?? acp.selectedProfileId
  const profile = acp.profiles.find(item => item.id === targetProfileId) ?? acp.profiles[0] ?? null
  const probe = profile ? acp.probes[profile.id] : undefined
  const isAuthenticating = profile !== null && acp.authenticatingProfileId === profile.id
  const showRelogin =
    alertMessage !== null &&
    profile !== null &&
    acp.authenticateProfile !== undefined &&
    acp.cancelAuthentication !== undefined &&
    (isAuthenticating || isAcpAuthErrorMessage(alertMessage))
  return (
    <>
      {dragging &&
        createPortal(
          <div className="composer-drop-target" role="status">
            松开以附加文件、图片或文件夹
          </div>,
          document.body,
        )}
      {alertMessage && (
        <div className="acp-dock-alert">
          <AppAlert tone="error" title="ACP 操作提示" onClose={onDismiss}>
            <span>{alertMessage}</span>
            {showRelogin && profile && (
              <span className="acp-dock-alert__actions">
                <AcpAuthActions
                  profile={profile}
                  probe={probe}
                  mode="relogin"
                  isAuthenticating={isAuthenticating}
                  onAuthenticate={methodId => {
                    void acp.authenticateProfile?.(profile.id, {
                      methodId,
                      sessionId: sessionId ?? null,
                    })
                  }}
                  onCancelAuth={() => {
                    acp.cancelAuthentication?.(profile.id)
                  }}
                />
              </span>
            )}
          </AppAlert>
        </div>
      )}
    </>
  )
}
