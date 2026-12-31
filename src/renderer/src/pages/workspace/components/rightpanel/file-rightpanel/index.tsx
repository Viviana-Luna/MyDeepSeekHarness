/**
 * 文件视图右侧浮岛入口：向项目脚本面板透传当前浮岛的可见性状态。
 * 运行在 renderer；自身不持有额外状态或外部资源。
 */
import type { IslandPresentationProps } from '../../../../../plugins/registry.ts'
import { ProjectTasksPanel } from '../../../../../features/project-tasks/ProjectTasksPanel.tsx'

/** 渲染文件模式下的项目脚本右侧浮岛，确保浮岛隐藏时不透出悬浮告警。 */
export function FileRightPanel({ visibility }: IslandPresentationProps) {
  return <ProjectTasksPanel visible={visibility === 'foreground'} />
}
