/**
 * 内置「GitHub」协作界面插件：通过标准 `registerIsland` 与 `registerMode` 在左侧模式栏注册独立入口。
 * 运行在 renderer；注册项随所属 Cordis 生命周期自动回收。
 */
import type { Context, Plugin } from '@deepseek-ai/cordis'
import { GitPullRequest } from 'lucide-react'
import { GitHubLeftPanel } from '../../features/github/GitHubLeftPanel.tsx'
import { GitHubMainView } from '../../features/github/GitHubMainView.tsx'

/** MyDSH 内置 GitHub / PR 协作界面插件。 */
export const githubUi: Plugin = {
  name: 'mydsh.github-ui',
  inject: ['mydshSlots'],
  apply(ctx: Context) {
    ctx.mydshSlots.registerIsland({
      id: 'github',
      label: 'GitHub 协作',
      icon: GitPullRequest,
      component: GitHubMainView,
      placements: ['main'],
      scope: 'project',
      ariaLabel: 'GitHub 协作详情',
      order: 2.5,
    })
    ctx.mydshSlots.registerMode({
      id: 'github',
      label: 'GitHub',
      icon: GitPullRequest,
      mainIslandId: 'github',
      left: GitHubLeftPanel,
      defaultRightIslandId: 'git-history',
      order: 2.5,
    })
  },
}
