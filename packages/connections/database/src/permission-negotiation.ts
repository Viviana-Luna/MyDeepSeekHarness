/**
 * 数据库工具权限协商与交互确认模块：计算读写/结构/变更所需的临时提权，
 * 渲染含 SQL 预览编码与风险提示的用户确认卡，并签发受会话或单次约束的连接租约。
 * 运行在后台 Runtime，本身不持有持久状态，仅在用户批准会话级提权时回写到服务实例。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { AskUserQuestionAnswer } from '@deepseek-ai/dsh-user-questions'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { ConnectionLease } from '@mydsh/connection-access'
import type {
  DatabaseAgentAccessMode,
  DatabaseEngine,
  DatabaseMutationOperation,
  DatabasePermissionFlags,
  DatabasePermissionKey,
  DatabaseStructureRequest,
  DatabaseTablePermission,
} from '../types.d.ts'
import {
  canListSchema,
  deniedTargets,
  mergePermissionElevations,
  resolveTablePermissions,
  type DatabasePermissionElevation,
} from './agent-policy.ts'
import { engineDisplayName, isSystemSchema } from './dialect.ts'
import { DatabaseConnections, type ResolvedAgentDatabaseTarget } from './index.ts'
import {
  assertGeneralDatabaseSqlAllowed,
  classifyDatabaseSqlBatch,
  destructiveMutationReasons,
} from './query-execution.ts'
import type { AdmittedReadQuery } from './read-query.ts'
import type { AdmittedMutationStatement } from './write-query.ts'

/** 本次数据库变更实际采用的授权来源标识，供模型与轨迹区分交互确认和会话复用。 */
export type DatabaseMutationAuthorization =
  'elevated-once' | 'elevated-session' | 'approved-once' | 'approved-session' | 'session-reused'

interface ConsentPreviewItem {
  readonly sql: string
  readonly summary: string
  readonly targets: readonly { schema: string; table: string; operation: DatabasePermissionKey }[]
  readonly risks: readonly string[]
  readonly operation?: DatabaseMutationOperation | undefined
}

const SQL_PREVIEW_MARKER = 'MYDSH_DATABASE_SQL_PREVIEW_V1:'
const MAX_SQL_PREVIEW_CHARS = 5500
const MODE_RANK: Readonly<Record<DatabaseAgentAccessMode, number>> = {
  readonly: 0,
  readwrite: 1,
  full: 2,
}

function ddlRiskSummary(engine: DatabaseEngine): string {
  if (engine === 'postgresql' || engine === 'sqlite') {
    return 'DDL 结构变更将在当前事务中执行（失败自动回滚）'
  }
  if (engine === 'mariadb') return 'DDL 结构变更在 MariaDB 中会隐式提交，无法回滚'
  return 'DDL 结构变更在 MySQL 中会隐式提交，无法回滚'
}

function buildRawMutationEntry(
  sql: string,
  operation: DatabaseMutationOperation,
  engine: DatabaseEngine,
): AdmittedMutationStatement {
  const baseRisks =
    operation === 'ddl'
      ? [ddlRiskSummary(engine), '通用 SQL 未逐表解析，请核对目标对象']
      : ['通用 SQL 未逐表解析，请核对影响范围']
  const risks = [...new Set([...destructiveMutationReasons(sql, engine), ...baseRisks])]
  return {
    sql,
    operation,
    schema: '',
    table: '',
    targets: [],
    summary: `通用 ${operation.toUpperCase()} SQL`,
    risks,
  }
}

/**
 * 在无表级规则的连接上对完整变更脚本实施硬边界审查并构造批量变更条目。
 * @throws 输入包含只读语句、超过批量上限或触发硬边界拒绝时抛出。
 */
