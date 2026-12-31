/**
 * 数据库连接「Agent 权限」配置标签页：运行在 renderer，提供模型开放开关、三档访问上限与
 * 表级细粒度覆盖规则编辑。纯受控策略表单，不访问凭据或数据库连接。
 */
import { Button, Checkbox, Input } from 'antd'
import { Plus, ShieldCheck, Trash2 } from 'lucide-react'
import { useId } from 'react'
import { SettingsSwitch } from '../settings/SettingsPrimitives.tsx'
import type {
  DatabaseAgentAccess,
  DatabaseAgentAccessMode,
  DatabaseEngine,
  DatabasePermissionFlags,
  DatabasePermissionKey,
  DatabaseTablePermission,
} from '../../../../../packages/connections/database/types.d.ts'

const MAX_TABLE_RULES = 200

const MYSQL_SYSTEM_SCHEMAS: ReadonlySet<string> = new Set([
  'information_schema',
  'mysql',
  'performance_schema',
  'sys',
])

const POSTGRES_SYSTEM_SCHEMAS: ReadonlySet<string> = new Set([
  'information_schema',
  'pg_catalog',
  'pg_toast',
])

const SQLITE_RESERVED_NAMES: ReadonlySet<string> = new Set([
  'sqlite_master',
  'sqlite_schema',
  'sqlite_temp_master',
  'sqlite_temp_schema',
])

const PERMISSION_COLUMNS: readonly {
  readonly key: DatabasePermissionKey
  readonly label: string
  readonly short: string
}[] = [
  { key: 'select', label: '查询与结构（SELECT）', short: '查询' },
  { key: 'insert', label: '新增（INSERT）', short: '新增' },
  { key: 'update', label: '修改（UPDATE）', short: '修改' },
  { key: 'delete', label: '删除（DELETE）', short: '删除' },
  { key: 'ddl', label: '结构变更（DDL）', short: 'DDL' },
]

const TIER_CAPABILITIES: Record<DatabaseAgentAccessMode, DatabasePermissionFlags> = {
  readonly: { select: true, insert: false, update: false, delete: false, ddl: false },
  readwrite: { select: true, insert: true, update: true, delete: true, ddl: false },
  full: { select: true, insert: true, update: true, delete: true, ddl: true },
}

const ACCESS_TIERS: readonly {
  readonly mode: DatabaseAgentAccessMode
  readonly label: string
  readonly description: string
}[] = [
  { mode: 'readonly', label: '只读', description: '读取结构和查询数据，不允许写入或 DDL。' },
  { mode: 'readwrite', label: '数据读写', description: '允许增删改查，不允许修改表结构。' },
  { mode: 'full', label: '完整访问', description: '允许业务表 DML、DDL、TRUNCATE 和重命名。' },
]

function isReservedSystemSchema(schema: string, engine: DatabaseEngine = 'mysql'): boolean {
  const lower = schema.toLowerCase()
  if (engine === 'postgresql') {
    return (
      POSTGRES_SYSTEM_SCHEMAS.has(lower) ||
      lower.startsWith('pg_temp_') ||
      lower.startsWith('pg_toast_temp_')
    )
  }
  if (engine === 'sqlite') {
    return SQLITE_RESERVED_NAMES.has(lower) || lower.startsWith('sqlite_')
  }
  return MYSQL_SYSTEM_SCHEMAS.has(lower)
}

function clampRulePermissions(
  rule: DatabaseTablePermission,
  mode: DatabaseAgentAccessMode,
): DatabaseTablePermission {
  const cap = TIER_CAPABILITIES[mode]
  return {
    ...rule,
    select: rule.select && cap.select,
    insert: rule.insert && cap.insert,
    update: rule.update && cap.update,
    delete: rule.delete && cap.delete,
    ddl: rule.ddl && cap.ddl,
  }
}

function resolveSchemaPlaceholder(engine: DatabaseEngine): string {
  if (engine === 'postgresql') return 'public（Schema）'
  if (engine === 'sqlite') return 'main'
  return '数据库名（schema）'
}

function resolveInitialSchema(engine: DatabaseEngine, defaultDatabase?: string | null): string {
  if (engine === 'sqlite') return 'main'
  if (engine === 'postgresql') return 'public'
  return defaultDatabase || ''
}

/** 生成默认数据库模型访问策略：连接默认关闭，开启后默认只读且无表级规则。 */
export function createDefaultAgentAccess(): DatabaseAgentAccess {
  return { enabled: false, mode: 'readonly', tableRules: [] }
}

/** 深拷贝已有模型访问策略；历史连接缺失该字段时回退为默认关闭策略。 */
export function cloneAgentAccess(source?: DatabaseAgentAccess): DatabaseAgentAccess {
  if (!source) return createDefaultAgentAccess()
  return {
    enabled: source.enabled,
    mode: source.mode,
    tableRules: source.tableRules.map(rule => ({ ...rule })),
  }
}

