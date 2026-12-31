/**
 * 只读运行配置面板：运行在 renderer。
 * 展示从项目 `package.json` 投影出的 npm scripts 列表，并提供手动刷新入口；不持有子进程或订阅资源。
 */
import { CirclePlay, FileJson, Package, RefreshCw } from 'lucide-react'
import type {
  RunConfiguration,
  RunConfigurationProjection,
} from '../project-workspace/project-types.ts'
import { IconButton } from '../../shared/ui/IconButton.tsx'
import './files.css'

interface RunConfigurationsPanelProps {
  readonly projection: RunConfigurationProjection | null
  readonly loading: boolean
  readonly error: string | null
  readonly onRefresh: () => void
}

function resolveEmptyConfigurationMessage(
  projection: RunConfigurationProjection | null,
  loading: boolean,
): string {
  if (projection?.message !== undefined) return projection.message
  return loading ? '正在读取运行配置…' : '没有可显示的运行配置。'
}

function RunConfigurationList({
  configurations,
}: {
  readonly configurations: readonly RunConfiguration[]
}) {
  return (
    <section className="run-config-group">
      <div className="section-heading">
        <Package size={14} />
        <strong>npm</strong>
        <span>{configurations.length}</span>
      </div>
      <ul>
        {configurations.map(configuration => (
          <li key={configuration.id}>
            <button type="button" disabled title="执行能力尚未接入">
              <CirclePlay size={14} aria-hidden="true" />
              <span>
                <strong>{configuration.name}</strong>
                <small>{configuration.command}</small>
              </span>
            </button>
            <code>{configuration.script}</code>
          </li>
        ))}
      </ul>
    </section>
  )
}

/** 渲染基于 `package.json` scripts 投影的只读运行配置检查面板。 */
export function RunConfigurationsPanel({
  projection,
  loading,
  error,
  onRefresh,
}: RunConfigurationsPanelProps) {
  const packageLabel = projection?.packageName ?? '当前项目'
  const emptyMessage = resolveEmptyConfigurationMessage(projection, loading)

  return (
    <div className="contextual-inspector run-config-panel">
      <header>
        <div>
          <h2>运行配置</h2>
        </div>
        <IconButton label="刷新运行配置" disabled={loading} onClick={onRefresh}>
          <RefreshCw className={loading ? 'spin' : ''} size={15} />
        </IconButton>
      </header>
      <section className="run-config-source">
        <div className="section-heading">
          <FileJson size={14} />
          <strong>package.json</strong>
          <span>只读</span>
        </div>
        <p>{packageLabel}的 scripts 投影。桌面端尚未接入进程执行协议。</p>
      </section>
      {error !== null && (
        <p className="contextual-panel-error" role="alert">
          {error}
        </p>
      )}
      {projection?.available ? (
        <RunConfigurationList configurations={projection.configurations} />
      ) : (
        <p className="contextual-panel-empty">{emptyMessage}</p>
      )}
      <footer className="run-config-readonly">
        当前仅展示真实配置；运行、停止与调试尚未接入。
      </footer>
    </div>
  )
}
