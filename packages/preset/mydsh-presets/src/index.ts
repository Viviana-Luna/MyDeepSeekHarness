/**
 * MyDSH 内置与用户自定义 Agent 预设提供方。
 *
 * 从随包目录与 `~/.mydsh/data/presets` 加载 YAML 预设并注册到 `ctx.agentPresets`，
 * 同时挂接复制、删除与目录定位委托，保持设置中心的预设管理体验与 0.1.x 兼容。
 */
/* oxlint-disable no-await-in-loop -- 预设加载与注销按顺序执行，确保用户覆盖内置时不会出现重复注册竞争。 */
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { parseEntryYaml, stringifyEntryYaml } from '@deepseek-ai/cordis-plugin-include'
import type {
  AgentPreset,
  AgentPresetAuthoringDelegate,
  PresetDefinition,
} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'

/** Cordis 插件标识。 */
export const name = 'mydsh-presets'

/** 依赖的宿主服务。 */
export const inject = ['agentPresets']

const PRESET_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,159}$/u
const SHIPPED_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../presets')
const PRESET_META_FILE = 'preset.yml'
const PRESET_COMPOSITION_FILE = 'agent.cordis.yml'

interface LoadedPreset {
  readonly definition: PresetDefinition
  readonly directory: string
  readonly rawComposition: string
}

interface PresetMetaFile {
  readonly name?: string
  readonly description?: string
  readonly order?: number
}

function assertValidPresetId(id: string): void {
  if (!PRESET_ID_PATTERN.test(id)) {
    throw new RemoteError('agent-preset/invalid', `无效的预设 ID：${id}`, {
      agentPreset: id,
      reason: '预设 ID 只能包含小写字母、数字和连字符',
    })
  }
}

function assertPathContained(rootDirectory: string, targetDirectory: string, id: string): string {
  const canonicalRoot = resolve(rootDirectory)
  const canonicalTarget = resolve(targetDirectory)
  const rel = relative(canonicalRoot, canonicalTarget)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new RemoteError('agent-preset/invalid', `预设路径越界：${id}`, {
      agentPreset: id,
      reason: '预设目录必须位于用户预设根目录内',
    })
  }
  return canonicalTarget
}

function parsePresetMeta(raw: string): PresetMetaFile {
  const parsed = parseYaml(raw) as Record<string, unknown> | null
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
  return {
    ...(typeof parsed.name === 'string' && parsed.name.trim() ? { name: parsed.name.trim() } : {}),
    ...(typeof parsed.description === 'string' && parsed.description.trim()
      ? { description: parsed.description.trim() }
      : {}),
    ...(typeof parsed.order === 'number' && Number.isFinite(parsed.order)
      ? { order: parsed.order }
      : {}),
  }
}

const LEGACY_CWD_LINE = /^(?:当前工作目录是|Your working directory is)\s*\{\{cwd\}\}[。.]?\s*$/gmu

/** 兼容 0.1.x 用户复制预设：0.3.0 已移除 `{{cwd}}` 系统提示词变量，加载时剥离旧版工作目录后缀语句。 */
function stripLegacyCwdSuffix(plugins: PresetDefinition['plugins']): PresetDefinition['plugins'] {
  return plugins.map(entry => {
    if (
      entry.name !== '@deepseek-ai/dsh-persona' ||
      entry.config === undefined ||
      entry.config === null ||
      typeof entry.config !== 'object' ||
      Array.isArray(entry.config)
    ) {
      return entry
    }
    const config = entry.config as Record<string, unknown>
    if (typeof config.suffix !== 'string' || !config.suffix.includes('{{cwd}}')) return entry
    const cleaned = config.suffix.replace(LEGACY_CWD_LINE, '').trim()
    const nextConfig: Record<string, unknown> = { ...config }
    if (cleaned === '') delete nextConfig.suffix
    else nextConfig.suffix = cleaned
    return { ...entry, config: nextConfig }
  })
}

async function readPresetDirectory(
  directory: string,
  id: string,
  source: 'shipped' | 'user',
): Promise<LoadedPreset | undefined> {
  const compositionPath = join(directory, PRESET_COMPOSITION_FILE)
  if (!existsSync(compositionPath)) return undefined
  const rawComposition = await readFile(compositionPath, 'utf8')
  const metaPath = join(directory, PRESET_META_FILE)
  const meta = existsSync(metaPath) ? parsePresetMeta(await readFile(metaPath, 'utf8')) : {}
  const parsed = parseEntryYaml(rawComposition)
  const rawPlugins = Array.isArray(parsed) ? (parsed as PresetDefinition['plugins']) : []
  const plugins = source === 'user' ? stripLegacyCwdSuffix(rawPlugins) : rawPlugins
  return {
    directory,
    rawComposition,
    definition: {
      id,
      ...(meta.name === undefined ? {} : { name: meta.name }),
      ...(meta.description === undefined ? {} : { description: meta.description }),
      ...(meta.order === undefined ? {} : { order: meta.order }),
      source,
      plugins,
    },
  }
}

