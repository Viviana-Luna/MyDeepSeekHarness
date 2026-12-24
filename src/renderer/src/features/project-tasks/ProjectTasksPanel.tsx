/**
 * 项目脚本右侧面板与编辑器弹窗：运行在 renderer。
 * 统一展示当前项目 `.mydsh/scripts.json` 中的结构化脚本与 `.mydsh/scripts/` 中的独立脚本文件，
 * 支持新建/编辑/排序/删除结构化脚本、打开独立脚本文件以及一键在项目终端运行。
 */
import {
  ArrowDown,
  ArrowUp,
  Copy,
  FileCode2,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import type {
  DesktopProjectTaskDefinition,
  DesktopProjectTaskSaveRequest,
} from '../../../../shared/project-tasks.ts'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { AppAlert } from '../../shared/ui/AppAlert.tsx'
import { IconButton } from '../../shared/ui/IconButton.tsx'
import { useOptionalProjectWorkspace } from '../project-workspace/ProjectWorkspaceProvider.tsx'
import { useProjectTasks } from './ProjectTasksProvider.tsx'
import styles from './ProjectTasks.module.css'

type TaskDraft = Omit<DesktopProjectTaskSaveRequest, 'projectId'>

interface EditorSeed {
  key: string
  draft: TaskDraft
}

const EMPTY_DRAFT: TaskDraft = Object.freeze({
  name: '',
  executable: '',
  args: Object.freeze([]),
  cwd: '',
  env: Object.freeze({}),
  allowConcurrent: false,
})

function draftFromTask(task: DesktopProjectTaskDefinition, copy = false): TaskDraft {
  return {
    ...(copy ? {} : { taskId: task.id }),
    name: copy ? `${task.name} 副本` : task.name,
    executable: task.executable,
    args: [...task.args],
    cwd: task.cwd,
    env: { ...task.env },
    allowConcurrent: task.allowConcurrent,
  }
}

function parseEnvironment(value: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const raw of value.split('\n')) {
    const line = raw.trim()
    if (line === '') continue
    const separator = line.indexOf('=')
    if (separator <= 0) throw new Error(`环境变量“${line}”必须使用 KEY=VALUE 格式`)
    const key = line.slice(0, separator).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) throw new Error(`环境变量名“${key}”无效`)
    env[key] = line.slice(separator + 1)
  }
  return env
}

function formatTaskMeta(task: DesktopProjectTaskDefinition): string {
  if (task.source === 'file') {
    return `${task.scriptPath ?? '.mydsh/scripts'} · 复用专属终端`
  }
  const location = task.cwd === '' ? '项目根目录' : task.cwd
  const mode = task.allowConcurrent ? '每次新建终端' : '复用专属终端'
  return `${location} · ${mode}`
}

interface TaskEditorDialogProps {
  seed: EditorSeed | null
  saving: boolean
  serverError: string | null
  onClearServerError(): void
  onClose(): void
  onSave(draft: TaskDraft): Promise<boolean>
}

