/**
 * 历史提交变更文件列表组件：运行在 renderer。
 * 在提交图展开某个提交时按单层扁平列表展示该提交触及的全部文件及增删统计，
 * 不持有持久状态或外部资源。
 */
import { File } from 'lucide-react'
import type { GitCommitDetail } from './source-control-types.ts'

type CommitFile = GitCommitDetail['files'][number]

function splitCommitPath(relativePath: string): { name: string; directory: string } {
  const lastSlash = relativePath.lastIndexOf('/')
  if (lastSlash === -1) return { name: relativePath, directory: '' }
  return {
    name: relativePath.slice(lastSlash + 1),
    directory: relativePath.slice(0, lastSlash),
  }
}

function formatCommitFileDescription(file: CommitFile): string {
  if (file.originalPath === undefined) return file.relativePath
  return `${file.originalPath} → ${file.relativePath}`
}

function formatCommitFileStats(file: CommitFile): string {
  if (file.binary) return '二进制文件'
  return `新增 ${String(file.additions)} 行，删除 ${String(file.deletions)} 行`
}

function CommitFileItem({
  file,
  selected,
  disabled,
  onOpen,
}: {
  readonly file: CommitFile
  readonly selected: boolean
  readonly disabled: boolean
  readonly onOpen: () => void
}) {
  const { name, directory } = splitCommitPath(file.relativePath)
  const description = formatCommitFileDescription(file)
  const rowClassName = selected ? 'git-commit-file-row is-selected' : 'git-commit-file-row'
  return (
    <li>
      <button
        aria-current={selected ? 'true' : undefined}
        aria-label={`查看提交中的 ${description}`}
        className={rowClassName}
        disabled={disabled}
        title={description}
        type="button"
        onClick={onOpen}
      >
        <File aria-hidden="true" size={14} />
        <span className="git-commit-file-copy">
          <span className="git-commit-file-name">{name}</span>
          {directory !== '' && <span className="git-commit-file-directory">{directory}</span>}
        </span>
        <small
          className={`git-file-status git-file-status--${file.status.toLowerCase()}`}
          title={formatCommitFileStats(file)}
        >
          {file.status}
        </small>
      </button>
    </li>
  )
}

/** 渲染单个历史提交下的变更文件清单；文件为空时呈现空态文案。 */
export function GitCommitFileList({
  files,
  selectedPath,
  disabled,
  onOpenFile,
}: {
  files: readonly CommitFile[]
  selectedPath: string | null
  disabled: boolean
  onOpenFile(file: CommitFile): void
}) {
  if (files.length === 0) {
    return <p className="git-commit-files-empty">这个提交没有变更文件。</p>
  }
  return (
    <ul aria-label="提交文件" className="git-commit-file-list">
      {files.map(file => (
        <CommitFileItem
          key={file.relativePath}
          file={file}
          selected={selectedPath === file.relativePath}
          disabled={disabled}
          onOpen={() => {
            onOpenFile(file)
          }}
        />
      ))}
    </ul>
  )
}
