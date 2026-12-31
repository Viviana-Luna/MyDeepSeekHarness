/**
 * 预设内置二级能力 Skills 挂载插件：向标准模式与 ChatGPT 模式注入随 `@mydsh/cli-bridge` 交付的技能目录。
 * 运行在后台 Runtime；路径独立于预设 YAML 位置，用户复制自定义预设到个人目录后仍可正常加载。
 */
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import * as SkillFilesystem from '@deepseek-ai/dsh-skill-filesystem'
import type { Config as SkillFilesystemConfig } from '@deepseek-ai/dsh-skill-filesystem'

/** 随 `@mydsh/cli-bridge` 交付的内置 Skills 绝对目录（打包态自动映射到 `runtime.asar.unpacked`）。 */
export const BUNDLED_CLI_SKILLS_DIR = fileURLToPath(new URL('../skills/', import.meta.url)).replace(
  /\.asar(?=[\\/])/iu,
  '.asar.unpacked',
)

/** Cordis 插件标识。 */
export const name = 'mydsh-preset-skills'

/** 透传底层文件系统 Skill 提供方所需的服务依赖列表。 */
export const inject = SkillFilesystem.inject

/** 挂载默认项目/用户 Skills 目录以及内置 `mydsh` 受控能力 Skills（bundled 优先级，支持用户同名覆盖）。 */
export function apply(ctx: Context, config: SkillFilesystemConfig = {}): void {
  SkillFilesystem.apply(ctx, {
    ...config,
    bundledSkillDir: config.bundledSkillDir ?? BUNDLED_CLI_SKILLS_DIR,
  })
}
