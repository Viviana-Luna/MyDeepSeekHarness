/**
 * 输入区底栏工具与提交操作区：装配加号快捷添加菜单（含附件、文件夹、文件引用、Plan 模式、命令与 Skill）、
 * 权限/模式/模型控制胶囊、命令执行指示器以及发送/停止操作按钮。
 * 运行在 renderer；受控展示组件，不持有跨会话持久状态或异步订阅。
 */
import {
  ArrowUp,
  AtSign,
  FolderPlus,
  Image,
  ListChecks,
  LoaderCircle,
  Paperclip,
  Sparkles,
  Square,
  Terminal,
} from 'lucide-react'
import type { RefObject } from 'react'
import { PluginActions } from '../../plugins/react.tsx'
import { ElasticPress } from '../../shared/ui/ElasticPress.tsx'
import { ModeSelector, ModelSelector, PermissionSelector } from './ComposerControls.tsx'
import { ComposerPlusMenu, type ComposerPlusMenuItem } from './ComposerPlusMenu.tsx'

/** 构造输入区左下角 `+` 菜单项所需的参数。 */
export interface PlusMenuBuilderInput {
  readonly sessionId: string | undefined
  readonly choosingAttachments: boolean
  readonly commandActive: boolean
  readonly planActive: boolean
  readonly planCommandAvailable: boolean
  readonly fileInputRef: RefObject<HTMLInputElement | null>
  readonly onClearDropError: () => void
  readonly onChooseImages: () => void
  readonly onChooseFolders: () => void
  readonly onTriggerFileReference: () => void
  readonly onTogglePlanMode: () => void
  readonly onOpenCommandCategory: (category: 'command' | 'skill') => void
}

/** `ComposerFooter` 组件属性。 */
export interface ComposerFooterProps {
  readonly sessionId: string | undefined
  readonly newSessionProjectId: string | null
  readonly hasSession: boolean
  readonly composerReady: boolean
  readonly hostReady: boolean
  readonly choosingAttachments: boolean
  readonly plusMenuOpen: boolean
  readonly pickerButtonRef: RefObject<HTMLButtonElement | null>
  readonly fileInputRef: RefObject<HTMLInputElement | null>
  readonly plusMenuItems: readonly ComposerPlusMenuItem[]
  readonly commandActive: boolean
  readonly commandName: string | null
  readonly replyActive: boolean
  readonly stoppingSessionId: string | null
  readonly sendDisabled: boolean
  readonly sendingBusy: boolean
  readonly onPlusMenuOpenChange: (open: boolean) => void
  readonly onImportFiles: (files: readonly File[]) => Promise<void>
  readonly onStop: () => void
  readonly onSend: () => void
}