function TaskEditorDialog({
  seed,
  saving,
  serverError,
  onClearServerError,
  onClose,
  onSave,
}: TaskEditorDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const [name, setName] = useState('')
  const [executable, setExecutable] = useState('')
  const [args, setArgs] = useState('')
  const [cwd, setCwd] = useState('')
  const [env, setEnv] = useState('')
  const [allowConcurrent, setAllowConcurrent] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog === null) return
    if (seed !== null) {
      setName(seed.draft.name)
      setExecutable(seed.draft.executable)
      setArgs(seed.draft.args.join('\n'))
      setCwd(seed.draft.cwd)
      setEnv(
        Object.entries(seed.draft.env)
          .map(([key, value]) => `${key}=${value}`)
          .join('\n'),
      )
      setAllowConcurrent(seed.draft.allowConcurrent)
      setError(null)
      if (!dialog.open) dialog.showModal()
    } else if (dialog.open) dialog.close()
  }, [seed])

  const close = () => {
    if (!saving) onClose()
  }
  const backdrop = (event: MouseEvent<HTMLDialogElement>) => {
    if (event.target !== event.currentTarget) return
    const bounds = event.currentTarget.getBoundingClientRect()
    if (
      event.clientX < bounds.left ||
      event.clientX > bounds.right ||
      event.clientY < bounds.top ||
      event.clientY > bounds.bottom
    )
      close()
  }
  const submit = async () => {
    if (seed === null) return
    setError(null)
    onClearServerError()
    try {
      const saved = await onSave({
        ...(seed.draft.taskId === undefined ? {} : { taskId: seed.draft.taskId }),
        name,
        executable,
        args: args
          .split('\n')
          .map(value => value.trim())
          .filter(value => value !== ''),
        cwd,
        env: parseEnvironment(env),
        allowConcurrent,
      })
      if (saved) onClose()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '脚本定义无效')
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className={styles.dialog}
      aria-labelledby="project-task-editor-title"
      onCancel={event => {
        event.preventDefault()
        close()
      }}
      onClick={backdrop}
    >
      <div className={styles.dialogFrame}>
        <header>
          <div>
            <h2 id="project-task-editor-title">
              {seed?.draft.taskId === undefined ? '新建脚本' : '编辑脚本'}
            </h2>
          </div>
          <button type="button" aria-label="关闭脚本编辑器" disabled={saving} onClick={close}>
            <X size={17} />
          </button>
        </header>
        <div className={styles.form}>
          {(error ?? serverError) !== null && (
            <AppAlert
              tone="error"
              title={error !== null ? '脚本定义无效' : '脚本操作失败'}
              onClose={() => {
                setError(null)
                onClearServerError()
              }}
            >
              {error ?? serverError}
            </AppAlert>
          )}
          <label>
            <span>名称</span>
            <input
              value={name}
              maxLength={80}
              autoFocus
              onChange={event => {
                setName(event.currentTarget.value)
              }}
              placeholder="例如：启动开发服务"
            />
          </label>
          <label>
            <span>可执行程序</span>
            <input
              value={executable}
              maxLength={512}
              onChange={event => {
                setExecutable(event.currentTarget.value)
              }}
              placeholder="例如：npm 或 /usr/bin/python3"
            />
          </label>
          <label>
            <span>参数（每行一个）</span>
            <textarea
              value={args}
              rows={4}
              onChange={event => {
                setArgs(event.currentTarget.value)
              }}
              placeholder={'run\ndev'}
            />
          </label>
          <label>
            <span>相对工作目录</span>
            <input
              value={cwd}
              onChange={event => {
                setCwd(event.currentTarget.value)
              }}
              placeholder="留空表示项目根目录"
            />
          </label>
          <label>
            <span>环境变量（每行 KEY=VALUE）</span>
            <textarea
              value={env}
              rows={3}
              onChange={event => {
                setEnv(event.currentTarget.value)
              }}
              placeholder="NODE_ENV=development"
            />
          </label>
          <label className={styles.checkbox}>
            <input
              type="checkbox"
              checked={allowConcurrent}
              onChange={event => {
                setAllowConcurrent(event.currentTarget.checked)
              }}
            />
            <span>允许同一脚本并发运行</span>
          </label>
          <p>
            脚本保存在项目根目录的 .mydsh/scripts.json；也可直接将独立脚本放入 .mydsh/scripts/
            目录。
          </p>
        </div>
        <footer>
          <button type="button" disabled={saving} onClick={close}>
            取消
          </button>
          <button
            className={styles.primary}
            type="button"
            disabled={saving || name.trim() === '' || executable.trim() === ''}
            onClick={() => {
              void submit()
            }}
          >
            {saving ? '保存中…' : '保存脚本'}
          </button>
        </footer>
      </div>
    </dialog>
  )
}

interface TaskRowProps {
  task: DesktopProjectTaskDefinition
  configIndex: number
  configCount: number
  busy: boolean
  mutationActive: boolean
  canOpenScriptFile: boolean
  onRun(taskId: string): void
  onEdit(draft: TaskDraft): void
  onMove(configIndex: number, direction: -1 | 1): void
  onRemove(taskId: string): void
  onOpenScriptFile(scriptPath: string): void
}

function ProjectTaskRow({
  task,
  configIndex,
  configCount,
  busy,
  mutationActive,
  canOpenScriptFile,
  onRun,
  onEdit,
  onMove,
  onRemove,
  onOpenScriptFile,
}: TaskRowProps) {
  const isFileScript = task.source === 'file'
  const commandSummary =
    task.args.length === 0 ? task.executable : `${task.executable} ${task.args.join(' ')}`
  return (
    <li data-task-name={task.name} data-task-source={isFileScript ? 'file' : 'config'}>
      <div className={styles.taskMain}>
        <span>
          <span className={styles.taskHeading}>
            <strong>{task.name}</strong>
            {isFileScript && <span className={styles.sourceBadge}>文件</span>}
          </span>
          <small>{commandSummary}</small>
        </span>
      </div>
      <div className={styles.actions}>
        <IconButton
          label={`在终端运行 ${task.name}`}
          disabled={busy}
          onClick={() => {
            onRun(task.id)
          }}
        >
          <Play size={13} />
        </IconButton>
        {isFileScript ? (
          canOpenScriptFile &&
          task.scriptPath !== undefined && (
            <IconButton
              label={`打开脚本文件 ${task.name}`}
              disabled={busy}
              onClick={() => {
                onOpenScriptFile(task.scriptPath as string)
              }}
            >
              <FileCode2 size={13} />
            </IconButton>
          )
        ) : (
          <>
            <IconButton
              label={`编辑 ${task.name}`}
              disabled={busy}
              onClick={() => {
                onEdit(draftFromTask(task))
              }}
            >
              <Pencil size={13} />
            </IconButton>
            <IconButton
              label={`复制 ${task.name}`}
              disabled={busy}
              onClick={() => {
                onEdit(draftFromTask(task, true))
              }}
            >
              <Copy size={13} />
            </IconButton>
            <IconButton
              label={`上移 ${task.name}`}
              disabled={configIndex <= 0 || mutationActive}
              onClick={() => {
                onMove(configIndex, -1)
              }}
            >
              <ArrowUp size={13} />
            </IconButton>
            <IconButton
              label={`下移 ${task.name}`}
              disabled={configIndex < 0 || configIndex >= configCount - 1 || mutationActive}
              onClick={() => {
                onMove(configIndex, 1)
              }}
            >
              <ArrowDown size={13} />
            </IconButton>
            <IconButton
              label={`删除 ${task.name}`}
              disabled={busy}
              onClick={() => {
                onRemove(task.id)
              }}
            >
              <Trash2 size={13} />
            </IconButton>
          </>
        )}
      </div>
      <small>{formatTaskMeta(task)}</small>
    </li>
  )
}