export function admitGeneralMutationStatements(
  rawInputs: readonly string[],
  defaultDatabase: string | null,
  maxStatements = 50,
  engine: DatabaseEngine = 'mysql',
): AdmittedMutationStatement[] {
  const batch = classifyDatabaseSqlBatch(rawInputs, maxStatements, engine)
  if (batch.mode !== 'mutation') {
    throw new Error('database_mutate 只接受插入、更新、删除或结构变更语句')
  }
  return batch.statements.map(item => {
    assertGeneralDatabaseSqlAllowed(item.sql, defaultDatabase, engine)
    return buildRawMutationEntry(item.sql, item.operation!, engine)
  })
}

function describeExecutionMode(
  statements: readonly ConsentPreviewItem[],
  engine: DatabaseEngine,
): string {
  if (statements.some(item => item.operation === 'ddl')) {
    if (engine === 'postgresql' || engine === 'sqlite') {
      return '包含 DDL 结构变更（单一事务内执行，失败自动回滚）'
    }
    if (engine === 'mariadb') return '包含 DDL 结构变更（顺序执行，MariaDB 会隐式提交）'
    return '包含 DDL 结构变更（顺序执行，MySQL 会隐式提交）'
  }
  if (statements.some(item => item.operation !== undefined)) {
    return '纯数据变更（单事务原子执行，失败自动回滚）'
  }
  return '只读查询'
}

function formatConnectionLine(target: ResolvedAgentDatabaseTarget): string {
  const engineLabel = engineDisplayName(target.profile.engine)
  if (target.profile.engine === 'sqlite') {
    return `${target.profile.name} (${engineLabel} · ${target.profile.filePath ?? '本地文件'})`
  }
  const tunnelNote = target.profile.sshConnectionId ? '，经 SSH 隧道' : ''
  return `${target.profile.name} (${engineLabel} · ${target.profile.host}:${target.profile.port}${tunnelNote})`
}

function buildSqlPreviewBlock(statements: readonly ConsentPreviewItem[]): string {
  const chunks: string[] = []
  let charCount = 0
  for (const [index, item] of statements.entries()) {
    const line = `-- [${index + 1}/${statements.length}] ${item.summary}\n${item.sql};`
    if (charCount + line.length > MAX_SQL_PREVIEW_CHARS) {
      chunks.push(`-- ... 其余 ${statements.length - index} 条语句已省略预览 ...`)
      break
    }
    chunks.push(line)
    charCount += line.length
  }
  return chunks.join('\n')
}

function buildConsentCardDetail(input: {
  target: ResolvedAgentDatabaseTarget
  defaultDatabase: string | null
  statements: readonly ConsentPreviewItem[]
  permissionNote?: string
}): string {
  const { target, defaultDatabase, statements, permissionNote } = input
  const objectLabels = [
    ...new Set(
      statements.flatMap(item =>
        item.targets.map(t => `${t.schema}.${t.table} (${t.operation.toUpperCase()})`),
      ),
    ),
  ]
  const warnings = [...new Set(statements.flatMap(item => item.risks))]
  const lines = [
    `- 连接：${formatConnectionLine(target)}`,
    `- 默认库：${defaultDatabase ?? '未指定（按语句显式库名执行）'}`,
    `- 涉及对象：${objectLabels.length > 0 ? objectLabels.join('、') : '连接级通用 SQL'}`,
    ...(permissionNote ? [`- 权限：${permissionNote}`] : []),
    `- 执行模式：${describeExecutionMode(statements, target.profile.engine)}`,
  ]
  if (warnings.length > 0) lines.push(`- 风险提示：${warnings.join('；')}`)
  const preview = buildSqlPreviewBlock(statements)
  const encodedPreview = Buffer.from(preview, 'utf8').toString('base64url')
  lines.push('', '```sql', preview, '```', '', `${SQL_PREVIEW_MARKER}${encodedPreview}`)
  return lines.join('\n')
}

function minimumModeForOperations(
  operations: readonly DatabasePermissionKey[],
): DatabaseAgentAccessMode {
  if (operations.includes('ddl')) return 'full'
  if (operations.some(op => op !== 'select')) return 'readwrite'
  return 'readonly'
}