/** 构造输入区 `+` 快捷菜单中的附件、引用、Plan 模式、命令与 Skill 操作项。 */
export function buildComposerPlusMenuItems(
  input: PlusMenuBuilderInput,
): readonly ComposerPlusMenuItem[] {
  return [
    {
      id: 'attach-images',
      label: '附加图片',
      icon: <Image size={15} aria-hidden="true" />,
      title: '附加图片（PNG、JPEG、WebP 或 GIF）',
      disabled: input.choosingAttachments,
      onSelect: () => {
        input.onClearDropError()
        input.onChooseImages()
      },
    },
    {
      id: 'attach-files',
      label: '附加文件',
      icon: <Paperclip size={15} aria-hidden="true" />,
      title: '选择本地文件或图片附加到当前消息',
      disabled: input.choosingAttachments,
      onSelect: () => {
        input.onClearDropError()
        input.fileInputRef.current?.click()
      },
    },
    {
      id: 'attach-folders',
      label: '附加文件夹',
      icon: <FolderPlus size={15} aria-hidden="true" />,
      title: '附加本地参考文件夹（生成有界目录树摘要并授予本会话只读参考范围）',
      disabled: input.choosingAttachments,
      onSelect: () => {
        input.onClearDropError()
        input.onChooseFolders()
      },
    },
    {
      id: 'mention-file',
      label: '引用项目文件',
      icon: <AtSign size={15} aria-hidden="true" />,
      shortcut: '@',
      title: '插入 @ 引用项目内文件或目录',
      onSelect: input.onTriggerFileReference,
    },
    {
      id: 'plan-mode',
      label: input.planActive ? '退出 Plan 模式' : 'Plan 模式',
      icon: <ListChecks size={15} aria-hidden="true" />,
      shortcut: '/plan',
      dividerBefore: true,
      disabled: input.sessionId === undefined || input.commandActive || !input.planCommandAvailable,
      title: input.planActive
        ? '退出只读规划模式，恢复正常执行'
        : '进入只读规划模式，先出方案再动手',
      onSelect: input.onTogglePlanMode,
    },
    {
      id: 'commands',
      label: '命令',
      icon: <Terminal size={15} aria-hidden="true" />,
      shortcut: '/',
      title: '浏览或搜索会话斜杠命令',
      onSelect: () => {
        input.onOpenCommandCategory('command')
      },
    },
    {
      id: 'skills',
      label: 'Skill',
      icon: <Sparkles size={15} aria-hidden="true" />,
      title: '选择适合当前任务的技能',
      onSelect: () => {
        input.onOpenCommandCategory('skill')
      },
    },
  ]
}

/** 渲染输入卡片底部的工具栏与模型/发送/停止操作区。 */
export function ComposerFooter({
  sessionId,
  newSessionProjectId,
  hasSession,
  composerReady,
  hostReady,
  choosingAttachments,
  plusMenuOpen,
  pickerButtonRef,
  fileInputRef,
  plusMenuItems,
  commandActive,
  commandName,
  replyActive,
  stoppingSessionId,
  sendDisabled,
  sendingBusy,
  onPlusMenuOpenChange,
  onImportFiles,
  onStop,
  onSend,
}: ComposerFooterProps) {
  const sessionControlsDisabled = !hasSession || !hostReady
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
            if (picked.length > 0) void onImportFiles(picked)
          }}
        />
        <ComposerPlusMenu
          open={plusMenuOpen}
          disabled={sessionControlsDisabled}
          busy={choosingAttachments}
          buttonRef={pickerButtonRef}
          items={plusMenuItems}
          onOpenChange={onPlusMenuOpenChange}
        />
        <PermissionSelector disabled={sessionControlsDisabled} />
        <ModeSelector disabled={sessionControlsDisabled} />
      </div>
      <div className="composer-actions">
        <PluginActions
          name="composer.actions"
          scopeKey={sessionId ?? `draft:${newSessionProjectId ?? 'no-project'}`}
        />
        <ModelSelector disabled={!composerReady || !hostReady} />
        {commandActive && commandName !== null && (
          <span
            className="composer-command-state"
            role="status"
            aria-label={`正在执行 /${commandName}`}
            title={`正在执行 /${commandName}`}
          >
            <LoaderCircle className="spin" size={15} aria-hidden="true" />
          </span>
        )}
        {replyActive ? (
          <ElasticPress hoverSwell>
            <button
              className="stop-button"
              type="button"
              aria-label="停止运行"
              title="停止运行"
              disabled={!hostReady || stoppingSessionId === sessionId}
              aria-busy={stoppingSessionId === sessionId}
              onClick={onStop}
            >
              <Square size={11} fill="currentColor" aria-hidden="true" />
            </button>
          </ElasticPress>
        ) : (
          <ElasticPress hoverSwell>
            <button
              className="send-button"
              type="button"
              aria-label="发送"
              disabled={sendDisabled}
              onClick={onSend}
            >
              {sendingBusy ? <LoaderCircle className="spin" size={17} /> : <ArrowUp size={19} />}
            </button>
          </ElasticPress>
        )}
      </div>
    </footer>
  )
}
