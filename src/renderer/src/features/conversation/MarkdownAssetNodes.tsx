/**
 * 对话 Markdown 资产节点与图片源解析辅助：渲染项目外受控资产引用（支持图片灯箱预览与文件管理器定位）
 * 以及 Markdown `<img>` 受控来源解析（按完整内容哈希区分 Data URL，仅放行项目内与本轮产出的本地图片）。
 * 运行在 renderer；不持有全局缓存或长连接。
 */
import { File, FileCode2, FileImage, FileText, type LucideIcon } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { isLikelyImagePath } from '../../../../shared/chat-assets.ts'
import type { DesktopImageAttachment } from '../../../../shared/image-attachments.ts'
import { getDesktopBridge } from '../../services/desktop.ts'
import {
  ImagePreviewLightbox,
  revealInFolderLabel,
  type ImagePreviewItem,
} from '../../shared/ui/ImagePreviewLightbox.tsx'
import type { ChatMediaSource } from './ChatInlineImage.tsx'
import styles from './ConversationView.module.css'
import {
  parseFileLink,
  parseFileUri,
  projectRelativeFilePath,
  resolveExternalAssetMention,
} from './file-links.ts'

const CODE_FILE =
  /\.(?:c|cc|cpp|cs|css|go|h|hpp|htm|html|java|js|jsx|json|jsonc|kt|kts|less|mjs|mts|php|py|rb|rs|sass|scss|sh|sql|swift|toml|ts|tsx|vue|xml|ya?ml|zsh)$/iu
const DOCUMENT_FILE = /\.(?:docx?|mdx?|pdf|pptx?|rtf|txt|xlsx?)$/iu
const IMAGE_FILE = /\.(?:avif|bmp|gif|ico|jpe?g|png|svg|webp)$/iu

/** 根据文件路径扩展名渲染对应的文件类型图标。 */
export function FileLinkIcon({ path }: { readonly path: string }) {
  let Icon: LucideIcon = File
  if (CODE_FILE.test(path)) Icon = FileCode2
  else if (DOCUMENT_FILE.test(path)) Icon = FileText
  else if (IMAGE_FILE.test(path)) Icon = FileImage
  return <Icon className={styles.linkIcon} size={14} strokeWidth={1.8} aria-hidden="true" />
}

/** 渲染项目外受控文件路径芯片：图片资产点击优先弹窗预览，普通文件直接定位至系统文件管理器。 */
export function ExternalAssetReference({
  filePath,
  projectCwd,
  children,
  onSendImageToComposer,
}: {
  readonly filePath: string
  readonly projectCwd?: string | undefined
  readonly children: ReactNode
  readonly onSendImageToComposer?: ((image: DesktopImageAttachment) => void) | undefined
}) {
  const isImage = isLikelyImagePath(filePath)
  const [previewItem, setPreviewItem] = useState<ImagePreviewItem | null>(null)
  const [loading, setLoading] = useState(false)

  const handleClick = () => {
    const api = getDesktopBridge().attachments
    if (isImage && typeof api?.readChatAssetImage === 'function') {
      if (loading) return
      setLoading(true)
      void api
        .readChatAssetImage({ filePath, ...(projectCwd ? { projectCwd } : {}) })
        .then(result => {
          setPreviewItem({
            src: `data:${result.mediaType};base64,${result.base64}`,
            name: result.name,
            mediaType: result.mediaType,
            base64: result.base64,
            bytes: result.bytes,
            localPath: result.localPath ?? filePath,
          })
        })
        .catch(() => {
          void api
            .revealChatAssetInFolder?.({ filePath, ...(projectCwd ? { projectCwd } : {}) })
            .catch(() => undefined)
        })
        .finally(() => setLoading(false))
      return
    }
    void api
      ?.revealChatAssetInFolder?.({ filePath, ...(projectCwd ? { projectCwd } : {}) })
      .catch(() => undefined)
  }

  return (
    <>
      <button
        type="button"
        className={styles.fileReference}
        title={isImage ? `${filePath} · 点击预览图片` : `${filePath} · ${revealInFolderLabel()}`}
        onClick={handleClick}
      >
        <FileLinkIcon path={filePath} />
        {children}
      </button>
      <ImagePreviewLightbox
        items={previewItem ? [previewItem] : []}
        index={previewItem ? 0 : null}
        onClose={() => setPreviewItem(null)}
        onSendToComposer={onSendImageToComposer}
      />
    </>
  )
}

function hashDataUrl(value: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return `${(hash >>> 0).toString(16)}:${String(value.length)}`
}

/** 将 Markdown `<img>` 的 `src` 解析为受控 `ChatMediaSource`，仅放行 Data URL、项目内路径与本轮产出文件。 */
export function resolveMarkdownImageSource(
  rawSrc: string | undefined,
  alt: string | undefined,
  scope: { readonly files: readonly string[]; readonly projectCwd: string | undefined },
): ChatMediaSource | null {
  if (!rawSrc) return null
  const trimmed = rawSrc.trim()
  if (/^data:image\/(?:png|jpeg|webp|gif);base64,/iu.test(trimmed)) {
    return {
      key: `data:${hashDataUrl(trimmed)}`,
      name: alt || '图片',
      dataUrl: trimmed,
    }
  }
  const uriTarget = parseFileUri(trimmed)
  if (uriTarget && isLikelyImagePath(uriTarget.path)) {
    const allowedPath =
      projectRelativeFilePath(uriTarget.path, scope.projectCwd) ??
      resolveExternalAssetMention(uriTarget.path, scope.files, scope.projectCwd)
    if (allowedPath === undefined) return null
    const leaf = allowedPath.slice(
      Math.max(allowedPath.lastIndexOf('/'), allowedPath.lastIndexOf('\\')) + 1,
    )
    return {
      key: `uri:${scope.projectCwd ?? ''}:${allowedPath}`,
      name: alt || leaf || '图片',
      filePath: allowedPath,
      projectCwd: scope.projectCwd,
    }
  }
  const linkTarget = parseFileLink(trimmed)
  if (!linkTarget || !isLikelyImagePath(linkTarget.path)) return null
  const rel = projectRelativeFilePath(linkTarget.path, scope.projectCwd)
  const resolved =
    rel ?? resolveExternalAssetMention(linkTarget.path, scope.files, scope.projectCwd)
  if (resolved === undefined) return null
  const leaf = resolved.slice(Math.max(resolved.lastIndexOf('/'), resolved.lastIndexOf('\\')) + 1)
  return {
    key: `path:${scope.projectCwd ?? ''}:${resolved}`,
    name: alt || leaf || '图片',
    filePath: resolved,
    projectCwd: scope.projectCwd,
  }
}