function buildTargetElevation(
  targets: readonly { schema: string; table: string; operation: DatabasePermissionKey }[],
): DatabasePermissionElevation {
  const map = new Map<string, DatabaseTablePermission>()
  for (const target of targets) {
    const key = `${target.schema.toLowerCase()}\0${target.table.toLowerCase()}`
    const flags: DatabasePermissionFlags = map.get(key) ?? {
      select: false,
      insert: false,
      update: false,
      delete: false,
      ddl: false,
    }
    flags[target.operation] = true
    map.set(key, { schema: target.schema, table: target.table, ...flags })
  }
  return { targets: [...map.values()] }
}

function modeLabel(mode: DatabaseAgentAccessMode): string {
  if (mode === 'full') return '完整访问（包含 DDL）'
  if (mode === 'readwrite') return '数据读写'
  return '只读'
}

function describeElevation(elevation: DatabasePermissionElevation): string {
  const segments: string[] = []
  if (elevation.mode) segments.push(modeLabel(elevation.mode))
  if (elevation.connectionPermissions?.select) segments.push('连接级读取')
  if (elevation.targets?.length) {
    const names = elevation.targets.map(rule => `${rule.schema}.${rule.table}`).join('、')
    segments.push(`${names} 的指定操作`)
  }
  return segments.join('；')
}

function highestEffectiveMode(
  baseMode: DatabaseAgentAccessMode,
  elevation: DatabasePermissionElevation | undefined,
): DatabaseAgentAccessMode {
  if (!elevation?.mode) return baseMode
  return MODE_RANK[elevation.mode] > MODE_RANK[baseMode] ? elevation.mode : baseMode
}

/** 计算一批变更语句相对当前策略与既有提权所欠缺的增量提权；无需提权时返回 `undefined`。 */
export function requestedMutationElevation(
  target: ResolvedAgentDatabaseTarget,
  statements: readonly AdmittedMutationStatement[],
  existingElevation?: DatabasePermissionElevation,
): DatabasePermissionElevation | undefined {
  const access = target.profile.agentAccess
  const targets = statements.flatMap(item => item.targets)
  const operations: DatabasePermissionKey[] =
    targets.length > 0
      ? targets.map(item => item.operation)
      : statements.map(item => item.operation)
  const effectiveMode = highestEffectiveMode(access.mode, existingElevation)
  const neededMode = minimumModeForOperations(operations)
  const modeDelta: DatabasePermissionElevation | undefined =
    MODE_RANK[neededMode] > MODE_RANK[effectiveMode] ? { mode: neededMode } : undefined
  const denied = deniedTargets(access, targets, existingElevation, target.profile.engine)
  const targetDelta = denied.length > 0 ? buildTargetElevation(denied) : undefined
  return mergePermissionElevations(modeDelta, targetDelta)
}

async function promptDatabaseDecision(
  ctx: Context,
  exec: ToolRunContext,
  input: {
    target: ResolvedAgentDatabaseTarget
    header: string
    question: string
    detail: string
    allowOnceLabel: string
    allowSessionLabel?: string
  },
): Promise<'once' | 'session' | 'deny'> {
  const questionId = `mydsh-database-consent:${input.target.profile.id}`
  const options = [
    { label: input.allowOnceLabel, description: '只授权本次调用中的全部操作执行一次。' },
    ...(input.allowSessionLabel
      ? [
          {
            label: input.allowSessionLabel,
            description: '在当前 Agent 实例和当前连接版本内记住这次授权。',
          },
        ]
      : []),
    { label: '拒绝', description: '拒绝本次数据库操作。' },
  ]
  const answer: AskUserQuestionAnswer = await ctx.userQuestions.ask({
    questions: [
      {
        id: questionId,
        header: input.header,
        question: input.question,
        detail: input.detail,
        options,
      },
    ],
    ...(exec.agent ? { agent: exec.agent } : {}),
    signal: exec.signal,
  })
  const selected = answer.answers.find(item => item.id === questionId)?.selected ?? []
  if (input.allowSessionLabel && selected.includes(input.allowSessionLabel)) return 'session'
  if (selected.includes(input.allowOnceLabel)) return 'once'
  return 'deny'
}

