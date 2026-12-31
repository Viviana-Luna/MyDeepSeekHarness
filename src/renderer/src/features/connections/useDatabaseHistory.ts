/**
 * 数据库窗口级查询历史 Hook：运行在 renderer，仅在当前窗口内存中保存最近成功的 SQL 查询，
 * 不落盘也不包含凭据，窗口关闭时自然释放。
 */
import { useRef, useState } from 'react'
import type {
  DatabaseProfile,
  DatabaseResult,
} from '../../../../../packages/connections/database/types.d.ts'

const MAX_HISTORY_ENTRIES = 30

/** 单条成功执行过的 SQL 查询历史记录，点击恢复时仅回填草稿不自动执行。 */
export interface DatabaseHistoryEntry {
  readonly id: number
  readonly connectionId: string
  readonly connectionName: string
  readonly catalog?: string | null
  readonly schema: string | null
  readonly sql: string
  readonly executedAt: number
  readonly rowCount: number
  readonly elapsedMs: number
}

interface RecordDatabaseHistoryInput {
  readonly profile: DatabaseProfile
  readonly catalog?: string | null
  readonly schema: string | null
  readonly sql: string
  readonly result: DatabaseResult
}

/** 记录当前窗口内成功完成的 SQL 查询，按倒序保留最近 30 条。 */
export function useDatabaseHistory() {
  const [entries, setEntries] = useState<DatabaseHistoryEntry[]>([])
  const sequenceRef = useRef(0)

  const record = ({ profile, catalog, schema, sql, result }: RecordDatabaseHistoryInput) => {
    sequenceRef.current += 1
    const entry: DatabaseHistoryEntry = {
      id: sequenceRef.current,
      connectionId: profile.id,
      connectionName: profile.name,
      catalog: catalog ?? null,
      schema,
      sql,
      executedAt: Date.now(),
      rowCount: result.rowCount,
      elapsedMs: result.elapsedMs,
    }
    setEntries(current => [entry, ...current].slice(0, MAX_HISTORY_ENTRIES))
  }

  return { entries, record }
}
