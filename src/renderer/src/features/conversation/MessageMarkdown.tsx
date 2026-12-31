/**
 * 对话消息 Markdown 渲染器：支持 GFM、代码块高亮、项目内文件引用跳转、按顶层块缓存、
 * 流式尾部语法防抖与末尾活跃块的 Web Animations API 合成层淡入（delta-fade）；
 * 流式阶段已完结前缀块不重复解析 AST，流结束后自动撤除临时 span 回归轻量纯文本节点。
 * 运行在 renderer；仅维护单条流式消息的瞬态显现账本与落定定时器，卸载时自动清理。
 */
import { Globe2 } from 'lucide-react'
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from 'react'
import Markdown, { defaultUrlTransform, type Components, type ExtraProps } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { DesktopImageAttachment } from '../../../../shared/image-attachments.ts'
import { AnchoredMenu } from '../../shared/ui/AnchoredMenu.tsx'
import { ChatInlineImage } from './ChatInlineImage.tsx'
import styles from './ConversationView.module.css'
import { DeltaFadeLedger } from './delta-fade.ts'
import {
  parseFileLink,
  parseFileUri,
  projectRelativeFilePath,
  resolveExternalAssetMention,
  resolveFileMention,
} from './file-links.ts'
import { splitMarkdownBlocks } from './markdown-blocks.ts'
import { stabilizeStreamingMarkdown } from './markdown-pacer.ts'
import {
  ExternalAssetReference,
  FileLinkIcon,
  resolveMarkdownImageSource,
} from './MarkdownAssetNodes.tsx'
import { MessageCodeBlock } from './MessageCodeBlock.tsx'
import { decorateStreamingChildren } from './streaming-fade-nodes.tsx'

/** 单条消息 Markdown 渲染器属性。 */
export interface MessageMarkdownProps {
  text: string
  projectCwd?: string | undefined
  files?: readonly string[] | undefined
  streaming?: boolean | undefined
  showCursor?: boolean | undefined
  onOpenFile?: ((relativePath: string, line?: number) => void | Promise<void>) | undefined
  onOpenFileInMain?: ((relativePath: string, line?: number) => void | Promise<void>) | undefined
  onSendImageToComposer?: ((image: DesktopImageAttachment) => void) | undefined
}

const FileMentionScope = createContext(true)
const EMPTY_FILES: readonly string[] = []
const BLOCK_SPLIT_MIN_LENGTH = 1_200
const SETTLE_SWEEP_MS = 460

function FileReference({
  path,
  line,
  children,
  onOpenFile,
  onOpenFileInMain,
}: {
  path: string
  line?: number | undefined
  children: ReactNode
} & Pick<MessageMarkdownProps, 'onOpenFile' | 'onOpenFileInMain'>) {
  const [menuOpen, setMenuOpen] = useState(false)
  const anchorRef = useRef<HTMLButtonElement>(null)
  const dismissMenu = useCallback(() => {
    setMenuOpen(false)
  }, [])
  const openMenu = () => {
    if (onOpenFileInMain !== undefined) setMenuOpen(true)
  }
  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className={styles.fileReference}
        title={path}
        aria-haspopup={onOpenFileInMain === undefined ? undefined : 'menu'}
        aria-expanded={menuOpen || undefined}
        onClick={() => {
          void (line === undefined ? onOpenFile?.(path) : onOpenFile?.(path, line))
        }}
        onContextMenu={event => {
          event.preventDefault()
          event.stopPropagation()
          openMenu()
        }}
        onKeyDown={event => {
          if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
          event.preventDefault()
          openMenu()
        }}
      >
        <FileLinkIcon path={path} />
        {children}
      </button>
      <AnchoredMenu
        open={menuOpen}
        anchorRef={anchorRef}
        side="bottom"
        align="start"
        className="file-reference-menu"
        label={`${path} 的打开方式`}
        onDismiss={dismissMenu}
      >
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            setMenuOpen(false)
            void (line === undefined ? onOpenFileInMain?.(path) : onOpenFileInMain?.(path, line))
          }}
        >
          在文件模式中打开
        </button>
      </AnchoredMenu>
    </>
  )
}

