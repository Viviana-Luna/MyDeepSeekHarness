/**
 * 工具补丁请求预览组件：仅从会话记录中完整的 `apply_patch` 参数提取文件摘要与有界预览，
 * 不对截断输入或实际落盘结果做推断。
 * 运行在 renderer；纯展示与纯解析模块，不持有持久资源。
 */
import { isRecord } from '../../../../shared/validation.ts'
import styles from './ToolPatchPreview.module.css'

const MAX_PREVIEW_LINES = 16
const PATCH_BEGIN_MARKER = '*** Begin Patch'
const PATCH_END_MARKER = '*** End Patch'
const PATCH_FILE_HEADER_PATTERN = /^\*\*\* (?:Add|Update) File: (.+)$/u

type PatchLineKind = 'addition' | 'deletion' | 'context'

function parseCompletePatchBody(
  toolName: string | null,
  argumentsText: string | null,
): readonly string[] | null {
  if (toolName !== 'apply_patch' || argumentsText === null) return null
  try {
    const parsed: unknown = JSON.parse(argumentsText)
    if (!isRecord(parsed) || typeof parsed.patch !== 'string') return null
    const allLines = parsed.patch.replaceAll('\r\n', '\n').trim().split('\n')
    if (allLines[0] !== PATCH_BEGIN_MARKER || allLines.at(-1) !== PATCH_END_MARKER) return null
    return allLines.slice(1, -1)
  } catch {
    // 工具参数可能因历史截断而不完整，保留外层原始文本视图，不误判为有效补丁。
    return null
  }
}

function classifyPatchLine(line: string): PatchLineKind {
  if (line.startsWith('+')) return 'addition'
  if (line.startsWith('-')) return 'deletion'
  return 'context'
}

/** 从完整的 `apply_patch` 参数提取目标文件摘要；参数不完整或其他工具返回 `null`。 */
export function describeToolPatch(
  toolName: string | null,
  argumentsText: string | null,
): string | null {
  const bodyLines = parseCompletePatchBody(toolName, argumentsText)
  if (bodyLines === null) return null

  const filePaths: string[] = []
  for (const line of bodyLines) {
    const match = PATCH_FILE_HEADER_PATTERN.exec(line)
    if (match !== null) filePaths.push(match[1]!)
  }
  if (filePaths.length === 0) return null
  if (filePaths.length === 1) return filePaths[0]!
  return `${filePaths[0]!} 等 ${String(filePaths.length)} 个文件`
}

/** 渲染有界的 `apply_patch` 补丁预览（最多前 16 行）；未识别或不完整时返回 `null`。 */
export function ToolPatchPreview({
  toolName,
  argumentsText,
}: {
  toolName: string | null
  argumentsText: string | null
}) {
  const bodyLines = parseCompletePatchBody(toolName, argumentsText)
  if (bodyLines === null || bodyLines.length === 0) return null

  const visibleLines = bodyLines.slice(0, MAX_PREVIEW_LINES)
  const isTruncated = visibleLines.length < bodyLines.length

  return (
    <section className={styles.preview} aria-label="请求的文件补丁预览">
      <div className={styles.header}>请求的文件补丁</div>
      <pre data-tool-scroll-viewport="true">
        {visibleLines.map((line, index) => (
          <span key={index} data-kind={classifyPatchLine(line)}>
            {line || ' '}
          </span>
        ))}
      </pre>
      {isTruncated && <p>仅预览前 {MAX_PREVIEW_LINES} 行，完整记录见下方输入。</p>}
    </section>
  )
}
