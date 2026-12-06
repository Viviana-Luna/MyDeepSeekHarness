/**
 * Markdown 文档渲染预览视图：运行在 renderer。
 * 基于项目已集成的 `react-markdown` + `remark-gfm` 与 `MessageCodeBlock` 渲染文档，
 * 支持 Frontmatter 元数据、GFM 表格/任务列表、GitHub 提示块、项目内相对图片安全加载与链接跳转。
 */
import {
  AlertCircle,
  AlertTriangle,
  ExternalLink,
  Info,
  Lightbulb,
  OctagonAlert,
  type LucideIcon,
} from 'lucide-react'
import {
  Children,
  cloneElement,
  isValidElement,
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react'
import Markdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { MessageCodeBlock } from '../conversation/MessageCodeBlock.tsx'
import { parseProjectFile } from '../project-workspace/project-types.ts'
import {
  extractMarkdownFrontmatter,
  parseMarkdownCalloutHeader,
  resolveMarkdownRelativePath,
  slugifyMarkdownHeading,
  type MarkdownCalloutKind,
} from './markdown-preview-utils.ts'

/** Markdown 预览组件入参。 */
export interface MarkdownFilePreviewProps {
  readonly filePath: string
  readonly content: string
  readonly onOpenFile?: (relativePath: string, line?: number) => void | Promise<void>
}

const REMARK_PLUGINS = [remarkGfm]

const CALLOUT_ICONS: Readonly<Record<MarkdownCalloutKind, LucideIcon>> = Object.freeze({
  note: Info,
  tip: Lightbulb,
  important: AlertCircle,
  warning: AlertTriangle,
  caution: OctagonAlert,
})

function extractNodeText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(extractNodeText).join('')
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractNodeText(node.props.children)
  }
  return ''
}

function renderCalloutBlockquote(children: ReactNode): ReactNode {
  const items = Children.toArray(children)
  const firstIndex = items.findIndex(item => typeof item !== 'string' || item.trim() !== '')
  if (firstIndex < 0) return <blockquote>{children}</blockquote>
  const firstElement = items[firstIndex]
  if (!isValidElement<{ children?: ReactNode }>(firstElement)) {
    return <blockquote>{children}</blockquote>
  }
  const firstChildren = Children.toArray(firstElement.props.children)
  const leading = firstChildren[0]
  if (typeof leading !== 'string') return <blockquote>{children}</blockquote>
  const meta = parseMarkdownCalloutHeader(leading)
  if (meta === null) return <blockquote>{children}</blockquote>
  const Icon = CALLOUT_ICONS[meta.kind]
  const trimmedLeading = meta.remainder.replace(/^\s*\n/u, '')
  const nextFirstChildren =
    trimmedLeading === '' ? firstChildren.slice(1) : [trimmedLeading, ...firstChildren.slice(1)]
  const hasFirstBody = nextFirstChildren.some(
    child => typeof child !== 'string' || child.trim() !== '',
  )
  const restItems = items.slice(firstIndex + 1)
  return (
    <aside className="markdown-callout" data-callout={meta.kind} aria-label={meta.label}>
      <div className="markdown-callout__title">
        <Icon size={15} aria-hidden="true" />
        <span>{meta.label}</span>
      </div>
      <div className="markdown-callout__body">
        {hasFirstBody &&
          cloneElement(
            firstElement as ReactElement<{ children?: ReactNode }>,
            {},
            nextFirstChildren,
          )}
        {restItems}
      </div>
    </aside>
  )
}

function MarkdownProjectImage({
  filePath,
  src,
  alt,
}: {
  readonly filePath: string
  readonly src: string | undefined
  readonly alt: string | undefined
}) {
  const store = useWorkspaceStore()
  const resolved = useMemo(
    () => (src === undefined ? null : resolveMarkdownRelativePath(filePath, src)),
    [filePath, src],
  )
  const [dataUrl, setDataUrl] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    setDataUrl(null)
    setFailed(false)
    if (resolved === null || typeof store.callProject !== 'function') return
    let active = true
    void store
      .callProject('readFile', { relativePath: resolved.path, trackRecent: false })
      .then(value => {
        if (!active) return
        const parsed = parseProjectFile(value)
        if (parsed.kind === 'image') {
          setDataUrl(`data:${parsed.mediaType};base64,${parsed.base64}`)
        } else {
          setFailed(true)
        }
      })
      .catch(() => {
        if (active) setFailed(true)
      })
    return () => {
      active = false
    }
  }, [resolved, store])

  if (resolved === null || failed) {
    return (
      <span className="markdown-preview__image-fallback">
        {alt && alt.trim() !== '' ? alt : (src ?? '图片')}
      </span>
    )
  }
  if (dataUrl === null) {
    return <span className="markdown-preview__image-fallback">正在加载图片…</span>
  }
  return (
    <img
      className="markdown-preview__image"
      src={dataUrl}
      alt={alt ?? resolved.path}
      draggable={false}
    />
  )
}