function MessageCode({
  children,
  className,
  files,
  projectCwd,
  streaming,
  onOpenFile,
  onOpenFileInMain,
  onSendImageToComposer,
}: {
  children?: ReactNode
  className?: string | undefined
  streaming?: boolean | undefined
} & Pick<
  MessageMarkdownProps,
  'files' | 'projectCwd' | 'onOpenFile' | 'onOpenFileInMain' | 'onSendImageToComposer'
>) {
  const enabled = useContext(FileMentionScope)
  const raw = String(children)
  const path =
    !enabled || onOpenFile === undefined
      ? undefined
      : resolveFileMention(raw, files ?? [], projectCwd)
  const externalPath =
    !enabled || streaming || path !== undefined
      ? undefined
      : resolveExternalAssetMention(raw, files ?? [], projectCwd)
  if (path !== undefined) {
    return (
      <code className={className}>
        <FileReference path={path} onOpenFile={onOpenFile} onOpenFileInMain={onOpenFileInMain}>
          {children}
        </FileReference>
      </code>
    )
  }
  if (externalPath !== undefined) {
    return (
      <code className={className}>
        <ExternalAssetReference
          filePath={externalPath}
          projectCwd={projectCwd}
          onSendImageToComposer={onSendImageToComposer}
        >
          {children}
        </ExternalAssetReference>
      </code>
    )
  }
  return <code className={className}>{children}</code>
}

/** 消息只消费明确目标和事件投影的文件集合；打开动作仍由项目工作台拥有。 */
interface MarkdownEnv {
  readonly canOpen: boolean
  readonly streaming: boolean
  readonly files: readonly string[]
  readonly projectCwd: string | undefined
  readonly onOpenFile: MessageMarkdownProps['onOpenFile']
  readonly onOpenFileInMain: MessageMarkdownProps['onOpenFileInMain']
  readonly onSendImageToComposer: MessageMarkdownProps['onSendImageToComposer']
}

interface StreamingFadeContextValue {
  readonly ledger: DeltaFadeLedger
  readonly blockKey: string
}

const DEFAULT_MARKDOWN_ENV: MarkdownEnv = {
  canOpen: false,
  streaming: false,
  files: EMPTY_FILES,
  projectCwd: undefined,
  onOpenFile: undefined,
  onOpenFileInMain: undefined,
  onSendImageToComposer: undefined,
}

const MarkdownEnvContext = createContext<MarkdownEnv>(DEFAULT_MARKDOWN_ENV)
const StreamingFadeContext = createContext<StreamingFadeContextValue | null>(null)
const REMARK_PLUGINS = [remarkGfm]

/** 允许经过校验的本地 `file://` URI 与内联图片 data URL 穿透 `react-markdown` 的默认 URL 白名单。 */
function markdownUrlTransform(url: string): string {
  const trimmed = url.trim()
  if (parseFileUri(trimmed) !== undefined) return trimmed
  if (/^data:image\/(?:png|jpeg|webp|gif);base64,/iu.test(trimmed)) return trimmed
  return defaultUrlTransform(url)
}

function MarkdownAnchor({ href, children }: ComponentPropsWithoutRef<'a'>) {
  const { canOpen, streaming, projectCwd, onOpenFile, onOpenFileInMain, onSendImageToComposer } =
    useContext(MarkdownEnvContext)
  const label = <FileMentionScope.Provider value={false}>{children}</FileMentionScope.Provider>
  if (href !== undefined && /^(https?:|mailto:)/iu.test(href)) {
    const external = /^https?:/iu.test(href)
    return (
      <a
        className={styles.messageLink}
        href={href}
        target={external ? '_blank' : undefined}
        rel={external ? 'noopener noreferrer' : undefined}
      >
        <Globe2 className={styles.linkIcon} size={14} strokeWidth={1.8} aria-hidden="true" />
        {label}
      </a>
    )
  }
  const fileUriTarget = href === undefined ? undefined : parseFileUri(href)
  if (fileUriTarget !== undefined) {
    const relativePath = projectRelativeFilePath(fileUriTarget.path, projectCwd)
    if (canOpen && relativePath !== undefined) {
      return (
        <FileReference
          path={relativePath}
          line={fileUriTarget.line}
          onOpenFile={onOpenFile}
          onOpenFileInMain={onOpenFileInMain}
        >
          {label}
        </FileReference>
      )
    }
    if (!streaming) {
      return (
        <ExternalAssetReference
          filePath={fileUriTarget.path}
          projectCwd={projectCwd}
          onSendImageToComposer={onSendImageToComposer}
        >
          {label}
        </ExternalAssetReference>
      )
    }
    return <span>{label}</span>
  }
  const target = href === undefined ? undefined : parseFileLink(href)
  const path = target === undefined ? undefined : projectRelativeFilePath(target.path, projectCwd)
  if (!canOpen || path === undefined) return <span>{label}</span>
  return (
    <FileReference
      path={path}
      line={target?.line}
      onOpenFile={onOpenFile}
      onOpenFileInMain={onOpenFileInMain}
    >
      {label}
    </FileReference>
  )
}

