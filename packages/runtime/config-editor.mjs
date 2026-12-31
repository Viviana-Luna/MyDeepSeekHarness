/**
 * MyDSH 配置编辑服务：在不加载外部 DSH Profile 的前提下，为 `@deepseek-ai/dsh-settings`
 * 和 `@deepseek-ai/dsh-agent-default-model` 提供持久化的配置覆盖层（`~/.mydsh/config/cordis.patch.yml`）。
 * 运行在后台 Runtime；所有持久化写入均先校验再原子落盘，热更新失败时自动回滚。
 */
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { FiberState, Service } from '@deepseek-ai/cordis'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** 仅复制可持久化的纯数据结构，跳过运行时注入的回调函数等不可克隆字段。 */
function cloneSerializableConfig(value) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return value.filter(item => typeof item !== 'function').map(cloneSerializableConfig)
  }
  if (!isPlainObject(value)) return undefined
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'function' || item === undefined) continue
    out[key] = cloneSerializableConfig(item)
  }
  return out
}

/** 从 `cordis.patch.yml` 读取各核心插件条目的持久化配置覆盖。 */
export async function loadPersistedConfigOverrides(patchPath) {
  const overrides = new Map()
  if (!existsSync(patchPath)) return overrides
  const raw = await readFile(patchPath, 'utf8')
  const parsed = parseYaml(raw)
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (isPlainObject(item) && typeof item.id === 'string' && isPlainObject(item.config)) {
        overrides.set(item.id, structuredClone(item.config))
      }
    }
    return overrides
  }
  if (isPlainObject(parsed)) {
    for (const [id, value] of Object.entries(parsed)) {
      if (isPlainObject(value)) overrides.set(id, structuredClone(value))
    }
  }
  return overrides
}

/** 保留基线中由运行核心注入的 `!!js` 表达式字段，其余键由用户覆盖值决定。 */
function applyOverrideToBaseline(baseline, override) {
  const merged = structuredClone(override)
  if (isPlainObject(baseline)) {
    for (const [key, value] of Object.entries(baseline)) {
      if (
        !Object.hasOwn(merged, key) &&
        isPlainObject(value) &&
        typeof value['__jsExpr'] === 'string'
      ) {
        merged[key] = structuredClone(value)
      }
    }
  }
  return merged
}

/**
 * 将已落盘的 `cordis.patch.yml` 覆盖应用到启动清单，并记录基线快照供 Settings 对比继承层与用户层。
 * @param {Array<Record<string, unknown>>} roster 即将加载的核心插件清单。
 * @param {string} patchPath MyDSH 私有配置补丁文件路径。
 */
export async function applyPersistedConfigOverrides(roster, patchPath) {
  const baselineConfigs = new Map()
  for (const row of roster) {
    baselineConfigs.set(
      row.id,
      isPlainObject(row.config) ? cloneSerializableConfig(row.config) : {},
    )
  }
  const overrides = await loadPersistedConfigOverrides(patchPath)
  for (const row of roster) {
    const override = overrides.get(row.id)
    if (override !== undefined) {
      row.config = applyOverrideToBaseline(baselineConfigs.get(row.id), override)
    }
  }
  return { baselineConfigs, overrides }
}

function serializeOverrides(overrides, entries) {
  const nameById = new Map(entries.map(entry => [entry.options.id, entry.options.name]))
  const rows = [...overrides.entries()]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([id, config]) => ({
      id,
      ...(nameById.has(id) ? { name: nameById.get(id) } : {}),
      config,
    }))
  if (rows.length === 0) return '[]\n'
  return stringifyYaml(rows)
}

/**
 * MyDSH 专用的 `ctx.configEditor` 实现，与 `@deepseek-ai/dsh-settings` 保持同一读写契约。
 */
export class MydshConfigEditor extends Service {
  static inject = ['loader']