function makeHeadingRenderer(
  Tag: 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6',
): ({ children }: { children?: ReactNode }) => ReactElement {
  return function MarkdownHeading({ children }) {
    const slug = slugifyMarkdownHeading(extractNodeText(children))
    return <Tag id={slug === '' ? undefined : slug}>{children}</Tag>
  }
}

const HEADING_COMPONENTS = {
  h1: makeHeadingRenderer('h1'),
  h2: makeHeadingRenderer('h2'),
  h3: makeHeadingRenderer('h3'),
  h4: makeHeadingRenderer('h4'),
  h5: makeHeadingRenderer('h5'),
  h6: makeHeadingRenderer('h6'),
}

function createMarkdownComponents(
  filePath: string,
  scrollToAnchor: (rawHash: string) => void,
  onOpenFile?: (relativePath: string, line?: number) => void | Promise<void>,
): Components {
  return {
    ...HEADING_COMPONENTS,
    a: ({ href, children }) => {
      if (href === undefined || href.trim() === '') return <span>{children}</span>
      if (href.startsWith('#')) {
        return (
          <a
            href={href}
            className="markdown-preview__link"
            onClick={event => {
              event.preventDefault()
              scrollToAnchor(href)
            }}
          >
            {children}
          </a>
        )
      }
      if (/^(https?:|mailto:)/iu.test(href)) {
        const external = /^https?:/iu.test(href)
        return (
          <a
            className="markdown-preview__link markdown-preview__link--external"
            href={href}
            target={external ? '_blank' : undefined}
            rel={external ? 'noopener noreferrer' : undefined}
          >
            <span>{children}</span>
            {external && <ExternalLink size={12} aria-hidden="true" />}
          </a>
        )
      }
      const target = resolveMarkdownRelativePath(filePath, href)
      if (target === null || onOpenFile === undefined) return <span>{children}</span>
      return (
        <button
          type="button"
          className="markdown-preview__file-link"
          title={target.path}
          onClick={() => {
            void (target.line === undefined
              ? onOpenFile(target.path)
              : onOpenFile(target.path, target.line))
          }}
        >
          {children}
        </button>
      )
    },
    pre: ({ children, node }) => {
      const code = node?.children.find(
        child => child.type === 'element' && child.tagName === 'code',
      )
      const className = code?.type === 'element' ? code.properties.className : undefined
      const names = Array.isArray(className) ? className.join(' ') : String(className ?? '')
      const language = /(?:^|\s)language-([^\s]+)/u.exec(names)?.[1]
      return <MessageCodeBlock language={language}>{children}</MessageCodeBlock>
    },
    table: ({ children }) => (
      <div className="markdown-preview__table-scroll">
        <table>{children}</table>
      </div>
    ),
    blockquote: ({ children }) => renderCalloutBlockquote(children),
    img: ({ src, alt }) => <MarkdownProjectImage filePath={filePath} src={src} alt={alt} />,
  }
}

/**
 * 以阅读友好的排版渲染当前项目内的 Markdown 文档草稿。
 */
export const MarkdownFilePreview = memo(function MarkdownFilePreview({
  filePath,
  content,
  onOpenFile,
}: MarkdownFilePreviewProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  // 分屏编辑大文档时将 Markdown AST 重解析让位给键入事件，保持编辑器跟手不掉帧。
  const deferredContent = useDeferredValue(content)
  const { entries: frontmatter, body } = useMemo(
    () => extractMarkdownFrontmatter(deferredContent),
    [deferredContent],
  )

  const scrollToAnchor = useCallback((rawHash: string) => {
    const container = containerRef.current
    if (container === null) return
    const targetSlug = slugifyMarkdownHeading(decodeURIComponent(rawHash.replace(/^#/u, '')))
    if (targetSlug === '') return
    const heading = [...container.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6')].find(
      element => element.id === targetSlug,
    )
    heading?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }, [])

  // 稳定 components 映射引用，防止编辑期间重复卸载重建内嵌图片组件触发冗余 IPC 读取。
  const components = useMemo(
    () => createMarkdownComponents(filePath, scrollToAnchor, onOpenFile),
    [filePath, onOpenFile, scrollToAnchor],
  )

  return (
    <div className="markdown-preview-shell content-edge-blur">
      <div
        ref={containerRef}
        className="markdown-preview"
        data-markdown-preview="true"
        aria-label={`${filePath} 的 Markdown 预览`}
        tabIndex={0}
      >
        <article className="markdown-preview__article">
          {frontmatter.length > 0 && (
            <dl className="markdown-frontmatter" aria-label="文档元数据">
              {frontmatter.map(entry => (
                <div key={entry.key} className="markdown-frontmatter__item">
                  <dt>{entry.key}</dt>
                  <dd>{entry.value}</dd>
                </div>
              ))}
            </dl>
          )}
          <Markdown remarkPlugins={REMARK_PLUGINS} skipHtml components={components}>
            {body}
          </Markdown>
        </article>
      </div>
    </div>
  )
})
