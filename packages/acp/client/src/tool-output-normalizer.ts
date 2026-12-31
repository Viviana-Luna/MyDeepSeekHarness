/**
 * ACP 工具输出结构化归一化器：从 `tool_call` / `tool_call_update` 的 `content` 与 `rawOutput` 中提取
 * 增量文本（`delta`/`chunk`）、`stdout`/`stderr`/退出码、`terminalId`、代码 Diff 与耗时，并保留尾部有界窗口。
 * 无状态纯函数模块，由 `update-normalizer.ts` 复用。
 */
import type { AcpToolDiff } from '../types.d.ts'
import { extractTextFromAcpContent } from './plan-extractor.ts'
import { buildUnifiedDiff } from './text-diff.ts'

const MAX_TOOL_OUTPUT_CHARS = 64_000
const MAX_DIFF_CHARS = 4_000
const MAX_COMPACT_DIFF_FALLBACK_CHARS = 256
const MAX_TOOL_DIFFS = 20

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readString(record: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return null
}

/** 读取记录中的非负有限数值字段（用于提取退出码与耗时）。 */
export function readOptionalFiniteNumber(
  record: Record<string, unknown>,
  ...keys: string[]
): number | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  }
  return undefined
}

/** 保留长输出的尾部窗口，防止超长命令刷屏截断末尾关键错误信息与退出码。 */
export function truncateTailText(value: string, limit = MAX_TOOL_OUTPUT_CHARS): string {
  if (value.length <= limit) return value
  return `[较早输出已省略]\n${value.slice(value.length - limit)}`
}

function readDeltaText(record: Record<string, unknown>): string | null {
  if (typeof record.delta === 'string') return record.delta
  if (typeof record.chunk === 'string') return record.chunk
  return null
}

function readOutputText(record: Record<string, unknown>): string | null {
  if (typeof record.output === 'string') return record.output
  if (typeof record.text === 'string') return record.text
  return null
}

/** 归一化工具调用的 `rawOutput` 载荷，识别终端增量块、标准输出/错误流、退出码与托管终端标识。 */
export function formatStructuredToolOutput(
  rawOutput: unknown,
  stringifyFallback: (value: unknown, skipEmpty?: boolean) => string | null,
): {
  readonly text: string | null
  readonly isDelta: boolean
  readonly terminalId?: string
  readonly durationMs?: number
} {
  if (rawOutput === undefined || rawOutput === null) return { text: null, isDelta: false }
  if (typeof rawOutput === 'string') {
    return { text: rawOutput.length > 0 ? truncateTailText(rawOutput) : null, isDelta: false }
  }
  if (!isRecord(rawOutput)) {
    return { text: stringifyFallback(rawOutput, true), isDelta: false }
  }
  const terminalId = readString(rawOutput, 'terminalId', 'terminal_id') ?? undefined
  const durationMs = readOptionalFiniteNumber(rawOutput, 'durationMs', 'duration_ms', 'elapsedMs')
  const deltaText = readDeltaText(rawOutput)
  if (deltaText !== null && deltaText.length > 0) {
    return {
      text: truncateTailText(deltaText),
      isDelta: true,
      ...(terminalId ? { terminalId } : {}),
      ...(durationMs === undefined ? {} : { durationMs }),
    }
  }
  const stdout = typeof rawOutput.stdout === 'string' ? rawOutput.stdout : null
  const stderr = typeof rawOutput.stderr === 'string' ? rawOutput.stderr : null
  const output = readOutputText(rawOutput)
  const exitCode = readOptionalFiniteNumber(rawOutput, 'exitCode', 'exit_code')
  if (stdout !== null || stderr !== null || output !== null || exitCode !== undefined) {
    const sections: string[] = []
    if (output !== null && output.length > 0) sections.push(output)
    if (stdout !== null && stdout.length > 0) sections.push(stdout)
    if (stderr !== null && stderr.length > 0) sections.push(`[stderr]\n${stderr}`)
    if (exitCode !== undefined) sections.push(`[exit code: ${String(exitCode)}]`)
    const joined = sections.join('\n').trim()
    return {
      text: joined.length > 0 ? truncateTailText(joined) : null,
      isDelta: false,
      ...(terminalId ? { terminalId } : {}),
      ...(durationMs === undefined ? {} : { durationMs }),
    }
  }
  return {
    text: stringifyFallback(rawOutput, true),
    isDelta: false,
    ...(terminalId ? { terminalId } : {}),
    ...(durationMs === undefined ? {} : { durationMs }),
  }
}

function normalizeDisplayPath(rawPath: string): string {
  return rawPath.trim().replace(/^\/+([a-z]:(?:\/|\\|$))/iu, '$1')
}

function truncatePreview(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit)}…` : value
}

/** 从工具调用的 `content` 字段中提取输出文本、托管终端标识（`type: 'terminal'`）与统一代码差异。 */
export function extractToolContentAndDiffs(rawContent: unknown): {
  outputText: string | null
  terminalId?: string
  diffs: AcpToolDiff[]
} {
  if (!Array.isArray(rawContent)) {
    const terminalId = isRecord(rawContent)
      ? (readString(rawContent, 'terminalId', 'terminal_id') ?? undefined)
      : undefined
    const text = extractTextFromAcpContent(rawContent)
    return {
      outputText: text ? truncateTailText(text) : null,
      ...(terminalId ? { terminalId } : {}),
      diffs: [],
    }
  }
  const textParts: string[] = []
  const diffs: AcpToolDiff[] = []
  let terminalId: string | undefined
  for (const item of rawContent) {
    if (!isRecord(item)) continue
    if (item.type === 'terminal') {
      terminalId ??= readString(item, 'terminalId', 'terminal_id') ?? undefined
      continue
    }
    if (item.type === 'diff' && typeof item.path === 'string' && typeof item.newText === 'string') {
      if (diffs.length < MAX_TOOL_DIFFS) {
        const fullOldText = typeof item.oldText === 'string' ? item.oldText : null
        const built = buildUnifiedDiff({ oldText: fullOldText, newText: item.newText })
        const fallbackLimit =
          built.patch.length > 0 ? MAX_COMPACT_DIFF_FALLBACK_CHARS : MAX_DIFF_CHARS
        diffs.push({
          path: normalizeDisplayPath(item.path),
          oldText: fullOldText !== null ? truncatePreview(fullOldText, fallbackLimit) : null,
          newText: truncatePreview(item.newText, fallbackLimit),
          patch: built.patch,
          additions: built.additions,
          deletions: built.deletions,
          truncated: built.truncated,
        })
      }
      continue
    }
    const text = extractTextFromAcpContent(item)
    if (text) textParts.push(text)
  }
  const joined = textParts.join('\n').trim()
  return {
    outputText: joined ? truncateTailText(joined) : null,
    ...(terminalId ? { terminalId } : {}),
    diffs,
  }
}