/** 当只读查询命中受表级规则限制的目标表时向用户申请本次或本会话读取提权。 */
export async function ensureReadElevation(input: {
  ctx: Context
  exec: ToolRunContext
  target: ResolvedAgentDatabaseTarget
  catalog?: string | null
  defaultDatabase: string | null
  queries: readonly AdmittedReadQuery[]
  existingElevation?: DatabasePermissionElevation
}): Promise<DatabasePermissionElevation | undefined> {
  const { ctx, exec, target, catalog, defaultDatabase, queries, existingElevation } = input
  const denied = deniedTargets(
    target.profile.agentAccess,
    queries.flatMap(item => item.targets),
    existingElevation,
    target.profile.engine,
  )
  if (denied.length === 0) return existingElevation
  const liveAgent = ctx.mydshConnectionAccess.assertMainAgent(exec.agent)
  const delta = buildTargetElevation(denied)
  const decision = await promptDatabaseDecision(ctx, exec, {
    target,
    header: '数据库读取提权',
    question: `当前权限不允许读取 ${denied.length} 个目标表。是否临时提权并执行这次读取？`,
    detail: buildConsentCardDetail({
      target,
      defaultDatabase,
      statements: queries.map(item => ({
        sql: item.sql,
        summary: '读取查询',
        targets: item.targets,
        risks: [],
      })),
      permissionNote: `${modeLabel(target.profile.agentAccess.mode)} → ${describeElevation(delta)}`,
    }),
    allowOnceLabel: '提权并允许本次查询',
    allowSessionLabel: '本次会话允许该读取提权',
  })
  if (decision === 'deny') throw new Error('USER_REJECTED：用户拒绝了此次数据库读取提权')
  const merged = mergePermissionElevations(existingElevation, delta)
  if (decision === 'session' && merged) {
    DatabaseConnections.grantAgentElevation(ctx.mydshDatabase, liveAgent, target, merged, catalog)
  }
  return merged
}

function collectDeniedStructureRules(
  target: ResolvedAgentDatabaseTarget,
  structure: DatabaseStructureRequest,
  existingElevation?: DatabasePermissionElevation,
): DatabaseTablePermission[] {
  const engine = target.profile.engine
  if (!structure.schema || isSystemSchema(structure.schema, engine)) return []
  const access = target.profile.agentAccess
  if (
    structure.action === 'tables' &&
    !canListSchema(access, structure.schema, existingElevation, engine)
  ) {
    return [
      {
        schema: structure.schema,
        table: '*',
        select: true,
        insert: false,
        update: false,
        delete: false,
        ddl: false,
      },
    ]
  }
  const needsTableDetail = structure.action === 'columns' || structure.action === 'indexes'
  if (
    needsTableDetail &&
    structure.table &&
    !resolveTablePermissions(access, structure.schema, structure.table, existingElevation, engine)
      .select
  ) {
    return [
      {
        schema: structure.schema,
        table: structure.table,
        select: true,
        insert: false,
        update: false,
        delete: false,
        ddl: false,
      },
    ]
  }
  return []
}

