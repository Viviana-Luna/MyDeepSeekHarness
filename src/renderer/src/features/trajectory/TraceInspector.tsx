/**
 * 轨迹单条记录检查器侧面板：运行在 renderer。
 * 分标签展示记录概述、输入/参数、输出结果、思考正文、工具 Schema、计时明细与原始 JSON，
 * 使用只读 CodeMirror 渲染长文本与 JSON 高亮；组件卸载时销毁编辑器实例。
 */
import { EditorState, type Extension } from '@codemirror/state'
import { EditorView, lineNumbers } from '@codemirror/view'
import { Copy, WrapText, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { MessageMarkdown } from '../conversation/MessageMarkdown.tsx'
import { loadCodeLanguage } from '../files/code-editor-language.ts'
import { codeEditorTheme } from '../files/code-editor-theme.ts'
import {
  formatTraceDuration,
  recordLabels,
  traceDuration,
  type TraceRecord,
} from './trajectory-model.ts'
import styles from './TrajectoryView.module.css'

const PREVIEW_CHAR_LIMIT = 600
const PREVIEW_LINE_LIMIT = 16
const FULL_CHAR_LIMIT = 200_000

const STATUS_LABELS: Record<TraceRecord['status'], string> = {
  running: '进行中',
  complete: '已完成',
  error: '失败',
  interrupted: '已中断',
}

type CopyState = 'idle' | 'copied' | 'failed'

function formatTimestamp(value: number | null): string {
  if (value === null) return '未记录'
  return new Date(value).toLocaleString('zh-CN', { hour12: false, fractionalSecondDigits: 3 })
}

function formatCodePreview(
  text: string | null,
  preview: boolean,
): {
  readonly formatted: string
  readonly visible: string
  readonly isJson: boolean
} {
  let formatted = text ?? ''
  let isJson = false
  try {
    formatted = JSON.stringify(JSON.parse(formatted), null, 2)
    isJson = true
  } catch {
    // 非 JSON 普通文本保持原始内容展示。
  }
  const visible = preview
    ? formatted.slice(0, PREVIEW_CHAR_LIMIT).split('\n').slice(0, PREVIEW_LINE_LIMIT).join('\n')
    : formatted.slice(0, FULL_CHAR_LIMIT)
  return { formatted, visible, isJson }
}

function buildReadOnlyExtensions(wrap: boolean, language?: Extension): Extension[] {
  const extensions: Extension[] = [
    codeEditorTheme,
    lineNumbers(),
    EditorState.readOnly.of(true),
    EditorView.editable.of(false),
  ]
  if (language !== undefined) extensions.push(language)
  if (wrap) extensions.push(EditorView.lineWrapping)
  return extensions
}

function copyButtonLabel(state: CopyState): string {
  if (state === 'copied') return '已复制'
  if (state === 'failed') return '复制失败，重试'
  return '复制'
}

function TraceCodeViewer({
  text,
  preview = false,
}: {
  readonly text: string | null
  readonly preview?: boolean
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  const [wrap, setWrap] = useState(true)
  const [copyState, setCopyState] = useState<CopyState>('idle')
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    setCopyState('idle')
  }, [text])

  const { formatted, visible, isJson } = formatCodePreview(text, preview)

  useEffect(() => {
    if (hostRef.current === null || text === null) return
    let disposed = false
    const view = new EditorView({
      parent: hostRef.current,
      state: EditorState.create({
        doc: visible,
        extensions: buildReadOnlyExtensions(wrap),
      }),
    })
    if (isJson) {
      void loadCodeLanguage('json')
        .then(language => {
          if (disposed) return
          view.setState(
            EditorState.create({
              doc: visible,
              extensions: buildReadOnlyExtensions(wrap, language),
            }),
          )
        })
        .catch(() => {
          // 语法高亮加载失败时保留可阅读、可复制的只读原文。
        })
    }
    return () => {
      disposed = true
      view.destroy()
    }
  }, [isJson, text, visible, wrap])

  if (text === null || text === '') {
    return <p className={styles.unavailable}>此记录没有提供这项内容。</p>
  }

  const handleCopy = () => {
    if (!navigator.clipboard) {
      setCopyState('failed')
      return
    }
    void navigator.clipboard
      .writeText(text)
      .then(() => {
        if (mountedRef.current) setCopyState('copied')
      })
      .catch(() => {
        if (mountedRef.current) setCopyState('failed')
      })
  }

  return (
    <div className={styles.codeBlock}>
      <div className={styles.codeActions}>
        <button
          type="button"
          aria-label="自动换行"
          aria-pressed={wrap}
          onClick={() => setWrap(current => !current)}
        >
          <WrapText size={14} />
        </button>
        <button
          type="button"
          aria-label={copyState === 'copied' ? '已复制' : '复制内容'}
          onClick={handleCopy}
        >
          <Copy size={13} />
          {copyButtonLabel(copyState)}
        </button>
      </div>
      <div className={styles.inspectorCode} ref={hostRef} />
      {formatted.length > visible.length && (
        <p className={styles.unavailable}>
          {preview
            ? '概述仅显示片段；在对应标签查看全文，复制保留完整内容。'
            : '内容较长，预览前 200,000 字符；复制可获取完整内容。'}
        </p>
      )}
    </div>
  )
}