/** 校验表级规则草稿：拦截空目标、系统库、SQLite 系统保留表与重复项，合法时返回 null。 */
export function validateAgentAccessDraft(
  access: DatabaseAgentAccess,
  engine: DatabaseEngine = 'mysql',
): string | null {
  if (access.tableRules.length > MAX_TABLE_RULES) {
    return `表级权限规则最多允许 ${MAX_TABLE_RULES} 条`
  }
  const seen = new Set<string>()
  for (let index = 0; index < access.tableRules.length; index += 1) {
    const rule = access.tableRules[index]!
    const schema = rule.schema.trim()
    const table = rule.table.trim()
    const rowNumber = index + 1
    if (!schema || !table) {
      return `第 ${rowNumber} 条表级规则必须填写数据库和表名（支持 *）`
    }
    if (isReservedSystemSchema(schema, engine)) {
      return `第 ${rowNumber} 条规则不能针对系统库 ${schema}`
    }
    if (engine === 'sqlite' && table.toLowerCase().startsWith('sqlite_')) {
      return `第 ${rowNumber} 条规则不能针对系统保留表 ${table}`
    }
    const dedupeKey = `${schema.toLowerCase()}\0${table.toLowerCase()}`
    if (seen.has(dedupeKey)) return `表级规则存在重复目标：${schema}.${table}`
    seen.add(dedupeKey)
  }
  return null
}

/** 生成用于数据库工作区底栏与摘要区的紧凑模型权限说明文本。 */
export function formatAgentAccessSummary(access: DatabaseAgentAccess): string {
  if (!access.enabled) return '模型访问已关闭'
  const tierLabel = ACCESS_TIERS.find(item => item.mode === access.mode)?.label ?? '只读'
  if (access.tableRules.length > 0) {
    return `模型已开放 · ${tierLabel} · 表规则 ${access.tableRules.length} 条`
  }
  return `模型已开放 · ${tierLabel}`
}

/** 「Agent 权限」标签页组件的参数契约。 */
export interface DatabaseAgentAccessTabProps {
  value: DatabaseAgentAccess
  onChange: (next: DatabaseAgentAccess) => void
  engine?: DatabaseEngine | undefined
  availableSchemas?: readonly string[] | undefined
  availableTables?: Readonly<Record<string, readonly { name: string }[]>> | undefined
  defaultDatabase?: string | null | undefined
}

function TableRuleEditorRow({
  index,
  rule,
  mode,
  schemaListId,
  schemaPlaceholder,
  availableTables,
  onPatch,
  onRemove,
}: {
  index: number
  rule: DatabaseTablePermission
  mode: DatabaseAgentAccessMode
  schemaListId: string
  schemaPlaceholder: string
  availableTables?: Readonly<Record<string, readonly { name: string }[]>> | undefined
  onPatch: (index: number, patch: Partial<DatabaseTablePermission>) => void
  onRemove: (index: number) => void
}) {
  const rowNumber = index + 1
  const tableListId = `${schemaListId}-tables-${index}`
  const trimmedSchema = rule.schema.trim()
  const tableSuggestions = trimmedSchema ? (availableTables?.[trimmedSchema] ?? []) : []
  const allowed = TIER_CAPABILITIES[mode]

  return (
    <div className="database-agent-rule" role="group" aria-label={`表级规则 ${rowNumber}`}>
      <div className="database-agent-rule-targets">
        <Input
          size="small"
          list={schemaListId}
          value={rule.schema}
          maxLength={64}
          placeholder={schemaPlaceholder}
          aria-label={`第 ${rowNumber} 条规则数据库名`}
          onChange={event => onPatch(index, { schema: event.target.value })}
        />
        <span aria-hidden="true">.</span>
        <Input
          size="small"
          list={tableListId}
          value={rule.table}
          maxLength={64}
          placeholder="表名或 *"
          aria-label={`第 ${rowNumber} 条规则表名`}
          onChange={event => onPatch(index, { table: event.target.value })}
        />
        <datalist id={tableListId}>
          <option value="*" />
          {tableSuggestions.map(item => (
            <option key={item.name} value={item.name} />
          ))}
        </datalist>
        <Button
          size="small"
          type="text"
          danger
          aria-label={`删除第 ${rowNumber} 条表级规则`}
          icon={<Trash2 size={14} />}
          onClick={() => onRemove(index)}
        />
      </div>
      <div className="database-agent-rule-flags">
        {PERMISSION_COLUMNS.map(column => (
          <Checkbox
            key={column.key}
            checked={rule[column.key] && allowed[column.key]}
            disabled={!allowed[column.key]}
            onChange={event => onPatch(index, { [column.key]: event.target.checked })}
          >
            {column.short}
          </Checkbox>
        ))}
      </div>
    </div>
  )
}