/** 当结构发现被表级规则拦截时，向用户申请单次或本会话结构读取提权。 */
export async function ensureStructureElevation(input: {
  ctx: Context
  exec: ToolRunContext
  target: ResolvedAgentDatabaseTarget
  catalog?: string | null
  structure: DatabaseStructureRequest
  existingElevation?: DatabasePermissionElevation
}): Promise<DatabasePermissionElevation | undefined> {
  const { ctx, exec, target, catalog, structure, existingElevation } = input
  const deniedRules = collectDeniedStructureRules(target, structure, existingElevation)
  if (deniedRules.length === 0) return existingElevation
  const liveAgent = ctx.mydshConnectionAccess.assertMainAgent(exec.agent)
  const delta: DatabasePermissionElevation = { targets: deniedRules }
  const scopeLabel =
    structure.action === 'tables'
      ? `${structure.schema}.* 的表列表`
      : `${structure.schema}.${structure.table} 的结构`
  const displayDb =
    catalog && structure.schema
      ? `${catalog}.${structure.schema}`
      : (catalog ?? structure.schema ?? null)
  const detail = [
    `- 连接：${formatConnectionLine(target)}`,
    `- 默认库：${displayDb ?? '未指定'}`,
    `- 申请范围：${scopeLabel}`,
  ].join('\n')
  const decision = await promptDatabaseDecision(ctx, exec, {
    target,
    header: '数据库结构读取提权',
    question: '当前权限不允许读取所选表结构。是否临时提权并继续？',
    detail,
    allowOnceLabel: '提权并允许本次读取',
    allowSessionLabel: '本次会话允许该读取提权',
  })
  if (decision === 'deny') throw new Error('USER_REJECTED：用户拒绝了此次数据库结构读取提权')
  const merged = mergePermissionElevations(existingElevation, delta)
  if (decision === 'session' && merged) {
    DatabaseConnections.grantAgentElevation(ctx.mydshDatabase, liveAgent, target, merged, catalog)
  }
  return merged
}

function buildOnceApprovalLabel(needsElevation: boolean, count: number): string {
  if (needsElevation) return '提权并允许本次操作'
  return count === 1 ? '允许本次操作' : `允许本次（全部 ${count} 条）`
}

function requiresPerCallMutationConfirmation(
  target: ResolvedAgentDatabaseTarget,
  catalog: string | null | undefined,
  statements: readonly AdmittedMutationStatement[],
): boolean {
  const engine = target.profile.engine
  // PostgreSQL 跨默认物理库变更强制逐次确认，防止单一测试库的会话授权外溢到其他物理库。
  const defaultCatalog =
    engine === 'postgresql' ? target.profile.database?.trim() || 'postgres' : null
  const isCrossCatalog =
    engine === 'postgresql' &&
    Boolean(catalog) &&
    catalog!.toLowerCase() !== defaultCatalog!.toLowerCase()
  if (isCrossCatalog) return true
  return statements.some(item => destructiveMutationReasons(item.sql, engine).length > 0)
}

function enrichMutationRisks(
  statements: readonly AdmittedMutationStatement[],
  engine: DatabaseEngine,
): AdmittedMutationStatement[] {
  return statements.map(item => {
    const destructive = destructiveMutationReasons(item.sql, engine)
    return destructive.length > 0
      ? { ...item, risks: [...new Set([...destructive, ...item.risks])] }
      : item
  })
}