function TraceTimingFacts({ record }: { readonly record: TraceRecord }) {
  const duration = traceDuration(record)
  const firstTokenLatency =
    record.firstTokenAt === null || record.startedAt === null
      ? null
      : Math.max(0, record.firstTokenAt - record.startedAt)

  return (
    <dl className={styles.inspectorFacts}>
      <dt>开始时间</dt>
      <dd>{formatTimestamp(record.startedAt)}</dd>
      <dt>结束时间</dt>
      <dd>{formatTimestamp(record.endedAt)}</dd>
      <dt>时长</dt>
      <dd>{formatTraceDuration(duration)}</dd>
      {record.kind === 'model' && (
        <>
          <dt>首字时间</dt>
          <dd>{formatTraceDuration(firstTokenLatency)}</dd>
        </>
      )}
    </dl>
  )
}

function TraceOverviewPanel({
  record,
  onSelectTab,
}: {
  readonly record: TraceRecord
  readonly onSelectTab: (tabId: string) => void
}) {
  const inputLabel = record.kind === 'tool' ? '参数' : '输入'
  return (
    <>
      <dl className={styles.inspectorFacts}>
        <dt>名称</dt>
        <dd>{record.name}</dd>
        <dt>状态</dt>
        <dd data-status={record.status}>{STATUS_LABELS[record.status]}</dd>
        <dt>序号</dt>
        <dd>#{record.seq}</dd>
        {record.callId !== null && (
          <>
            <dt>调用 ID</dt>
            <dd>{record.callId}</dd>
          </>
        )}
        {record.parentCallId !== null && (
          <>
            <dt>父调用</dt>
            <dd>{record.parentCallId}</dd>
          </>
        )}
        {record.usage !== null && (
          <>
            <dt>输入 Token</dt>
            <dd>{record.usage.input?.toLocaleString() ?? '未记录'}</dd>
            <dt>输出 Token</dt>
            <dd>{record.usage.output?.toLocaleString() ?? '未记录'}</dd>
            <dt>思考 Token</dt>
            <dd>{record.usage.reasoning?.toLocaleString() ?? '未记录'}</dd>
          </>
        )}
      </dl>
      {record.input !== null && (
        <section>
          <h3>
            <button type="button" onClick={() => onSelectTab('input')}>
              {inputLabel} ›
            </button>
          </h3>
          <TraceCodeViewer text={record.input} preview />
        </section>
      )}
      {record.output !== null && (
        <section>
          <h3>
            <button type="button" onClick={() => onSelectTab('output')}>
              结果 ›
            </button>
          </h3>
          {record.kind === 'model' ? (
            <MessageMarkdown text={record.output} />
          ) : (
            <TraceCodeViewer text={record.output} preview />
          )}
        </section>
      )}
      {record.thinking !== null && (
        <details>
          <summary>思考内容</summary>
          <MessageMarkdown text={record.thinking} />
        </details>
      )}
      {record.kind === 'tool' && (
        <section>
          <h3>
            <button type="button" onClick={() => onSelectTab('schema')}>
              Schema ›
            </button>
          </h3>
          {record.schema === null ? (
            <p className={styles.unavailable}>Schema 不可用：这段历史没有记录对应的工具定义。</p>
          ) : (
            <TraceCodeViewer text={record.schema} preview />
          )}
        </section>
      )}
      <section>
        <h3>计时</h3>
        <TraceTimingFacts record={record} />
      </section>
    </>
  )
}

