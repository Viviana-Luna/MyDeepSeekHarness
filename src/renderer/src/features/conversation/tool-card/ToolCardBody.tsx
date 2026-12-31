/**
 * 统一语义工具卡片展开主体：按工具大类（编辑/终端/读取/搜索/通用）呈现高可读结构化视图，
 * 隐藏冗余的转义 JSON 与空 `{}` 输出，同时在角落保留「原始数据」切换以供完整排错。
 * 运行在 renderer；仅维护复制反馈与原始视图切换状态，卸载时自动清理定时器。
 */
import {
  Check,
  Code2,
  Copy,
  ExternalLink,
  FileText,
  FolderOpen,
  Search,
  TerminalSquare,
} from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import { writeClipboard } from '../clipboard.ts'
import convStyles from '../ConversationView.module.css'
import type { ToolCardField, ToolCardViewModel } from './tool-view-model.ts'
import { ToolDiffView } from './ToolDiffView.tsx'
import { useToolScrollLock } from './useToolScrollLock.ts'
import styles from './ToolCard.module.css'

function useCopyAction() {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1_400)
    return () => window.clearTimeout(timer)
  }, [copied])
  const copyText = async (text: string): Promise<void> => {
    const ok = await writeClipboard(text)
    if (ok) setCopied(true)
  }
  return { copied, copyText }
}

function OutputBlock({
  text,
  isError,
  pluginResult,
  label,
}: {
  readonly text: string | null
  readonly isError: boolean
  readonly pluginResult?: ReactNode
  readonly label?: string | undefined
}) {
  if (pluginResult !== undefined) {
    return (
      <div className={styles.section}>
        {label && <div className={styles.sectionLabel}>{label}</div>}
        <div
          className={`${styles.outputPre} ${convStyles.toolResult}`}
          data-tool-result="true"
          data-tool-scroll-viewport="true"
          data-error={isError || undefined}
        >
          {pluginResult}
        </div>
      </div>
    )
  }
  if (text === null) return null
  return (
    <div className={styles.section}>
      {label && <div className={styles.sectionLabel}>{label}</div>}
      <pre
        className={`${styles.outputPre} ${convStyles.toolResult}`}
        data-tool-result="true"
        data-tool-scroll-viewport="true"
        data-error={isError || undefined}
      >
        {text}
      </pre>
    </div>
  )
}