function issueApprovedLease(input: {
  ctx: Context
  exec: ToolRunContext
  target: ResolvedAgentDatabaseTarget
  catalog?: string | null | undefined
  decision: 'once' | 'session' | 'deny'
  perCallOnly: boolean
  needsElevation: boolean
  mergedElevation: DatabasePermissionElevation | undefined
}): {
  lease: ConnectionLease
  elevation: DatabasePermissionElevation | undefined
  authorization: DatabaseMutationAuthorization
} {
  const { ctx, exec, target, catalog, decision, perCallOnly, needsElevation, mergedElevation } =
    input
  if (decision === 'session' && !perCallOnly) {
    if (!exec.agent) throw new Error('NOT_AUTHORIZED：数据库提权需要当前会话身份')
    if (needsElevation && mergedElevation) {
      DatabaseConnections.grantAgentElevation(
        ctx.mydshDatabase,
        exec.agent,
        target,
        mergedElevation,
        catalog,
      )
    }
    ctx.mydshConnectionAccess.grantSessionConsent(exec.agent, {
      name: target.profile.name,
      connection: target.connection,
      dependencies: target.dependencies,
    })
    const lease = ctx.mydshConnectionAccess.acquireLease(exec.agent, {
      name: target.profile.name,
      connection: target.connection,
      dependencies: target.dependencies,
      requireSessionConsent: true,
    })
    return {
      lease,
      elevation: mergedElevation,
      authorization: needsElevation ? 'elevated-session' : 'approved-session',
    }
  }
  if (decision === 'once') {
    const lease = ctx.mydshConnectionAccess.acquireLease(exec.agent, {
      name: target.profile.name,
      connection: target.connection,
      dependencies: target.dependencies,
      requireSessionConsent: false,
    })
    return {
      lease,
      elevation: mergedElevation,
      authorization: needsElevation ? 'elevated-once' : 'approved-once',
    }
  }
  throw new Error('USER_REJECTED：用户拒绝了此次数据库变更操作')
}

/**
 * 申请数据库变更执行租约；若当前连接已获会话授权且非破坏性/跨库/提权操作则直接复用，
 * 否则弹出确认卡并在批准后签发单次或会话级租约与对应提权状态。
 */
export async function acquireMutationLease(
  ctx: Context,
  exec: ToolRunContext,
  input: {
    target: ResolvedAgentDatabaseTarget
    catalog?: string | null
    defaultDatabase: string | null
    statements: readonly AdmittedMutationStatement[]
    existingElevation?: DatabasePermissionElevation | undefined
    requestedElevation?: DatabasePermissionElevation | undefined
  },
): Promise<{
  lease: ConnectionLease
  elevation: DatabasePermissionElevation | undefined
  authorization: DatabaseMutationAuthorization
}> {
  const { target, catalog, defaultDatabase, statements, existingElevation, requestedElevation } =
    input
  const needsElevation = requestedElevation !== undefined
  const perCallOnly = requiresPerCallMutationConfirmation(target, catalog, statements)
  const hasSession = ctx.mydshConnectionAccess.hasSessionConsent(
    exec.agent,
    target.connection,
    target.dependencies,
  )
  if (hasSession && !needsElevation && !perCallOnly) {
    const lease = ctx.mydshConnectionAccess.acquireLease(exec.agent, {
      name: target.profile.name,
      connection: target.connection,
      dependencies: target.dependencies,
      requireSessionConsent: true,
    })
    return { lease, elevation: existingElevation, authorization: 'session-reused' }
  }

  const mergedElevation = mergePermissionElevations(existingElevation, requestedElevation)
  const permissionNote =
    needsElevation && requestedElevation
      ? `${modeLabel(target.profile.agentAccess.mode)} → ${describeElevation(requestedElevation)}`
      : undefined
  const decision = await promptDatabaseDecision(ctx, exec, {
    target,
    header: needsElevation ? '数据库权限提权' : '数据库变更确认',
    question: needsElevation
      ? `当前权限不允许这次操作。是否临时提权并执行以下 ${statements.length} 条语句？`
      : `允许对数据库连接「${target.profile.name}」执行以下 ${statements.length} 条操作吗？`,
    detail: buildConsentCardDetail({
      target,
      defaultDatabase,
      statements: enrichMutationRisks(statements, target.profile.engine),
      ...(permissionNote ? { permissionNote } : {}),
    }),
    allowOnceLabel: buildOnceApprovalLabel(needsElevation, statements.length),
    ...(perCallOnly
      ? {}
      : { allowSessionLabel: needsElevation ? '本次会话允许该提权' : '本次会话允许该连接变更' }),
  })
  return issueApprovedLease({
    ctx,
    exec,
    target,
    catalog,
    decision,
    perCallOnly,
    needsElevation,
    mergedElevation,
  })
}