function resolveTabText(record: TraceRecord, tabId: string): string | null {
  if (tabId === 'raw') return record.raw
  if (tabId === 'input') return record.input
  if (tabId === 'output') return record.output
  if (tabId === 'thinking') return record.thinking
  return record.schema
}

function TraceActivePanel({
  record,
  activeTab,
  onSelectTab,
}: {
  readonly record: TraceRecord
  readonly activeTab: string
  readonly onSelectTab: (tabId: string) => void
}) {
  if (activeTab === 'overview') {
    return <TraceOverviewPanel record={record} onSelectTab={onSelectTab} />
  }
  if (activeTab === 'timing') {
    return <TraceTimingFacts record={record} />
  }
  if (activeTab === 'output' && record.kind === 'model' && record.output) {
    return <MessageMarkdown text={record.output} />
  }
  if (activeTab === 'thinking' && record.thinking) {
    return <MessageMarkdown text={record.thinking} />
  }
  return (
    <TraceCodeViewer key={`${record.id}-${activeTab}`} text={resolveTabText(record, activeTab)} />
  )
}

function resolveNextTabIndex(key: string, currentIndex: number, total: number): number | null {
  if (key === 'Home') return 0
  if (key === 'End') return total - 1
  if (key === 'ArrowRight') return (currentIndex + 1) % total
  if (key === 'ArrowLeft') return (currentIndex - 1 + total) % total
  return null
}

function buildInspectorTabs(
  record: TraceRecord,
): Array<{ readonly id: string; readonly label: string }> {
  const tabs = [
    { id: 'overview', label: '概述' },
    { id: 'input', label: record.kind === 'tool' ? '参数' : '输入' },
    { id: 'output', label: '结果' },
  ]
  if (record.kind === 'model') tabs.push({ id: 'thinking', label: '思考' })
  tabs.push(
    { id: 'schema', label: 'Schema' },
    { id: 'timing', label: '计时' },
    { id: 'raw', label: '原始记录' },
  )
  return tabs
}

/** 渲染单条轨迹记录的详细检查面板，支持多标签键盘切换与全文复制。 */
export function TraceInspector({ record, onClose }: { record: TraceRecord; onClose(): void }) {
  const [selectedTab, setSelectedTab] = useState('overview')
  const tabs = buildInspectorTabs(record)
  const activeTab = tabs.some(item => item.id === selectedTab) ? selectedTab : 'overview'
  const turnLabel = record.turn > 0 ? `第 ${String(record.turn)} 轮` : '轮次之间'
  const stepLabel = record.step === null ? '' : ` · 第 ${String(record.step)} 步`

  return (
    <aside className={styles.inspector} aria-label="轨迹记录检查器">
      <header className={styles.inspectorHeader}>
        <span className={styles.kind} data-kind={record.kind}>
          {recordLabels[record.kind]}
        </span>
        <span>
          {turnLabel}
          {stepLabel}
        </span>
        <button type="button" aria-label="关闭轨迹检查器" onClick={onClose}>
          <X size={15} />
        </button>
      </header>
      <div className={styles.inspectorTabs} role="tablist" aria-label="记录详情">
        {tabs.map((item, index) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={activeTab === item.id}
            id={`trace-tab-${item.id}`}
            aria-controls="trace-inspector-panel"
            tabIndex={activeTab === item.id ? 0 : -1}
            onClick={() => setSelectedTab(item.id)}
            onKeyDown={event => {
              const nextIndex = resolveNextTabIndex(event.key, index, tabs.length)
              if (nextIndex === null) return
              event.preventDefault()
              const nextId = tabs[nextIndex]!.id
              setSelectedTab(nextId)
              document.getElementById(`trace-tab-${nextId}`)?.focus()
            }}
          >
            {item.label}
          </button>
        ))}
      </div>
      <div
        className={styles.inspectorBody}
        id="trace-inspector-panel"
        role="tabpanel"
        aria-labelledby={`trace-tab-${activeTab}`}
        tabIndex={0}
      >
        <TraceActivePanel record={record} activeTab={activeTab} onSelectTab={setSelectedTab} />
      </div>
    </aside>
  )
}