/** 渲染数据库连接弹窗中的模型访问开关、权限档位与表级细粒度规则编辑器。 */
export function DatabaseAgentAccessTab({
  value,
  onChange,
  engine = 'mysql',
  availableSchemas,
  availableTables,
  defaultDatabase,
}: DatabaseAgentAccessTabProps) {
  const schemaListId = useId()
  const schemaSuggestions = (availableSchemas ?? []).filter(
    name => !isReservedSystemSchema(name, engine),
  )
  const schemaPlaceholder = resolveSchemaPlaceholder(engine)

  const handleModeChange = (mode: DatabaseAgentAccessMode) => {
    onChange({
      ...value,
      mode,
      tableRules: value.tableRules.map(rule => clampRulePermissions(rule, mode)),
    })
  }

  const handleAddRule = () => {
    const schema = schemaSuggestions[0] || resolveInitialSchema(engine, defaultDatabase)
    onChange({
      ...value,
      tableRules: [...value.tableRules, { schema, table: '*', ...TIER_CAPABILITIES[value.mode] }],
    })
  }

  const handlePatchRule = (index: number, patch: Partial<DatabaseTablePermission>) => {
    const nextRules = value.tableRules.map((item, position) =>
      position === index ? clampRulePermissions({ ...item, ...patch }, value.mode) : item,
    )
    onChange({ ...value, tableRules: nextRules })
  }

  const handleRemoveRule = (index: number) => {
    onChange({
      ...value,
      tableRules: value.tableRules.filter((_, position) => position !== index),
    })
  }

  return (
    <div className="database-agent-tab">
      <div className="database-agent-switch-row">
        <div>
          <div className="database-agent-title">
            <ShieldCheck size={15} aria-hidden="true" />
            <span>向模型开放此连接</span>
          </div>
          <p className="database-agent-hint">
            关闭后模型工具不会发现或访问该连接。开启后选择最高权限档位，写入和 DDL 仍会单独确认。
          </p>
        </div>
        <SettingsSwitch
          aria-label="向模型开放此连接"
          checked={value.enabled}
          onChange={enabled => onChange({ ...value, enabled })}
        />
      </div>

      {value.enabled && (
        <>
          <section className="database-agent-section" aria-label="Agent 权限档位">
            <div className="database-agent-section-head">
              <div>
                <strong>连接权限档位</strong>
                <p className="database-agent-hint">
                  档位决定默认能力；表级规则只会进一步收窄。越过权限墙时可临时申请本次或本会话提权。
                </p>
              </div>
            </div>
            <div className="database-agent-mode-grid" aria-label="Agent 权限档位">
              {ACCESS_TIERS.map(tier => (
                <button
                  key={tier.mode}
                  type="button"
                  aria-pressed={value.mode === tier.mode}
                  data-mode={tier.mode}
                  className="database-agent-mode"
                  onClick={() => handleModeChange(tier.mode)}
                >
                  <strong>{tier.label}</strong>
                  <span>{tier.description}</span>
                </button>
              ))}
            </div>
            {value.mode === 'full' && (
              <p className="database-agent-warning">
                完整访问允许模型创建、修改、删除和清空业务表，请为 Agent 使用独立数据库账号。
              </p>
            )}
          </section>

          <section className="database-agent-section" aria-label="表级细粒度规则">
            <div className="database-agent-section-head">
              <div>
                <strong>
                  表级细粒度规则（{value.tableRules.length}/{MAX_TABLE_RULES}）
                </strong>
                <p className="database-agent-hint">
                  精确表优先于整库通配；未匹配规则时使用连接档位。系统库始终禁止。
                </p>
              </div>
              <Button size="small" icon={<Plus size={14} />} onClick={handleAddRule}>
                添加表规则
              </Button>
            </div>
            <datalist id={schemaListId}>
              {schemaSuggestions.map(name => (
                <option key={name} value={name} />
              ))}
            </datalist>
            {value.tableRules.length === 0 ? (
              <div className="database-agent-empty">
                未配置单独表规则，连接内业务表使用上方档位。
              </div>
            ) : (
              <div className="database-agent-rule-list">
                {value.tableRules.map((rule, index) => (
                  <TableRuleEditorRow
                    key={index}
                    index={index}
                    rule={rule}
                    mode={value.mode}
                    schemaListId={schemaListId}
                    schemaPlaceholder={schemaPlaceholder}
                    availableTables={availableTables}
                    onPatch={handlePatchRule}
                    onRemove={handleRemoveRule}
                  />
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  )
}
