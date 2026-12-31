/**
 * 文件大纲检查面板：运行在 renderer。
 * 从 `ProjectWorkspaceProvider` 读取当前打开文本文件的语法大纲并支持点击定位到指定行；不持有独立副作用资源。
 */
import { Box, Braces, FunctionSquare, Hash, ListTree, Rows3, type LucideIcon } from 'lucide-react'
import type { CSSProperties, ReactNode } from 'react'
import { useProjectWorkspace } from '../project-workspace/ProjectWorkspaceProvider.tsx'
import type { OutlineItem, OutlineItemKind } from '../project-workspace/project-types.ts'

const OUTLINE_KIND_ICONS: Readonly<Record<OutlineItemKind, LucideIcon>> = Object.freeze({
  class: Box,
  interface: Braces,
  type: Braces,
  heading: Hash,
  method: Rows3,
  function: FunctionSquare,
})

function OutlineKindIcon({ kind }: { readonly kind: OutlineItemKind }) {
  const Icon = OUTLINE_KIND_ICONS[kind]
  return <Icon size={13} aria-hidden="true" />
}

interface OutlineBodyProps {
  readonly filePath: string | null
  readonly items: readonly OutlineItem[]
  readonly selectedLine: number | null
  readonly onRevealLine: (line: number) => void
}

function renderOutlineBody({
  filePath,
  items,
  selectedLine,
  onRevealLine,
}: OutlineBodyProps): ReactNode {
  if (filePath === null) {
    return <p className="contextual-panel-empty">打开代码或 Markdown 文件后显示当前文件结构。</p>
  }
  if (items.length === 0) {
    return <p className="contextual-panel-empty">当前文件没有可用大纲。</p>
  }
  return (
    <nav aria-label={`${filePath} 的大纲`}>
      <ul className="file-outline-list">
        {items.map(item => (
          <li key={item.id} style={{ '--outline-depth': item.depth } as CSSProperties}>
            <button
              type="button"
              aria-current={selectedLine === item.line ? 'location' : undefined}
              onClick={() => {
                onRevealLine(item.line)
              }}
            >
              <OutlineKindIcon kind={item.kind} />
              <span>{item.label}</span>
              <small>{item.line}</small>
            </button>
          </li>
        ))}
      </ul>
    </nav>
  )
}

/** 渲染当前活动文本文件的结构大纲列表，点击条目后跳转到编辑器对应行。 */
export function FileOutlinePanel() {
  const workspace = useProjectWorkspace()
  const activeTextPath =
    workspace.selectedFile?.kind === 'text' ? workspace.selectedFile.relativePath : null

  return (
    <div className="contextual-inspector file-outline-panel">
      <header>
        <div>
          <h2>大纲</h2>
        </div>
        <ListTree size={15} aria-hidden="true" />
      </header>
      {renderOutlineBody({
        filePath: activeTextPath,
        items: workspace.outlineItems,
        selectedLine: workspace.selectedLine,
        onRevealLine: workspace.revealOutlineLine,
      })}
    </div>
  )
}
