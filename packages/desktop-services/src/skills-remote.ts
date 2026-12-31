/**
 * 宿主级 Skills 管理 Typert 远程服务薄壳：运行在后台 Runtime，仅经主进程白名单控制器调用。
 * 委托 `ManagedSkillsManager` 执行跨层级扫描、只读预览、本地导入与停用持久化，并实时同步 `ctx.skills`。
 */
import { dirname, join } from 'node:path'
import { Service, type Context } from '@deepseek-ai/cordis'
import '@deepseek-ai/dsh-skill'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {
  ManagedSkillDetail,
  ManagedSkillEntry,
  ManagedSkillListResult,
  ManagedSkillToggleResult,
} from '../../../src/shared/skills-mcp.ts'
import { ManagedSkillsManager } from './skills-manager.ts'

export { ManagedSkillsManager, parseSkillMarkdownFrontmatter } from './skills-manager.ts'

/** 宿主级 Skills 远程服务初始化目录配置。 */
export interface SkillsRemoteConfig {
  readonly dataDirectory: string
}

/** 宿主级 Skills 管理远程服务：独立于活动会话提供全量扫描、启停、预览与本地导入。 */
export class MydshSkillsRemote extends TypertRemoteService {
  static inject = ['typert']
  private readonly manager: ManagedSkillsManager

  constructor(ctx: Context, config: SkillsRemoteConfig) {
    super(ctx, 'mydshSkills')
    const configPathFn = ctx.get('mydshConfigPath' as never) as
      ((...parts: string[]) => string) | undefined
    const configFilePath =
      typeof configPathFn === 'function'
        ? configPathFn('skills.json')
        : join(dirname(config.dataDirectory), 'config', 'skills.json')
    this.manager = new ManagedSkillsManager({
      dataDirectory: config.dataDirectory,
      configFilePath,
      onDisabledChanged: disabled => {
        const registry = ctx.get('skills')
        if (registry && typeof registry.setDisabledNames === 'function') {
          registry.setDisabledNames(disabled)
        }
      },
    })
  }

  protected async [Service.init](): Promise<void> {
    await this.manager.initialize()
  }

  /** 扫描全部项目、用户与内置 Skills 层级，标注覆盖优先级并合并全局启用状态。 */
  @Remote
  list(projectCwd?: string): Promise<ManagedSkillListResult> {
    return this.manager.list(projectCwd)
  }

  /** 读取受管 Skills 根目录内单个 `SKILL.md` 文件的只读正文，供管理页右侧预览。 */
  @Remote
  read(skillPath: string, projectCwd?: string): Promise<ManagedSkillDetail> {
    return this.manager.read(skillPath, projectCwd)
  }

  /** 校验并返回允许在系统文件管理器中显示的受管 Skill 目录或文件路径。 */
  @Remote
  resolveRevealPath(skillPath: string, projectCwd?: string): Promise<string> {
    return this.manager.resolveTrustedSkillPath(skillPath, projectCwd)
  }

  /** 启用或停用指定名称的 Skill，持久化至 `~/.mydsh/config/skills.json` 并立即同步至 `ctx.skills`。 */
  @Remote
  setEnabled(skillName: string, enabled: boolean): Promise<ManagedSkillToggleResult> {
    return this.manager.setEnabled(skillName, enabled)
  }

  /** 将包含有效 `SKILL.md` 的本地文件夹安全导入至 `~/.mydsh/data/skills/<name>`。 */
  @Remote
  importFolder(sourceDir: string): Promise<ManagedSkillEntry> {
    return this.manager.importFolder(sourceDir)
  }
}
