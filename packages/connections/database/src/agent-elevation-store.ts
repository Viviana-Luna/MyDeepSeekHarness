/**
 * 模型数据库目标快照与会话级临时提权仓库：按 Agent 实例、连接修订版本、SSH 依赖指纹与
 * PostgreSQL 物理库隔离保存内存提权，并在配置漂移时拒绝复用或执行。
 * 运行在后台 Runtime；使用 `WeakMap` 绑定 Agent 生命周期，无需额外定时器清理。
 */
import type { ConnectionLease } from '@mydsh/connection-access'
import type { ConnectionIdentity } from '@mydsh/connection-access/types'
import type { DatabaseProfile } from '../types.d.ts'
import type { DatabasePermissionElevation } from './agent-policy.ts'

/** 面向模型工具解析后的就绪数据库连接档案与关联身份快照。 */
export interface ResolvedAgentDatabaseTarget {
  readonly profile: DatabaseProfile
  readonly connection: ConnectionIdentity
  readonly dependencies: readonly ConnectionIdentity[]
}

interface StoredElevationEntry {
  readonly connection: ConnectionIdentity
  readonly dependencies: readonly ConnectionIdentity[]
  readonly elevation: DatabasePermissionElevation
}

function sameIdentity(left: ConnectionIdentity | undefined, right: ConnectionIdentity): boolean {
  return (
    left?.kind === right.kind &&
    left.id === right.id &&
    left.revision === right.revision &&
    left.fingerprint === right.fingerprint
  )
}

function dependenciesEqual(
  expected: readonly ConnectionIdentity[],
  current: readonly ConnectionIdentity[],
): boolean {
  if (expected.length !== current.length) return false
  return current.every((dep, idx) => sameIdentity(expected[idx], dep))
}

function scopeKeyForTarget(target: ResolvedAgentDatabaseTarget, catalog?: string | null): string {
  if (target.profile.engine !== 'postgresql') return target.connection.id
  const effectiveCatalog = catalog?.trim() || target.profile.database?.trim() || 'postgres'
  return `${target.connection.id}\0${effectiveCatalog.toLowerCase()}`
}

/** 按 Agent 实例管理的内存级临时提权存储，配置修订或 SSH 依赖变更时自动失效。 */
export class DatabaseElevationStore {
  private readonly byAgent = new WeakMap<object, Map<string, StoredElevationEntry>>()

  /** 读取当前 Agent 对指定目标（PostgreSQL 按物理库）仍有效的临时提权。 */
  find(
    agent: object | undefined,
    target: ResolvedAgentDatabaseTarget,
    catalog?: string | null,
  ): DatabasePermissionElevation | undefined {
    if (!agent) return undefined
    const table = this.byAgent.get(agent)
    const key = scopeKeyForTarget(target, catalog)
    const entry = table?.get(key)
    if (!entry) return undefined
    const matches =
      entry.connection.revision === target.connection.revision &&
      dependenciesEqual(entry.dependencies, target.dependencies)
    if (!matches) {
      table?.delete(key)
      return undefined
    }
    return entry.elevation
  }

  /** 为当前 Agent 记录绑定于当前连接修订与依赖指纹的会话临时提权。 */
  grant(
    agent: object,
    target: ResolvedAgentDatabaseTarget,
    elevation: DatabasePermissionElevation,
    catalog?: string | null,
  ): void {
    let table = this.byAgent.get(agent)
    if (!table) {
      table = new Map()
      this.byAgent.set(agent, table)
    }
    table.set(scopeKeyForTarget(target, catalog), {
      connection: target.connection,
      dependencies: target.dependencies,
      elevation,
    })
  }
}

/**
 * 校验等待用户确认期间数据库连接版本与关联 SSH 节点身份均未发生变更。
 * @throws 连接版本、SSH 依赖列表或主机指纹变化时抛出 `CONNECTION_CHANGED`。
 */
export function assertTargetMatchesExpected(
  expected: ResolvedAgentDatabaseTarget,
  current: ResolvedAgentDatabaseTarget,
): void {
  if (
    expected.connection.id !== current.connection.id ||
    expected.connection.revision !== current.connection.revision
  ) {
    throw new Error('CONNECTION_CHANGED：数据库连接配置已修改，请重新确认授权')
  }
  if (expected.dependencies.length !== current.dependencies.length) {
    throw new Error('CONNECTION_CHANGED：数据库关联的 SSH 隧道配置已修改，请重新确认授权')
  }
  if (!dependenciesEqual(expected.dependencies, current.dependencies)) {
    throw new Error('CONNECTION_CHANGED：关联 SSH 节点配置或指纹已修改，请重新确认授权')
  }
}

/**
 * 校验已签发的会话/单次变更租约与当前解析的数据库连接及 SSH 依赖完全匹配。
 * @throws 租约关联的连接版本或 SSH 指纹漂移时抛出 `CONNECTION_CHANGED`。
 */
export function assertLeaseMatchesTarget(
  lease: ConnectionLease,
  target: ResolvedAgentDatabaseTarget,
): void {
  const expected = lease.view.connection
  if (
    expected.kind !== 'database' ||
    expected.id !== target.connection.id ||
    expected.revision !== target.connection.revision
  ) {
    throw new Error('CONNECTION_CHANGED：数据库连接配置已修改，请重新确认授权')
  }
  if (lease.view.dependencies.length !== target.dependencies.length) {
    throw new Error('CONNECTION_CHANGED：数据库关联的 SSH 隧道配置已修改，请重新确认授权')
  }
  if (!dependenciesEqual(lease.view.dependencies, target.dependencies)) {
    throw new Error('CONNECTION_CHANGED：关联 SSH 节点配置或指纹已修改，请重新确认授权')
  }
}