function MarkdownPre({ children, node }: ComponentPropsWithoutRef<'pre'> & ExtraProps) {
  const code = node?.children.find(child => child.type === 'element' && child.tagName === 'code')
  const className = code?.type === 'element' ? code.properties?.className : undefined
  const names = Array.isArray(className) ? className.join(' ') : String(className ?? '')
  const language = /(?:^|\s)language-([^\s]+)/u.exec(names)?.[1]
  return (
    <FileMentionScope.Provider value={false}>
      <MessageCodeBlock language={language}>{children}</MessageCodeBlock>
    </FileMentionScope.Provider>
  )
}

function MarkdownCode({ children, className }: ComponentPropsWithoutRef<'code'>) {
  const {
    canOpen,
    streaming,
    files,
    projectCwd,
    onOpenFile,
    onOpenFileInMain,
    onSendImageToComposer,
  } = useContext(MarkdownEnvContext)
  return (
    <MessageCode
      className={className}
      files={files}
      projectCwd={projectCwd}
      streaming={streaming}
      onOpenFile={canOpen ? onOpenFile : undefined}
      onOpenFileInMain={canOpen ? onOpenFileInMain : undefined}
      onSendImageToComposer={onSendImageToComposer}
    >
      {children}
    </MessageCode>
  )
}

function MarkdownTable({ children }: ComponentPropsWithoutRef<'table'>) {
  return (
    <div className={styles.tableScroll}>
      <table>{children}</table>
    </div>
  )
}

function MarkdownImg({ src, alt }: ComponentPropsWithoutRef<'img'>) {
  const env = useContext(MarkdownEnvContext)
  const source = useMemo(() => resolveMarkdownImageSource(src, alt, env), [alt, env, src])
  if (source === null) return <span>{alt ?? '图片'}</span>
  return <ChatInlineImage source={source} onSendToComposer={env.onSendImageToComposer} />
}

function createStreamingBlockElement<
  Tag extends 'p' | 'li' | 'blockquote' | 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6',
>(tag: Tag) {
  function StreamingElement({
    children,
    node,
    ...rest
  }: ComponentPropsWithoutRef<Tag> & ExtraProps) {
    const fade = useContext(StreamingFadeContext)
    const offset = node?.position?.start?.offset ?? 0
    const rendered =
      fade === null
        ? children
        : decorateStreamingChildren(
            children,
            fade.ledger,
            `${fade.blockKey}:${tag}:${String(offset)}`,
          )
    const ElementTag = tag as 'p'
    return <ElementTag {...(rest as ComponentPropsWithoutRef<'p'>)}>{rendered}</ElementTag>
  }
  StreamingElement.isStreamingFadeBoundary = true
  return StreamingElement
}

// 模块级稳定组件映射，防止流式逐帧更新时卸载重建代码块、表格与链接节点。
const MARKDOWN_COMPONENTS: Components = {
  a: MarkdownAnchor,
  pre: MarkdownPre,
  code: MarkdownCode,
  table: MarkdownTable,
  img: MarkdownImg,
}

const STREAMING_MARKDOWN_COMPONENTS: Components = {
  ...MARKDOWN_COMPONENTS,
  p: createStreamingBlockElement('p'),
  li: createStreamingBlockElement('li'),
  blockquote: createStreamingBlockElement('blockquote'),
  h1: createStreamingBlockElement('h1'),
  h2: createStreamingBlockElement('h2'),
  h3: createStreamingBlockElement('h3'),
  h4: createStreamingBlockElement('h4'),
  h5: createStreamingBlockElement('h5'),
  h6: createStreamingBlockElement('h6'),
}

/** 单个顶层 Markdown 块的记忆化渲染，不额外包裹 div 以保留 `[data-streaming-cursor] > :last-child` 结构。 */
const MemoMarkdownBlock = memo(function MemoMarkdownBlock({
  content,
}: {
  readonly content: string
}) {
  return (
    <Markdown
      remarkPlugins={REMARK_PLUGINS}
      skipHtml
      urlTransform={markdownUrlTransform}
      components={MARKDOWN_COMPONENTS}
    >
      {content}
    </Markdown>
  )
})

