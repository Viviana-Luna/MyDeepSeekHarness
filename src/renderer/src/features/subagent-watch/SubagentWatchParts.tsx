/**
 * 子代理观察标签页的头栏、确认条与多来源正文展示组件：运行在 renderer。
 * 从 `SubagentWatchView.tsx` 拆出以控制单文件与单函数规模，保持跨引擎与 ACP 内部子代理视图清晰可读。
 */
import {
  AlertCircle,
  Bot,
  Clock,
  Cpu,
  Layers,
  LoaderCircle,
  MessageSquare,
  RefreshCw,
  Sparkles,
  Square,
  Wrench,
} from 'lucide-react'
import type { OrchestratedSubagentStep } from '../../../../shared/multi-agent.ts'
import { MessageMarkdown } from '../conversation/MessageMarkdown.tsx'
import type {
  AcpSubagentInteractionEntry,
  SubagentDisplayStatus,
  SubagentSourceKind,
} from './subagent-extractor.ts'
import styles from './SubagentWatchView.module.css'

function statusText(status: SubagentDisplayStatus): string {
  if (status === 'running') return '运行中'
  if (status === 'completed') return '已完成'
  if (status === 'aborted') return '已中止'
  if (status === 'timeout') return '已超时'
  return '执行失败'
}

function formatClockTime(timestamp: number): string {
  try {
    return new Date(timestamp).toLocaleTimeString('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
  } catch {
    return ''
  }
}

function StepIcon({ kind }: { readonly kind: OrchestratedSubagentStep['kind'] }) {
  if (kind === 'thought') return <Sparkles size={13} aria-hidden="true" />
  if (kind === 'tool') return <Wrench size={13} aria-hidden="true" />
  if (kind === 'assistant') return <MessageSquare size={13} aria-hidden="true" />
  if (kind === 'error') return <AlertCircle size={13} aria-hidden="true" />
  return <Bot size={13} aria-hidden="true" />
}

/** 渲染子代理观察标签页顶部的紧凑单行状态、标题、模型、耗时与操作栏。 */
export function SubagentWatchHeader(props: {
  readonly title: string
  readonly identityId: string | undefined
  readonly status: SubagentDisplayStatus
  readonly isRunning: boolean
  readonly modelLabel: string
  readonly engineLabel: string
  readonly agentType: string | undefined
  readonly workspaceMode: string | undefined
  readonly elapsedText: string
  readonly toolCount: number | undefined
  readonly showRefresh: boolean
  readonly refreshing: boolean
  readonly canStop: boolean
  readonly onRefresh: () => void
  readonly onRequestStop: () => void
}) {
  const {
    title,
    identityId,
    status,
    isRunning,
    modelLabel,
    engineLabel,
    agentType,
    workspaceMode,
    elapsedText,
    toolCount,
    showRefresh,
    refreshing,
    canStop,
    onRefresh,
    onRequestStop,
  } = props
  return (
    <header className={styles.header}>
      <div className={styles.metaGroup}>
        <strong
          className={styles.headerTitle}
          title={identityId ? `${title} · ${identityId}` : title}
        >
          {title}
        </strong>
        <span className={styles.statusBadge} data-status={status}>
          {isRunning ? (
            <LoaderCircle className="spin" size={12} aria-hidden="true" />
          ) : (
            <Bot size={12} aria-hidden="true" />
          )}
          <span>{statusText(status)}</span>
        </span>
        <span className={styles.modelPill} title={`运行模型：${modelLabel}`}>
          <Cpu size={12} aria-hidden="true" />
          <span>{modelLabel}</span>
        </span>
        <span className={styles.metaPill}>
          <span>{engineLabel}</span>
        </span>
        {agentType && (
          <span className={styles.metaPill} title={`类型 / Preset：${agentType}`}>
            <Layers size={11} aria-hidden="true" />
            <span>{agentType}</span>
          </span>
        )}
        {workspaceMode && (
          <span className={styles.metaPill} title={`工作区模式：${workspaceMode}`}>
            <span>工作区 {workspaceMode}</span>
          </span>
        )}
        <span className={styles.metaPill} title="累计耗时">
          <Clock size={12} aria-hidden="true" />
          <span>{elapsedText}</span>
        </span>
        {toolCount !== undefined && toolCount > 0 && (
          <span className={styles.metaPill}>
            <Wrench size={11} aria-hidden="true" />
            <span>{String(toolCount)} 次工具调用</span>
          </span>
        )}
      </div>
      <div className={styles.actions}>
        {showRefresh && (
          <button
            type="button"
            className={styles.actionButton}
            disabled={refreshing}
            onClick={onRefresh}
          >
            <RefreshCw size={12} className={refreshing ? 'spin' : undefined} aria-hidden="true" />
            <span>刷新</span>
          </button>
        )}
        {canStop && (
          <button
            type="button"
            className={`${styles.actionButton} ${styles.dangerButton}`}
            onClick={onRequestStop}
          >
            <Square size={12} aria-hidden="true" />
            <span>停止子代理</span>
          </button>
        )}
      </div>
    </header>
  )
}

/** 渲染子代理中止前的二次确认警示条。 */
export function SubagentStopConfirmBar(props: {
  readonly source: SubagentSourceKind
  readonly stopping: boolean
  readonly onCancel: () => void
  readonly onConfirm: () => void
}) {
  const { source, stopping, onCancel, onConfirm } = props
  return (
    <div className={styles.confirmBar} role="alertdialog" aria-label="确认停止子代理">
      <span>
        {source === 'acp-tool'
          ? '确认中断当前 ACP 执行轮次以停止该子代理？'
          : '确认立即中止该运行中的子代理？'}
      </span>
      <div className={styles.confirmActions}>
        <button
          type="button"
          className={styles.actionButton}
          disabled={stopping}
          onClick={onCancel}
        >
          取消
        </button>
        <button
          type="button"
          className={`${styles.actionButton} ${styles.dangerButton}`}
          disabled={stopping}
          onClick={onConfirm}
        >
          {stopping ? '正在停止…' : '确认停止'}
        </button>
      </div>
    </div>
  )
}

/** 渲染跨引擎编排子代理的委派指令、实时步骤时间线与最终 Markdown 汇报。 */
export function OrchestratedSubagentBody({
  prompt,
  steps,
  outputText,
  diagnostic,
  projectCwd,
  onOpenFile,
}: {
  readonly prompt: string | undefined
  readonly steps: readonly OrchestratedSubagentStep[]
  readonly outputText: string | null | undefined
  readonly diagnostic: string | undefined
  readonly projectCwd: string | undefined
  readonly onOpenFile?: ((relativePath: string, line?: number) => void | Promise<void>) | undefined
}) {
  return (
    <div className={styles.bodyScroll}>
      {prompt && (
        <section className={styles.sectionCard} aria-label="委派任务指令">
          <header className={styles.sectionHead}>
            <span>委派任务指令</span>
          </header>
          <pre className={styles.codeBlock}>{prompt}</pre>
        </section>
      )}
      <section className={styles.sectionCard} aria-label="实时执行过程">
        <header className={styles.sectionHead}>
          <span>执行过程与轨迹</span>
          <span>共 {String(steps.length)} 步</span>
        </header>
        {steps.length === 0 ? (
          <div className={styles.emptyState}>正在等待子代理上报过程步骤…</div>
        ) : (
          <ol className={styles.stepList}>
            {steps.map(step => (
              <li key={step.id} className={styles.stepItem} data-kind={step.kind}>
                <div className={styles.stepHeader}>
                  <span className={styles.stepTitle}>
                    <StepIcon kind={step.kind} />
                    <span>{step.title}</span>
                  </span>
                  <span className={styles.stepTime}>{formatClockTime(step.timestamp)}</span>
                </div>
                {step.detail && <pre className={styles.stepDetail}>{step.detail}</pre>}
              </li>
            ))}
          </ol>
        )}
      </section>
      {outputText && outputText.trim() !== '' && (
        <section className={styles.sectionCard} aria-label="最终汇报结果">
          <header className={styles.sectionHead}>
            <span>最终汇报结果</span>
          </header>
          <MessageMarkdown
            text={outputText}
            projectCwd={projectCwd}
            streaming={false}
            showCursor={false}
            onOpenFile={onOpenFile}
          />
        </section>
      )}
      {diagnostic && (
        <section className={styles.sectionCard} aria-label="诊断信息">
          <header className={styles.sectionHead}>
            <span>诊断信息</span>
          </header>
          <pre className={styles.codeBlock}>{diagnostic}</pre>
        </section>
      )}
    </div>
  )
}

/** 渲染外部 ACP 内部子代理的委派指令、关联 `send_message` 交互记录与最终汇报正文。 */
export function AcpInternalSubagentBody({
  prompt,
  outputText,
  interactions,
  projectCwd,
  onOpenFile,
}: {
  readonly prompt: string | undefined
  readonly outputText: string | null | undefined
  readonly interactions: readonly AcpSubagentInteractionEntry[]
  readonly projectCwd: string | undefined
  readonly onOpenFile?: ((relativePath: string, line?: number) => void | Promise<void>) | undefined
}) {
  const followups = interactions.filter(entry => entry.kind !== 'spawn')
  return (
    <div className={styles.bodyScroll}>
      {prompt && (
        <section className={styles.sectionCard} aria-label="委派任务指令">
          <header className={styles.sectionHead}>
            <span>委派任务指令</span>
          </header>
          <pre className={styles.codeBlock}>{prompt}</pre>
        </section>
      )}
      {followups.length > 0 && (
        <section className={styles.sectionCard} aria-label="子代理往来交互">
          <header className={styles.sectionHead}>
            <span>协同消息与管理记录</span>
            <span>共 {String(followups.length)} 条</span>
          </header>
          <ol className={styles.stepList}>
            {followups.map(entry => (
              <li key={entry.id} className={styles.stepItem} data-kind="assistant">
                <div className={styles.stepHeader}>
                  <span className={styles.stepTitle}>
                    <MessageSquare size={13} aria-hidden="true" />
                    <span>{entry.title}</span>
                  </span>
                  <span className={styles.stepTime}>{formatClockTime(entry.timestamp)}</span>
                </div>
                {entry.text && <pre className={styles.stepDetail}>{entry.text}</pre>}
                {entry.outputText && <pre className={styles.stepDetail}>{entry.outputText}</pre>}
              </li>
            ))}
          </ol>
        </section>
      )}
      <section className={styles.sectionCard} aria-label="子代理运行结果">
        <header className={styles.sectionHead}>
          <span>当前返回与汇报</span>
        </header>
        {outputText && outputText.trim() !== '' ? (
          <MessageMarkdown
            text={outputText}
            projectCwd={projectCwd}
            streaming={false}
            showCursor={false}
            onOpenFile={onOpenFile}
          />
        ) : (
          <div className={styles.emptyState}>子代理正在执行或尚未通过 ACP 协议回传正文输出。</div>
        )}
      </section>
    </div>
  )
}