  /**
   * @param {import('@deepseek-ai/cordis').Context} ctx 宿主上下文。
   * @param {{ documentPath: string; baselineConfigs: Map<string, Record<string, unknown>>; overrides: Map<string, Record<string, unknown>> }} options 持久化路径与启动基线快照。
   */
  constructor(ctx, options) {
    super(ctx, 'configEditor')
    this.ownerContext = ctx
    this.documentPath = options.documentPath
    this.baselineConfigs = options.baselineConfigs
    this.overrides = options.overrides
    this.queue = Promise.resolve()
  }

  /** 启动时确保配置文件存在，避免用户尚未修改设置时打开配置文档报文件不存在。 */
  async [Service.init]() {
    if (!existsSync(this.documentPath)) {
      await writeFileAtomic(this.documentPath, '[]\n', { mode: 0o600 })
    }
  }

  /** 返回根 Loader 树下具备唯一 ID 的可配置插件条目。 */
  entries() {
    // Cordis 服务代理会包装 `ctx.loader`，而 `entry.parent.tree` 持有原始树实例，需经 `root.tree` 取真实引用再比较。
    const rootTree = this.ownerContext.loader.root.tree
    const candidates = [...this.ownerContext.loader.entries()].filter(
      entry => entry.parent.tree === rootTree,
    )
    const counts = new Map()
    for (const entry of candidates) {
      counts.set(entry.options.id, (counts.get(entry.options.id) ?? 0) + 1)
    }
    return candidates.filter(entry => counts.get(entry.options.id) === 1)
  }

  /** 读取所有条目的基线继承层与用户持久化覆盖层，供 SettingsForms 构建脱敏表单。 */
  configuration() {
    return this.entries().map(entry => {
      const id = entry.options.id
      return {
        entry,
        inherited: structuredClone(this.baselineConfigs.get(id) ?? {}),
        override: structuredClone(this.overrides.get(id) ?? {}),
        inserted: false,
      }
    })
  }

  /** 串行校验、原子写入 `cordis.patch.yml` 并热更新运行中的 Loader 条目。 */
  edit(entry, change) {
    const task = this.queue.then(() => this.applyEdit(entry, change, true))
    this.queue = task.catch(() => undefined)
    return task
  }

  /** 与 `edit` 相同，但允许对未激活条目保存原始配置。 */
  editRow(entry, change) {
    const task = this.queue.then(() => this.applyEdit(entry, change, false))
    this.queue = task.catch(() => undefined)
    return task
  }

  async applyEdit(entry, change, requireActive) {
    if (!this.entries().includes(entry)) {
      throw new Error('配置条目已不存在，无法保存修改')
    }
    const id = entry.options.id
    const fiber = entry.fiber
    if (requireActive && fiber?.state !== FiberState.ACTIVE) {
      throw new Error(`配置条目 "${id}" 当前未处于活动状态`)
    }
    const current = isPlainObject(entry.options.config)
      ? cloneSerializableConfig(entry.options.config)
      : {}
    const inherited = cloneSerializableConfig(this.baselineConfigs.get(id) ?? {})
    const next = change(current, inherited)
    if (fiber?.state === FiberState.ACTIVE) {
      fiber.resolveConfig(next)
    }
    const hadPrevious = this.overrides.has(id)
    const previousOverride = hadPrevious ? structuredClone(this.overrides.get(id)) : undefined
    const previousFile = existsSync(this.documentPath)
      ? await readFile(this.documentPath, 'utf8')
      : '[]\n'

    if (isDeepStrictEqual(next, inherited)) {
      this.overrides.delete(id)
    } else {
      this.overrides.set(id, structuredClone(next))
    }

    const serialized = serializeOverrides(this.overrides, this.entries())
    await writeFileAtomic(this.documentPath, serialized, { mode: 0o600 })
    try {
      await entry.update({ config: structuredClone(next) })
      await this.ownerContext.loader.await()
    } catch (error) {
      if (hadPrevious && previousOverride !== undefined) this.overrides.set(id, previousOverride)
      else this.overrides.delete(id)
      await writeFileAtomic(this.documentPath, previousFile, { mode: 0o600 })
      await entry.update({ config: current }).catch(() => undefined)
      await this.ownerContext.loader.await().catch(() => undefined)
      throw error
    }
    this.ownerContext.emit('app-boot/config-reload')
  }
}