function StreamingFrontierBlock({
  content,
  ledger,
  blockKey,
}: {
  readonly content: string
  readonly ledger: DeltaFadeLedger
  readonly blockKey: string
}) {
  const fadeContext = useMemo(() => ({ ledger, blockKey }), [blockKey, ledger])
  return (
    <StreamingFadeContext.Provider value={fadeContext}>
      <Markdown
        remarkPlugins={REMARK_PLUGINS}
        skipHtml
        urlTransform={markdownUrlTransform}
        components={STREAMING_MARKDOWN_COMPONENTS}
      >
        {content}
      </Markdown>
    </StreamingFadeContext.Provider>
  )
}

/** 渲染单条对话消息的 Markdown 正文；流式阶段冻结前缀块并为活跃尾块启用合成层淡入。 */
export const MessageMarkdown = memo(
  function MessageMarkdown({
    text,
    projectCwd,
    files = EMPTY_FILES,
    streaming = false,
    showCursor = false,
    onOpenFile,
    onOpenFileInMain,
    onSendImageToComposer,
  }: MessageMarkdownProps) {
    const canOpen = !streaming && onOpenFile !== undefined
    const visibleText = useMemo(
      () => stabilizeStreamingMarkdown(text, streaming),
      [streaming, text],
    )
    const ledgerRef = useRef<DeltaFadeLedger | null>(null)
    const [, setSettleVersion] = useState(0)

    if (streaming) {
      ledgerRef.current ??= new DeltaFadeLedger()
      ledgerRef.current.sync(visibleText, false)
    } else if (ledgerRef.current !== null) {
      ledgerRef.current.settleAll()
      ledgerRef.current = null
    }

    useEffect(() => {
      if (!streaming || ledgerRef.current === null) return
      const timer = window.setTimeout(() => {
        const ledger = ledgerRef.current
        if (ledger === null) return
        if (ledger.advanceHorizon()) {
          setSettleVersion(version => version + 1)
        }
      }, SETTLE_SWEEP_MS)
      return () => {
        window.clearTimeout(timer)
      }
    }, [streaming, visibleText])

    const env = useMemo<MarkdownEnv>(
      () => ({
        canOpen,
        streaming,
        files,
        projectCwd,
        onOpenFile,
        onOpenFileInMain,
        onSendImageToComposer,
      }),
      [canOpen, streaming, files, projectCwd, onOpenFile, onOpenFileInMain, onSendImageToComposer],
    )
    const blocks = useMemo(
      () =>
        streaming || visibleText.length >= BLOCK_SPLIT_MIN_LENGTH
          ? splitMarkdownBlocks(visibleText)
          : [visibleText],
      [streaming, visibleText],
    )
    const activeLedger = streaming ? ledgerRef.current : null
    const lastIndex = blocks.length - 1

    return (
      <div className={styles.messageText} data-streaming-cursor={showCursor || undefined}>
        <MarkdownEnvContext.Provider value={env}>
          {blocks.map((block, index) =>
            activeLedger !== null && index === lastIndex ? (
              <StreamingFrontierBlock
                key={index}
                content={block}
                ledger={activeLedger}
                blockKey={String(index)}
              />
            ) : (
              <MemoMarkdownBlock key={index} content={block} />
            ),
          )}
        </MarkdownEnvContext.Provider>
      </div>
    )
  },
  (previous, next) => {
    // 会话投影会重建文件数组；文件集合未变时，历史 Markdown 无需重新解析。
    const previousFiles = previous.files ?? EMPTY_FILES
    const nextFiles = next.files ?? EMPTY_FILES
    return (
      previous.text === next.text &&
      previous.projectCwd === next.projectCwd &&
      previous.streaming === next.streaming &&
      previous.showCursor === next.showCursor &&
      previous.onOpenFile === next.onOpenFile &&
      previous.onOpenFileInMain === next.onOpenFileInMain &&
      previous.onSendImageToComposer === next.onSendImageToComposer &&
      (previousFiles === nextFiles ||
        (previousFiles.length === nextFiles.length &&
          previousFiles.every((file, index) => file === nextFiles[index])))
    )
  },
)
