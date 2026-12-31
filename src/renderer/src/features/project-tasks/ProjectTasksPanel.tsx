/**
 * 项目脚本右侧检查面板与编辑器弹窗：运行在 renderer。
 * 统一呈现 `.mydsh/scripts.json` 中的结构化脚本与 `.mydsh/scripts/` 中的独立脚本文件，
 * 支持新建、编辑、复制、重排、删除结构化脚本，打开独立脚本源码以及在项目终端一键运行。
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
import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import type {
  DesktopProjectTaskDefinition,
  DesktopProjectTaskSaveRequest,
} from '../../../../shared/project-tasks.ts'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { AppAlert } from '../../shared/ui/AppAlert.tsx'
import { IconButton } from '../../shared/ui/IconButton.tsx'
import { useOptionalProjectWorkspace } from '../project-workspace/ProjectWorkspaceProvider.tsx'
import styles from './ProjectTasks.module.css'
import { useProjectTasks } from './ProjectTasksProvider.tsx'

type TaskDraft = Omit<DesktopProjectTaskSaveRequest, 'projectId'>

interface EditorSeed {
  readonly key: string
  readonly draft: TaskDraft
}

interface EditorFormValues {
  readonly name: string
  readonly executable: string
  readonly argsText: string
  readonly cwd: string
  readonly envText: string
  readonly allowConcurrent: boolean
}

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u

const EMPTY_DRAFT: TaskDraft = Object.freeze({
  name: '',
  executable: '',
  args: Object.freeze([]),
  cwd: '',
  env: Object.freeze({}),
  allowConcurrent: false,
})

const INITIAL_FORM_VALUES: EditorFormValues = Object.freeze({
  name: '',
  executable: '',
  argsText: '',
  cwd: '',
  envText: '',
  allowConcurrent: false,
})

function buildDraftFromTask(task: DesktopProjectTaskDefinition, duplicate = false): TaskDraft {
  return {
    ...(duplicate ? {} : { taskId: task.id }),
    name: duplicate ? `${task.name} 副本` : task.name,
    executable: task.executable,
    args: [...task.args],
    cwd: task.cwd,
    env: { ...task.env },
    allowConcurrent: task.allowConcurrent,
  }
}

function formValuesFromDraft(draft: TaskDraft): EditorFormValues {
  return {
    name: draft.name,
    executable: draft.executable,
    argsText: draft.args.join('\n'),
    cwd: draft.cwd,
    envText: Object.entries(draft.env)
      .map(([key, value]) => `${key}=${value}`)
      .join('\n'),
    allowConcurrent: draft.allowConcurrent,
  }
}

function parseEnvEntries(text: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const rawLine of text.split('\n')) {
    const trimmed = rawLine.trim()
    if (trimmed === '') continue
    const equalsAt = trimmed.indexOf('=')
    if (equalsAt <= 0) throw new Error(`环境变量“${trimmed}”必须使用 KEY=VALUE 格式`)
    const key = trimmed.slice(0, equalsAt).trim()
    if (!ENV_KEY_PATTERN.test(key)) throw new Error(`环境变量名“${key}”无效`)
    result[key] = trimmed.slice(equalsAt + 1)
  }
  return result
}

function formatTaskMetadata(task: DesktopProjectTaskDefinition): string {
  if (task.source === 'file') {
    return `${task.scriptPath ?? '.mydsh/scripts'} · 复用专属终端`
  }
  const location = task.cwd === '' ? '项目根目录' : task.cwd
  const concurrency = task.allowConcurrent ? '每次新建终端' : '复用专属终端'
  return `${location} · ${concurrency}`
}

function isOutsideDialogBounds(event: MouseEvent<HTMLDialogElement>): boolean {
  if (event.target !== event.currentTarget) return false
  const rect = event.currentTarget.getBoundingClientRect()
  return (
    event.clientX < rect.left ||
    event.clientX > rect.right ||
    event.clientY < rect.top ||
    event.clientY > rect.bottom
  )
}

function TaskEditorFields({
  values,
  onPatch,
}: {
  readonly values: EditorFormValues
  readonly onPatch: (patch: Partial<EditorFormValues>) => void
}) {
  return (
    <>
      <label>
        <span>名称</span>
        <input
          value={values.name}
          maxLength={80}
          autoFocus
          onChange={event => {
            onPatch({ name: event.currentTarget.value })
          }}
          placeholder="例如：启动开发服务"
        />
      </label>
      <label>
        <span>可执行程序</span>
        <input
          value={values.executable}
          maxLength={512}
          onChange={event => {
            onPatch({ executable: event.currentTarget.value })
          }}
          placeholder="例如：npm 或 /usr/bin/python3"
        />
      </label>
      <label>
        <span>参数（每行一个）</span>
        <textarea
          value={values.argsText}
          rows={4}
          onChange={event => {
            onPatch({ argsText: event.currentTarget.value })
          }}
          placeholder={'run\ndev'}
        />
      </label>
      <label>
        <span>相对工作目录</span>
        <input
          value={values.cwd}
          onChange={event => {
            onPatch({ cwd: event.currentTarget.value })
          }}
          placeholder="留空表示项目根目录"
        />
      </label>
      <label>
        <span>环境变量（每行 KEY=VALUE）</span>
        <textarea
          value={values.envText}
          rows={3}
          onChange={event => {
            onPatch({ envText: event.currentTarget.value })
          }}
          placeholder="NODE_ENV=development"
        />
      </label>
      <label className={styles.checkbox}>
        <input
          type="checkbox"
          checked={values.allowConcurrent}
          onChange={event => {
            onPatch({ allowConcurrent: event.currentTarget.checked })
          }}
        />
        <span>允许同一脚本并发运行</span>
      </label>
      <p>
        脚本保存在项目根目录的 .mydsh/scripts.json；也可直接将独立脚本放入 .mydsh/scripts/ 目录。
      </p>
    </>
  )
}

interface TaskEditorDialogProps {
  readonly seed: EditorSeed | null
  readonly saving: boolean
  readonly serverError: string | null
  readonly onClearServerError: () => void
  readonly onClose: () => void
  readonly onSave: (draft: TaskDraft) => Promise<boolean>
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
  const [values, setValues] = useState<EditorFormValues>(INITIAL_FORM_VALUES)
  const [validationError, setValidationError] = useState<string | null>(null)

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog === null) return
    if (seed !== null) {
      setValues(formValuesFromDraft(seed.draft))
      setValidationError(null)
      if (!dialog.open) dialog.showModal()
    } else if (dialog.open) {
      dialog.close()
    }
  }, [seed])

  const closeIfIdle = () => {
    if (!saving) onClose()
  }

  const handlePatch = (patch: Partial<EditorFormValues>) => {
    setValues(current => ({ ...current, ...patch }))
  }

  const handleSubmit = async () => {
    if (seed === null) return
    setValidationError(null)
    onClearServerError()
    try {
      const args = values.argsText
        .split('\n')
        .map(line => line.trim())
        .filter(line => line !== '')
      const saved = await onSave({
        ...(seed.draft.taskId === undefined ? {} : { taskId: seed.draft.taskId }),
        name: values.name,
        executable: values.executable,
        args,
        cwd: values.cwd,
        env: parseEnvEntries(values.envText),
        allowConcurrent: values.allowConcurrent,
      })
      if (saved) onClose()
    } catch (caught) {
      setValidationError(caught instanceof Error ? caught.message : '脚本定义无效')
    }
  }

  const activeError = validationError ?? serverError

  return (
    <dialog
      ref={dialogRef}
      className={styles.dialog}
      aria-labelledby="project-task-editor-title"
      onCancel={event => {
        event.preventDefault()
        closeIfIdle()
      }}
      onClick={event => {
        if (isOutsideDialogBounds(event)) closeIfIdle()
      }}
    >
      <div className={styles.dialogFrame}>
        <header>
          <div>
            <h2 id="project-task-editor-title">
              {seed?.draft.taskId === undefined ? '新建脚本' : '编辑脚本'}
            </h2>
          </div>
          <button type="button" aria-label="关闭脚本编辑器" disabled={saving} onClick={closeIfIdle}>
            <X size={17} />
          </button>
        </header>
        <div className={styles.form}>
          {activeError !== null && (
            <AppAlert
              tone="error"
              title={validationError !== null ? '脚本定义无效' : '脚本操作失败'}
              onClose={() => {
                setValidationError(null)
                onClearServerError()
              }}
            >
              {activeError}
            </AppAlert>
          )}
          <TaskEditorFields values={values} onPatch={handlePatch} />
        </div>
        <footer>
          <button type="button" disabled={saving} onClick={closeIfIdle}>
            取消
          </button>
          <button
            className={styles.primary}
            type="button"
            disabled={saving || values.name.trim() === '' || values.executable.trim() === ''}
            onClick={() => {
              void handleSubmit()
            }}
          >
            {saving ? '保存中…' : '保存脚本'}
          </button>
        </footer>
      </div>
    </dialog>
  )
}

interface TaskRowHandlers {
  readonly onRun: (taskId: string) => void
  readonly onEdit: (draft: TaskDraft) => void
  readonly onMove: (configIndex: number, direction: -1 | 1) => void
  readonly onRemove: (taskId: string) => void
  readonly onOpenScriptFile: (scriptPath: string) => void
}

function ConfigTaskActions({
  task,
  configIndex,
  configCount,
  busy,
  handlers,
}: {
  readonly task: DesktopProjectTaskDefinition
  readonly configIndex: number
  readonly configCount: number
  readonly busy: boolean
  readonly handlers: TaskRowHandlers
}) {
  return (
    <>
      <IconButton
        label={`编辑 ${task.name}`}
        disabled={busy}
        onClick={() => {
          handlers.onEdit(buildDraftFromTask(task))
        }}
      >
        <Pencil size={13} />
      </IconButton>
      <IconButton
        label={`复制 ${task.name}`}
        disabled={busy}
        onClick={() => {
          handlers.onEdit(buildDraftFromTask(task, true))
        }}
      >
        <Copy size={13} />
      </IconButton>
      <IconButton
        label={`上移 ${task.name}`}
        disabled={configIndex <= 0 || busy}
        onClick={() => {
          handlers.onMove(configIndex, -1)
        }}
      >
        <ArrowUp size={13} />
      </IconButton>
      <IconButton
        label={`下移 ${task.name}`}
        disabled={configIndex < 0 || configIndex >= configCount - 1 || busy}
        onClick={() => {
          handlers.onMove(configIndex, 1)
        }}
      >
        <ArrowDown size={13} />
      </IconButton>
      <IconButton
        label={`删除 ${task.name}`}
        disabled={busy}
        onClick={() => {
          handlers.onRemove(task.id)
        }}
      >
        <Trash2 size={13} />
      </IconButton>
    </>
  )
}

function ProjectTaskRow({
  task,
  configIndex,
  configCount,
  busy,
  canOpenScriptFile,
  handlers,
}: {
  readonly task: DesktopProjectTaskDefinition
  readonly configIndex: number
  readonly configCount: number
  readonly busy: boolean
  readonly canOpenScriptFile: boolean
  readonly handlers: TaskRowHandlers
}) {
  const isFileScript = task.source === 'file'
  const commandSummary =
    task.args.length === 0 ? task.executable : `${task.executable} ${task.args.join(' ')}`
  const scriptPath = task.scriptPath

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
            handlers.onRun(task.id)
          }}
        >
          <Play size={13} />
        </IconButton>
        {isFileScript ? (
          canOpenScriptFile &&
          scriptPath !== undefined && (
            <IconButton
              label={`打开脚本文件 ${task.name}`}
              disabled={busy}
              onClick={() => {
                handlers.onOpenScriptFile(scriptPath)
              }}
            >
              <FileCode2 size={13} />
            </IconButton>
          )
        ) : (
          <ConfigTaskActions
            task={task}
            configIndex={configIndex}
            configCount={configCount}
            busy={busy}
            handlers={handlers}
          />
        )}
      </div>
      <small>{formatTaskMetadata(task)}</small>
    </li>
  )
}

function renderTaskListBody(options: {
  readonly projectId: string | null
  readonly loading: boolean
  readonly tasks: readonly DesktopProjectTaskDefinition[]
  readonly configTaskIds: readonly string[]
  readonly busy: boolean
  readonly canOpenScriptFile: boolean
  readonly handlers: TaskRowHandlers
}): ReactNode {
  if (options.projectId === null) {
    return <p className="contextual-panel-empty">当前会话没有可访问的项目。</p>
  }
  if (options.loading) {
    return <p className="contextual-panel-empty">正在读取项目脚本…</p>
  }
  if (options.tasks.length === 0) {
    return (
      <p className="contextual-panel-empty">
        尚未创建脚本。可点击右上角新建，或在项目 .mydsh/scripts/ 目录放入独立脚本文件。
      </p>
    )
  }
  return (
    <ul className={styles.taskList}>
      {options.tasks.map(task => (
        <ProjectTaskRow
          key={task.id}
          task={task}
          configIndex={options.configTaskIds.indexOf(task.id)}
          configCount={options.configTaskIds.length}
          busy={options.busy}
          canOpenScriptFile={options.canOpenScriptFile}
          handlers={options.handlers}
        />
      ))}
    </ul>
  )
}

/** 渲染右侧脚本检查面板与新建/编辑模态框，兼容 `.mydsh/scripts.json` 与 `.mydsh/scripts/` 混合列表。 */
export function ProjectTasksPanel({ visible = true }: { readonly visible?: boolean }) {
  const store = useWorkspaceStore()
  const tasks = useProjectTasks()
  const workspace = useOptionalProjectWorkspace()
  const { informationCollapsed } = useWorkspaceSnapshot()
  const [editorSeed, setEditorSeed] = useState<EditorSeed | null>(null)

  useEffect(() => {
    setEditorSeed(null)
  }, [tasks.projectId])

  const configTaskIds = useMemo(
    () => tasks.tasks.filter(task => task.source !== 'file').map(task => task.id),
    [tasks.tasks],
  )

  const openEditor = (draft: TaskDraft) => {
    tasks.clearError()
    setEditorSeed({ key: crypto.randomUUID(), draft })
  }

  const moveConfigTask = (index: number, direction: -1 | 1) => {
    const target = index + direction
    if (target < 0 || target >= configTaskIds.length) return
    const nextOrder = [...configTaskIds]
    const [moved] = nextOrder.splice(index, 1)
    if (moved === undefined) return
    nextOrder.splice(target, 0, moved)
    void tasks.reorderTasks(nextOrder)
  }

  const openScriptFile = (scriptPath: string) => {
    if (workspace === null) return
    store.setView('files')
    void workspace.openFile(scriptPath)
  }

  const rowHandlers: TaskRowHandlers = {
    onRun: tasks.runTask,
    onEdit: openEditor,
    onMove: moveConfigTask,
    onRemove: id => {
      void tasks.removeTask(id)
    },
    onOpenScriptFile: openScriptFile,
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
      {visible && !informationCollapsed && editorSeed === null && tasks.error !== null && (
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
      {renderTaskListBody({
        projectId: tasks.projectId,
        loading: tasks.loading,
        tasks: tasks.tasks,
        configTaskIds,
        busy: tasks.mutation !== null,
        canOpenScriptFile: workspace !== null,
        handlers: rowHandlers,
      })}
      <TaskEditorDialog
        seed={editorSeed}
        saving={tasks.mutation === 'save'}
        serverError={tasks.error}
        onClearServerError={tasks.clearError}
        onClose={() => {
          setEditorSeed(null)
        }}
        onSave={tasks.saveTask}
      />
    </div>
  )
}