/** 渲染右侧脚本列表与新建/编辑弹窗，兼容结构化 `.mydsh/scripts.json` 和 `.mydsh/scripts/` 独立脚本文件。 */
export function ProjectTasksPanel({ visible = true }: { visible?: boolean }) {
  const store = useWorkspaceStore()
  const tasks = useProjectTasks()
  const workspace = useOptionalProjectWorkspace()
  const { informationCollapsed } = useWorkspaceSnapshot()
  const [editor, setEditor] = useState<EditorSeed | null>(null)
  useEffect(() => {
    setEditor(null)
  }, [tasks.projectId])
  const configTaskIds = useMemo(
    () => tasks.tasks.filter(task => task.source !== 'file').map(task => task.id),
    [tasks.tasks],
  )
  const openEditor = (draft: TaskDraft) => {
    tasks.clearError()
    setEditor({ key: crypto.randomUUID(), draft })
  }
  const move = (index: number, direction: -1 | 1) => {
    const target = index + direction
    if (target < 0 || target >= configTaskIds.length) return
    const next = [...configTaskIds]
    const [id] = next.splice(index, 1)
    if (id === undefined) return
    next.splice(target, 0, id)
    void tasks.reorderTasks(next)
  }
  const openScriptFile = (scriptPath: string) => {
    if (workspace === null) return
    store.setView('files')
    void workspace.openFile(scriptPath)
  }

  let body: React.ReactNode
  if (tasks.projectId === null) {
    body = <p className="contextual-panel-empty">当前会话没有可访问的项目。</p>
  } else if (tasks.loading) {
    body = <p className="contextual-panel-empty">正在读取项目脚本…</p>
  } else if (tasks.tasks.length === 0) {
    body = (
      <p className="contextual-panel-empty">
        尚未创建脚本。可点击右上角新建，或在项目 .mydsh/scripts/ 目录放入独立脚本文件。
      </p>
    )
  } else {
    body = (
      <ul className={styles.taskList}>
        {tasks.tasks.map(task => (
          <ProjectTaskRow
            key={task.id}
            task={task}
            configIndex={configTaskIds.indexOf(task.id)}
            configCount={configTaskIds.length}
            busy={tasks.mutation !== null}
            mutationActive={tasks.mutation !== null}
            canOpenScriptFile={workspace !== null}
            onRun={tasks.runTask}
            onEdit={openEditor}
            onMove={move}
            onRemove={id => {
              void tasks.removeTask(id)
            }}
            onOpenScriptFile={openScriptFile}
          />
        ))}
      </ul>
    )
  }

  return (
    <div className={`contextual-inspector ${styles.panel}`} data-project-tasks="true">
      <header>
        <div>
          <h2>脚本</h2>
        </div>
        <div className={styles.headerActions}>
          <IconButton
            label="刷新脚本"
            disabled={tasks.projectId === null || tasks.loading}
            onClick={() => {
              void tasks.refreshTasks()
            }}
          >
            <RefreshCw size={14} />
          </IconButton>
          <IconButton
            label="新建脚本"
            disabled={tasks.projectId === null}
            onClick={() => {
              openEditor(EMPTY_DRAFT)
            }}
          >
            <Plus size={15} />
          </IconButton>
        </div>
      </header>
      {visible && !informationCollapsed && editor === null && tasks.error !== null && (
        <AppAlert
          tone="error"
          title="脚本操作失败"
          floating
          dismissAfterMs={8_000}
          onClose={tasks.clearError}
        >
          {tasks.error}
        </AppAlert>
      )}
      {body}
      <TaskEditorDialog
        seed={editor}
        saving={tasks.mutation === 'save'}
        serverError={tasks.error}
        onClearServerError={tasks.clearError}
        onClose={() => {
          setEditor(null)
        }}
        onSave={tasks.saveTask}
      />
    </div>
  )
}