async function scanPresetRoot(
  rootDirectory: string,
  source: 'shipped' | 'user',
): Promise<Map<string, LoadedPreset>> {
  const loaded = new Map<string, LoadedPreset>()
  if (!existsSync(rootDirectory)) return loaded
  const entries = await readdir(rootDirectory, { withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isDirectory() || !PRESET_ID_PATTERN.test(entry.name)) continue
    const presetDir = join(rootDirectory, entry.name)
    try {
      const item = await readPresetDirectory(presetDir, entry.name, source)
      if (item !== undefined) loaded.set(entry.name, item)
    } catch {
      // 单个损坏目录不阻塞其余预设加载，注册表按空组合保留诊断入口。
      loaded.set(entry.name, {
        directory: presetDir,
        rawComposition: '[]\n',
        definition: { id: entry.name, source, plugins: [] },
      })
    }
  }
  return loaded
}

/**
 * 挂载 MyDSH 内置预设与用户自定义预设目录，并注册复制/删除/打开目录能力。
 * @param ctx 注入 `agentPresets` 与 `dshHomePath` 的宿主上下文。
 */
export async function apply(ctx: Context): Promise<void> {
  const resolveHome = ctx.get('dshHomePath') as ((...parts: string[]) => string) | undefined
  const userRoot = resolveHome ? resolveHome('presets') : dshHomePath('presets')
  const shipped = await scanPresetRoot(SHIPPED_ROOT, 'shipped')
  const user = await scanPresetRoot(userRoot, 'user')
  const disposers = new Map<string, () => Promise<void>>()

  const registerPreset = async (item: LoadedPreset): Promise<void> => {
    const existing = disposers.get(item.definition.id)
    if (existing !== undefined) {
      await existing()
      disposers.delete(item.definition.id)
    }
    const dispose = await ctx.agentPresets.register(item.definition)
    disposers.set(item.definition.id, dispose)
  }

  for (const [id, item] of shipped) {
    if (!user.has(id)) await registerPreset(item)
  }
  for (const item of user.values()) {
    await registerPreset(item)
  }

  const authoring: AgentPresetAuthoringDelegate = {
    async copy(from: string, id: string, displayName?: string): Promise<AgentPreset> {
      assertValidPresetId(id)
      if (shipped.has(id) || user.has(id)) {
        throw new RemoteError('agent-preset/invalid', `预设 ${id} 已存在`, {
          agentPreset: id,
          reason: `预设 ${id} 已存在`,
        })
      }
      const sourcePreset = user.get(from) ?? shipped.get(from)
      if (sourcePreset === undefined) {
        throw new RemoteError('agent-preset/not-found', `未找到源预设：${from}`, {
          agentPreset: from,
          available: [...new Set([...shipped.keys(), ...user.keys()])],
        })
      }
      const targetDirectory = assertPathContained(userRoot, join(userRoot, id), id)
      await mkdir(targetDirectory, { recursive: true })
      const trimmedName = displayName?.trim()
      const metaDocument: Record<string, unknown> = {
        name: trimmedName || sourcePreset.definition.name || id,
        ...(sourcePreset.definition.description === undefined
          ? {}
          : { description: sourcePreset.definition.description }),
      }
      const compositionText =
        sourcePreset.rawComposition.trim().length > 0
          ? sourcePreset.rawComposition
          : stringifyEntryYaml(sourcePreset.definition.plugins, { lineWidth: -1 })
      await writeFileAtomic(join(targetDirectory, PRESET_META_FILE), stringifyYaml(metaDocument), {
        mode: 0o600,
      })
      await writeFileAtomic(join(targetDirectory, PRESET_COMPOSITION_FILE), compositionText, {
        mode: 0o600,
      })
      const created = await readPresetDirectory(targetDirectory, id, 'user')
      if (created === undefined) {
        throw new RemoteError('agent-preset/invalid', `写入新预设 ${id} 失败`, {
          agentPreset: id,
          reason: '未能读取刚写入的预设组合文件',
        })
      }
      user.set(id, created)
      await registerPreset(created)
      const listed = (await ctx.agentPresets.list()).find(row => row.id === id)
      return (
        listed ?? {
          id,
          ...(created.definition.name === undefined ? {} : { name: created.definition.name }),
          ...(created.definition.description === undefined
            ? {}
            : { description: created.definition.description }),
          source: 'user',
        }
      )
    },

    async deletePreset(id: string): Promise<void> {
      assertValidPresetId(id)
      const existing = user.get(id)
      if (existing === undefined) {
        if (shipped.has(id)) {
          throw new RemoteError('agent-preset/invalid', `内置预设 ${id} 不能删除`, {
            agentPreset: id,
            reason: '内置预设不支持删除',
          })
        }
        throw new RemoteError('agent-preset/not-found', `未找到预设：${id}`, {
          agentPreset: id,
          available: [...new Set([...shipped.keys(), ...user.keys()])],
        })
      }
      const targetDirectory = assertPathContained(userRoot, existing.directory, id)
      const dispose = disposers.get(id)
      if (dispose !== undefined) {
        await dispose()
        disposers.delete(id)
      }
      user.delete(id)
      await rm(targetDirectory, { recursive: true, force: true })
      const fallbackShipped = shipped.get(id)
      if (fallbackShipped !== undefined) await registerPreset(fallbackShipped)
    },

    presetDirectory(id: string): string | undefined {
      return user.get(id)?.directory ?? shipped.get(id)?.directory
    },
  }

  ctx.agentPresets.registerAuthoringDelegate(authoring)

  ctx.effect(() => async () => {
    for (const dispose of disposers.values()) {
      await dispose()
    }
    disposers.clear()
  })
}
