/**
 * 文件路径面包屑组件：运行在 renderer。
 * 将较长的项目相对路径折叠为末尾三级片段展示，同时向无障碍工具与悬停提示保留完整路径；不持有内部状态。
 */

const VISIBLE_SEGMENT_LIMIT = 3

interface BreadcrumbSegments {
  readonly visible: readonly string[]
  readonly truncated: boolean
}

function sliceBreadcrumbSegments(path: string): BreadcrumbSegments {
  const segments = path.split('/').filter(Boolean)
  const visible = segments.slice(-VISIBLE_SEGMENT_LIMIT)
  return {
    visible,
    truncated: segments.length > visible.length,
  }
}

/** 展示路径末尾三级目录与文件名，并通过 `aria-label` 与 `title` 保留完整路径。 */
export function FileBreadcrumb({ path }: { readonly path: string }) {
  const { visible, truncated } = sliceBreadcrumbSegments(path)
  return (
    <nav className="file-breadcrumb" aria-label={`文件路径：${path}`} title={path}>
      <div aria-hidden="true">
        {truncated && <span className="file-breadcrumb__ellipsis">…</span>}
        {visible.map((segment, index) => (
          <span key={`${String(index)}:${segment}`} className="file-breadcrumb__part">
            {segment}
          </span>
        ))}
      </div>
    </nav>
  )
}