function FieldsView({ fields }: { readonly fields: readonly ToolCardField[] }) {
  if (fields.length === 0) return null
  const compact = fields.filter(field => !field.multiline)
  const multiline = fields.filter(field => field.multiline)
  return (
    <div className={styles.fieldsWrap}>
      {compact.length > 0 && (
        <dl className={styles.fieldGrid}>
          {compact.map(field => (
            <div key={field.key} className={styles.fieldRow}>
              <dt>{field.key}</dt>
              <dd>{field.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {multiline.map(field => (
        <div key={field.key} className={styles.multilineField}>
          <div className={styles.sectionLabel}>{field.key}</div>
          <pre className={styles.multilinePre} data-tool-scroll-viewport="true">
            {field.value}
          </pre>
        </div>
      ))}
    </div>
  )
}

function RawPayloadView({
  rawInput,
  rawOutput,
  isError,
  pluginResult,
}: {
  readonly rawInput: string | null
  readonly rawOutput: string | null
  readonly isError: boolean
  readonly pluginResult?: ReactNode
}) {
  return (
    <dl className={convStyles.toolBody} data-tool-scroll-viewport="true">
      {rawInput !== null && (
        <div>
          <dt>输入</dt>
          <dd>{rawInput}</dd>
        </div>
      )}
      {(rawOutput !== null || pluginResult !== undefined) && (
        <div>
          <dt>输出</dt>
          <dd
            className={convStyles.toolResult}
            data-tool-result="true"
            data-error={isError || undefined}
          >
            {pluginResult ?? rawOutput}
          </dd>
        </div>
      )}
    </dl>
  )
}

/** 判断展开态主体是否已直接展示命令、搜索词或文件路径，避免与标题行摘要重复。 */
export function shouldHideExpandedToolSummary(model: ToolCardViewModel): boolean {
  return (
    model.command !== undefined ||
    model.searchQuery !== undefined ||
    model.targetDisplayPath !== undefined ||
    model.diffs.length > 0
  )
}

/** 判断工具卡片是否同时拥有结构化视图与原始载荷，用于决定是否展示「原始 JSON」切换。 */
export function hasToolCardRawToggle(model: ToolCardViewModel, hasPluginResult = false): boolean {
  const hasRaw = model.rawInput !== null || model.rawOutput !== null
  const hasStructuredContent =
    model.diffs.length > 0 ||
    model.command !== undefined ||
    model.targetDisplayPath !== undefined ||
    model.searchQuery !== undefined ||
    model.fields.length > 0 ||
    model.outputText !== null ||
    hasPluginResult
  return hasRaw && hasStructuredContent
}

/** 展开态收进 `<summary>` 右侧的水平操作组：将终端/子代理标签页查看、复制命令与原始 JSON 切换并排对齐。 */
export function ToolCardHeaderActions({
  model,
  showRaw,
  onToggleRaw,
  hasPluginResult = false,
  onOpenInTerminal,
  onOpenSubagent,
}: {
  readonly model: ToolCardViewModel
  readonly showRaw: boolean
  readonly onToggleRaw: () => void
  readonly hasPluginResult?: boolean | undefined
  readonly onOpenInTerminal?: (() => void) | undefined
  readonly onOpenSubagent?: (() => void) | undefined
}) {
  const { copied, copyText } = useCopyAction()
  const showTerminalWatch = model.category === 'terminal' && onOpenInTerminal !== undefined
  const showSubagentWatch = model.category === 'subagent' && onOpenSubagent !== undefined
  const showCopy = !showRaw && model.command !== undefined
  const showRawToggle = hasToolCardRawToggle(model, hasPluginResult)
  if (!showTerminalWatch && !showSubagentWatch && !showCopy && !showRawToggle) return null

  return (
    <span
      className={styles.headerActions}
      onClick={event => {
        event.preventDefault()
        event.stopPropagation()
      }}
      onMouseDown={event => {
        event.stopPropagation()
      }}
    >
      {showTerminalWatch && (
        <button
          type="button"
          className={styles.miniButton}
          aria-label="在终端标签页查看"
          title="在终端标签页查看实时输出与状态"
          onClick={onOpenInTerminal}
        >
          <ExternalLink size={12} aria-hidden="true" />
          <span>在终端标签页查看</span>
        </button>
      )}
      {showSubagentWatch && (
        <button
          type="button"
          className={styles.miniButton}
          aria-label="在子代理观察标签页查看"
          title="在顶栏子代理观察标签页查看运行详情与模型"
          onClick={onOpenSubagent}
        >
          <ExternalLink size={12} aria-hidden="true" />
          <span>查看子代理详情</span>
        </button>
      )}
      {showCopy && (
        <button
          type="button"
          className={styles.miniButton}
          aria-label={copied ? '已复制命令' : '复制命令'}
          onClick={() => {
            void copyText(model.command!)
          }}
        >
          {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      )}
      {showRawToggle && (
        <button
          type="button"
          className={styles.miniButton}
          aria-pressed={showRaw}
          onClick={onToggleRaw}
        >
          <Code2 size={12} aria-hidden="true" />
          <span>{showRaw ? '返回可读视图' : '原始 JSON'}</span>
        </button>
      )}
    </span>
  )
}

function TerminalBody({
  model,
  pluginResult,
  headerActionsInSummary = false,
}: {
  readonly model: ToolCardViewModel
  readonly pluginResult?: ReactNode
  readonly headerActionsInSummary?: boolean | undefined
}) {
  const { copied, copyText } = useCopyAction()
  return (
    <>
      {model.command !== undefined && (
        <div className={styles.terminalCmdCard}>
          {!headerActionsInSummary ? (
            <div className={styles.terminalCmdBar}>
              <span className={styles.terminalCmdTitle}>
                <TerminalSquare size={12} aria-hidden="true" />
                <span>命令</span>
                {model.commandCwd && <code className={styles.inlineMeta}>{model.commandCwd}</code>}
              </span>
              <button
                type="button"
                className={styles.miniButton}
                aria-label={copied ? '已复制命令' : '复制命令'}
                onClick={() => {
                  void copyText(model.command!)
                }}
              >
                {copied ? (
                  <Check size={12} aria-hidden="true" />
                ) : (
                  <Copy size={12} aria-hidden="true" />
                )}
                <span>{copied ? '已复制' : '复制'}</span>
              </button>
            </div>
          ) : (
            model.commandCwd && (
              <div className={styles.terminalCwdLine}>
                <code className={styles.inlineMeta}>{model.commandCwd}</code>
              </div>
            )
          )}
          <pre
            className={
              headerActionsInSummary
                ? `${styles.terminalCmdPre} ${styles.terminalCmdPreCompact}`
                : styles.terminalCmdPre
            }
            data-tool-scroll-viewport="true"
          >
            <span className={styles.terminalPrompt} aria-hidden="true">
              ${' '}
            </span>
            {model.command}
          </pre>
        </div>
      )}
      <OutputBlock
        text={model.outputText}
        isError={model.isError}
        pluginResult={pluginResult}
        label={model.command !== undefined ? '输出' : undefined}
      />
      {model.outputText === null && pluginResult === undefined && !model.isRunning && (
        <p className={styles.mutedHint}>命令执行完成，无标准输出。</p>
      )}
    </>
  )
}

function ReadBody({
  model,
  onOpenFile,
  pluginResult,
}: {
  readonly model: ToolCardViewModel
  readonly onOpenFile?: ((relativePath: string, line?: number) => void | Promise<void>) | undefined
  readonly pluginResult?: ReactNode
}) {
  return (
    <>
      {model.targetDisplayPath && (
        <div className={styles.metaBar}>
          <FileText size={13} aria-hidden="true" />
          {model.targetRelativePath !== undefined && onOpenFile !== undefined ? (
            <button
              type="button"
              className={styles.diffPathButton}
              onClick={() => {
                void onOpenFile(model.targetRelativePath!)
              }}
            >
              {model.targetDisplayPath}
            </button>
          ) : (
            <span className={styles.diffPathText}>{model.targetDisplayPath}</span>
          )}
          {model.lineRange && <span className={styles.diffTagMuted}>{model.lineRange}</span>}
        </div>
      )}
      <OutputBlock text={model.outputText} isError={model.isError} pluginResult={pluginResult} />
    </>
  )
}

function SearchBody({
  model,
  pluginResult,
}: {
  readonly model: ToolCardViewModel
  readonly pluginResult?: ReactNode
}) {
  return (
    <>
      {(model.searchQuery || model.searchScope) && (
        <div className={styles.metaBar}>
          <Search size={13} aria-hidden="true" />
          {model.searchQuery && <code className={styles.queryChip}>{model.searchQuery}</code>}
          {model.searchScope && (
            <span className={styles.scopeChip}>
              <FolderOpen size={12} aria-hidden="true" />
              {model.searchScope}
            </span>
          )}
        </div>
      )}
      <OutputBlock text={model.outputText} isError={model.isError} pluginResult={pluginResult} />
    </>
  )
}

function renderStructuredBody(input: {
  readonly model: ToolCardViewModel
  readonly onOpenFile?: ((relativePath: string, line?: number) => void | Promise<void>) | undefined
  readonly pluginResult?: ReactNode
  readonly headerActionsInSummary?: boolean | undefined
}): ReactNode {
  const { model, onOpenFile, pluginResult, headerActionsInSummary } = input
  if (model.diffs.length > 0) {
    return (
      <>
        <ToolDiffView diffs={model.diffs} onOpenFile={onOpenFile} />
        <OutputBlock
          text={model.outputText}
          isError={model.isError}
          pluginResult={pluginResult}
          label={model.isError ? '错误输出' : '输出'}
        />
      </>
    )
  }
  if (model.category === 'terminal') {
    return (
      <TerminalBody
        model={model}
        pluginResult={pluginResult}
        headerActionsInSummary={headerActionsInSummary}
      />
    )
  }
  if (model.category === 'read') {
    return <ReadBody model={model} onOpenFile={onOpenFile} pluginResult={pluginResult} />
  }
  if (model.category === 'search') {
    return <SearchBody model={model} pluginResult={pluginResult} />
  }
  return (
    <>
      {model.fields.length > 0 ? (
        <FieldsView fields={model.fields} />
      ) : (
        model.rawInput !== null && (
          <div className={styles.section}>
            <div className={styles.sectionLabel}>输入</div>
            <pre className={styles.multilinePre} data-tool-scroll-viewport="true">
              {model.rawInput}
            </pre>
          </div>
        )
      )}
      <OutputBlock
        text={model.outputText}
        isError={model.isError}
        pluginResult={pluginResult}
        label={model.fields.length > 0 || model.rawInput !== null ? '输出' : undefined}
      />
    </>
  )
}

/** 根据语义工具模型渲染展开后的结构化详情与可选的原始 JSON 切换视图。 */
export function ToolCardBody({
  model,
  onOpenFile,
  pluginResult,
  showRaw: controlledShowRaw,
  onToggleRaw,
  headerActionsInSummary = false,
}: {
  readonly model: ToolCardViewModel
  readonly onOpenFile?: ((relativePath: string, line?: number) => void | Promise<void>) | undefined
  readonly pluginResult?: ReactNode
  readonly showRaw?: boolean | undefined
  readonly onToggleRaw?: (() => void) | undefined
  readonly headerActionsInSummary?: boolean | undefined
}) {
  const [internalShowRaw, setInternalShowRaw] = useState(false)
  const { ref, active, hasOverflow, scopeProps } = useToolScrollLock<HTMLDivElement>()
  const showRaw = controlledShowRaw ?? internalShowRaw
  const toggleRaw = onToggleRaw ?? (() => setInternalShowRaw(value => !value))
  const hasRaw = model.rawInput !== null || model.rawOutput !== null
  const hasStructuredContent =
    model.diffs.length > 0 ||
    model.command !== undefined ||
    model.targetDisplayPath !== undefined ||
    model.searchQuery !== undefined ||
    model.fields.length > 0 ||
    model.outputText !== null ||
    pluginResult !== undefined

  if (!hasStructuredContent && !hasRaw) {
    return <p className={convStyles.toolEmpty}>这个调用没有可展开的输入或输出。</p>
  }

  return (
    <div ref={ref} className={styles.cardBody} data-tool-category={model.category} {...scopeProps}>
      {!headerActionsInSummary && hasRaw && hasStructuredContent && (
        <div className={styles.toolbar}>
          <button
            type="button"
            className={styles.miniButton}
            aria-pressed={showRaw}
            onClick={toggleRaw}
          >
            <Code2 size={12} aria-hidden="true" />
            <span>{showRaw ? '返回可读视图' : '原始 JSON'}</span>
          </button>
        </div>
      )}
      {showRaw || !hasStructuredContent ? (
        <RawPayloadView
          rawInput={model.rawInput}
          rawOutput={model.rawOutput}
          isError={model.isError}
          pluginResult={pluginResult}
        />
      ) : (
        renderStructuredBody({ model, onOpenFile, pluginResult, headerActionsInSummary })
      )}
      {!active && hasOverflow && (
        <span className={styles.scrollHint} aria-hidden="true">
          点击后可滚动
        </span>
      )}
    </div>
  )
}
