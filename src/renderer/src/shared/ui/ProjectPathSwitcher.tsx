/**
 * 多路径项目活动目录切换器：运行在 renderer。
 * 仅当当前代码项目配置了 2 个及以上目录路径时呈现，用于即时切换文件树、Git、终端与新会话的活动目录；
 * 单路径项目或 Work 空间自动隐藏，不增加界面噪音。
 */
import { Check, ChevronDown, FolderTree } from 'lucide-react'
import { useRef, useState } from 'react'
import {
  isWorkProject,
  normalizeProjectPath,
  projectPathsOf,
  type ProjectSummary,
} from '../../domain/project.ts'
import { useOptionalProjectWorkspace } from '../../features/project-workspace/ProjectWorkspaceProvider.tsx'
import { useOptionalSelectedCodeProject } from '../../hooks/useWorkspaceSelector.ts'
import { AnchoredMenu } from './AnchoredMenu.tsx'
import './project-path-switcher.css'

function joinClasses(...names: readonly (string | undefined | false)[]): string {
  return names.filter(Boolean).join(' ')
}

/** 在文件、Git 或输入框胶囊等位置切换多路径项目的当前活动目录。 */
export function ProjectPathSwitcher({
  project: explicitProject,
  variant = 'panel',
  side = 'bottom',
  className,
}: {
  readonly project?: ProjectSummary | undefined
  readonly variant?: 'panel' | 'pill'
  readonly side?: 'top' | 'bottom'
  readonly className?: string
}) {
  const { project: selectedProject, store } = useOptionalSelectedCodeProject()
  const workspace = useOptionalProjectWorkspace()
  const project = explicitProject ?? selectedProject
  const [open, setOpen] = useState(false)
  const anchorRef = useRef<HTMLButtonElement>(null)

  if (project === undefined || store === null || isWorkProject(project)) return null
  const paths = projectPathsOf(project)
  if (paths.length <= 1) return null

  const activeKey = normalizeProjectPath(project.cwd)
  const activeIndex = Math.max(
    0,
    paths.findIndex(entry => normalizeProjectPath(entry.cwd) === activeKey),
  )
  const activeEntry = paths[activeIndex] ?? paths[0]!

  return (
    <div
      className={joinClasses(
        'project-path-switcher',
        variant === 'pill' ? 'project-path-switcher--pill' : 'project-path-switcher--panel',
        className,
      )}
    >
      <button
        ref={anchorRef}
        type="button"
        className="project-path-switcher__trigger"
        aria-label={`切换项目路径（当前：${activeEntry.name}）`}
        aria-haspopup="menu"
        aria-expanded={open}
        title={`当前活动路径：${activeEntry.displayPath}（共 ${String(paths.length)} 个路径）`}
        onClick={() => {
          setOpen(current => !current)
        }}
      >
        <FolderTree size={13} aria-hidden="true" />
        <span className="project-path-switcher__name">{activeEntry.name}</span>
        <span className="project-path-switcher__badge">
          {String(activeIndex + 1)}/{String(paths.length)}
        </span>
        <ChevronDown
          size={12}
          className={joinClasses(
            'project-path-switcher__chevron',
            open && 'project-path-switcher__chevron--open',
          )}
          aria-hidden="true"
        />
      </button>
      <AnchoredMenu
        open={open}
        anchorRef={anchorRef}
        side={side}
        align="start"
        motion="morph"
        className="project-path-switcher__menu"
        label="选择项目路径"
        onDismiss={() => {
          setOpen(false)
        }}
      >
        {paths.map(entry => {
          const checked = normalizeProjectPath(entry.cwd) === activeKey
          return (
            <button
              key={entry.cwd}
              type="button"
              role="menuitemradio"
              aria-checked={checked}
              className="project-path-switcher__option"
              onClick={() => {
                if (typeof workspace?.selectProjectPath === 'function') {
                  workspace.selectProjectPath(project.id, entry.cwd)
                } else {
                  store.selectProjectPath(project.id, entry.cwd)
                }
                setOpen(false)
              }}
            >
              <span className="project-path-switcher__mark">
                {checked && <Check size={14} aria-hidden="true" />}
              </span>
              <span className="project-path-switcher__copy">
                <strong>
                  <span>{entry.name}</span>
                  {entry.isPrimary && <em className="project-path-switcher__primary">主路径</em>}
                </strong>
                <small>{entry.displayPath}</small>
              </span>
            </button>
          )
        })}
      </AnchoredMenu>
    </div>
  )
}
