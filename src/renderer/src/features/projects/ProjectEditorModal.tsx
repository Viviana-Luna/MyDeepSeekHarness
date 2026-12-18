/**
 * 新建与编辑受管项目弹窗：运行在 renderer。
 * 支持设置项目名称、添加或移除多个本地目录路径、设为主路径及调整路径顺序。
 */
import { Modal } from 'antd'
import { ArrowDown, ArrowUp, FolderPlus, Star, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { MAX_PROJECT_NAME_LENGTH, MAX_PROJECT_PATHS } from '../../../../shared/projects.ts'
import {
  formatProjectDisplayPath,
  normalizeProjectPath,
  projectPathsOf,
  type ProjectSummary,
} from '../../domain/project.ts'
import { CapabilityNotice, SettingsButton, SettingsInput } from '../settings/SettingsPrimitives.tsx'
import './projects.css'

function basenameOf(path: string): string {
  return path.split(/[\\/]/u).findLast(segment => segment !== '') ?? path
}

function reorderPathList(current: readonly string[], index: number, targetIndex: number): string[] {
  if (targetIndex < 0 || targetIndex >= current.length || index === targetIndex) return [...current]
  const next = [...current]
  const [moved] = next.splice(index, 1)
  if (moved === undefined) return [...current]
  next.splice(targetIndex, 0, moved)
  return next
}

function ProjectEditorPathList({
  paths,
  saving,
  onMove,
  onRemove,
}: {
  readonly paths: readonly string[]
  readonly saving: boolean
  readonly onMove: (index: number, targetIndex: number) => void
  readonly onRemove: (index: number) => void
}) {
  if (paths.length === 0) {
    return (
      <div className="project-editor-modal__empty">
        尚未添加项目路径，点击右上角「添加路径」选择一个或多个本地文件夹。
      </div>
    )
  }
  return (
    <ul className="project-editor-modal__path-list" aria-label="项目路径列表">
      {paths.map((path, index) => (
        <li key={path} className="project-editor-modal__path-item">
          <div className="project-editor-modal__path-copy">
            <strong>
              <span>{basenameOf(path)}</span>
              {index === 0 && <em className="project-path-badge">主路径</em>}
            </strong>
            <small title={path}>{formatProjectDisplayPath(path)}</small>
          </div>
          <div className="project-editor-modal__path-actions">
            {index > 0 && (
              <SettingsButton
                variant="ghost"
                aria-label={`将 ${basenameOf(path)} 设为主路径`}
                title="设为主路径"
                disabled={saving}
                icon={<Star size={13} aria-hidden="true" />}
                onClick={() => {
                  onMove(index, 0)
                }}
              />
            )}
            <SettingsButton
              variant="ghost"
              aria-label={`上移路径 ${basenameOf(path)}`}
              title="上移"
              disabled={saving || index === 0}
              icon={<ArrowUp size={13} aria-hidden="true" />}
              onClick={() => {
                onMove(index, index - 1)
              }}
            />
            <SettingsButton
              variant="ghost"
              aria-label={`下移路径 ${basenameOf(path)}`}
              title="下移"
              disabled={saving || index === paths.length - 1}
              icon={<ArrowDown size={13} aria-hidden="true" />}
              onClick={() => {
                onMove(index, index + 1)
              }}
            />
            <SettingsButton
              variant="ghost"
              aria-label={`移除路径 ${basenameOf(path)}`}
              {...(paths.length <= 1 ? {} : { title: '移除路径' })}
              disabled={saving || paths.length <= 1}
              icon={<Trash2 size={13} aria-hidden="true" />}
              onClick={() => {
                onRemove(index)
              }}
            />
          </div>
        </li>
      ))}
    </ul>
  )
}

function ProjectEditorFormBody({
  name,
  paths,
  picking,
  saving,
  error,
  onNameChange,
  onAddPath,
  onMovePath,
  onRemovePath,
}: {
  readonly name: string
  readonly paths: readonly string[]
  readonly picking: boolean
  readonly saving: boolean
  readonly error: string | null
  readonly onNameChange: (value: string) => void
  readonly onAddPath: () => void
  readonly onMovePath: (index: number, targetIndex: number) => void
  readonly onRemovePath: (index: number) => void
}) {
  return (
    <div className="project-editor-modal">
      <div className="project-editor-modal__field">
        <label htmlFor="project-editor-name">项目名称</label>
        <SettingsInput
          id="project-editor-name"
          placeholder="留空则默认使用首个目录名"
          maxLength={MAX_PROJECT_NAME_LENGTH}
          value={name}
          disabled={saving}
          onValueChange={onNameChange}
        />
      </div>

      <div className="project-editor-modal__field">
        <div className="project-editor-modal__paths-head">
          <span>
            项目路径（{String(paths.length)}/{String(MAX_PROJECT_PATHS)}）
          </span>
          <SettingsButton
            variant="subtle"
            disabled={saving || picking || paths.length >= MAX_PROJECT_PATHS}
            icon={<FolderPlus size={14} aria-hidden="true" />}
            onClick={onAddPath}
          >
            添加路径
          </SettingsButton>
        </div>

        <ProjectEditorPathList
          paths={paths}
          saving={saving}
          onMove={onMovePath}
          onRemove={onRemovePath}
        />

        <p className="project-editor-modal__hint">
          首个路径为主路径；会话始终归属该项目，增删路径不会吸走或丢失项目会话；文件/Git/终端支持切换活动路径，且
          Agent 在项目内修改权限下可同时读写全部路径。
        </p>
      </div>

      {error !== null && (
        <CapabilityNotice title="项目配置未保存" tone="error">
          {error}
        </CapabilityNotice>
      )}
    </div>
  )
}

function ProjectEditorFooter({
  mode,
  saving,
  saveDisabled,
  onRequestDelete,
  onCancel,
  onSave,
}: {
  readonly mode: 'create' | 'edit' | null
  readonly saving: boolean
  readonly saveDisabled: boolean
  readonly onRequestDelete?: (() => void) | undefined
  readonly onCancel: () => void
  readonly onSave: () => void
}) {
  return (
    <div className="project-editor-modal__footer">
      {mode === 'edit' && onRequestDelete !== undefined && (
        <SettingsButton
          variant="danger"
          disabled={saving}
          icon={<Trash2 size={13} aria-hidden="true" />}
          onClick={onRequestDelete}
        >
          删除项目
        </SettingsButton>
      )}
      <div className="project-editor-modal__footer-actions">
        <SettingsButton variant="subtle" disabled={saving} onClick={onCancel}>
          取消
        </SettingsButton>
        <SettingsButton variant="primary" disabled={saveDisabled} loading={saving} onClick={onSave}>
          {mode === 'edit' ? '保存更改' : '创建项目'}
        </SettingsButton>
      </div>
    </div>
  )
}

interface ProjectEditorModalProps {
  readonly mode: 'create' | 'edit' | null
  readonly project: ProjectSummary | null
  readonly onPickDirectory: () => Promise<string | null>
  readonly onRequestDelete?: (() => void) | undefined
  readonly onCancel: () => void
  readonly onSubmit: (payload: {
    readonly projectId?: string | undefined
    readonly name: string
    readonly paths: readonly string[]
  }) => Promise<void>
}

/** 创建或编辑多路径项目的模态对话框。 */
export function ProjectEditorModal({
  mode,
  project,
  onPickDirectory,
  onRequestDelete,
  onCancel,
  onSubmit,
}: ProjectEditorModalProps) {
  const [name, setName] = useState('')
  const [paths, setPaths] = useState<string[]>([])
  const [picking, setPicking] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const operationRef = useRef(0)
  const pathsRef = useRef(paths)
  pathsRef.current = paths
  const projectRef = useRef(project)
  projectRef.current = project
  const editingProjectId = project?.id ?? null

  useEffect(() => {
    operationRef.current += 1
    const targetProject = projectRef.current
    if (mode === 'edit' && targetProject !== null) {
      const initialPaths = projectPathsOf(targetProject).map(entry => entry.cwd)
      pathsRef.current = initialPaths
      setName(targetProject.name)
      setPaths(initialPaths)
    } else if (mode === 'create') {
      pathsRef.current = []
      setName('')
      setPaths([])
    }
    setPicking(false)
    setSaving(false)
    setError(null)
  }, [mode, editingProjectId])

  const open = mode !== null && (mode === 'create' || project !== null)

  const handleAddPath = async () => {
    if (picking || saving || paths.length >= MAX_PROJECT_PATHS) return
    const op = operationRef.current
    setPicking(true)
    setError(null)
    try {
      const picked = await onPickDirectory()
      if (picked === null || operationRef.current !== op) return
      const pickedKey = normalizeProjectPath(picked)
      const currentPaths = pathsRef.current
      if (currentPaths.some(existing => normalizeProjectPath(existing) === pickedKey)) {
        setError('该目录已在当前项目的路径列表中')
        return
      }
      const nextPaths = [...currentPaths, picked]
      pathsRef.current = nextPaths
      setPaths(nextPaths)
      if (mode === 'create' && currentPaths.length === 0) {
        setName(prev => (prev.trim() === '' ? basenameOf(picked) : prev))
      }
    } catch (caught) {
      if (operationRef.current === op) {
        setError(caught instanceof Error ? caught.message : '选择目录失败，请重试')
      }
    } finally {
      if (operationRef.current === op) setPicking(false)
    }
  }

  const movePath = (index: number, targetIndex: number) => {
    setPaths(current => reorderPathList(current, index, targetIndex))
  }

  const removePath = (index: number) => {
    if (paths.length <= 1) return
    setPaths(current => current.filter((_, itemIndex) => itemIndex !== index))
    setError(null)
  }

  const handleSave = async () => {
    if (saving || paths.length === 0) return
    const effectiveName = name.trim() || basenameOf(paths[0]!)
    if (mode === 'edit' && name.trim() === '') {
      setError('项目名称不能为空')
      return
    }
    setSaving(true)
    setError(null)
    try {
      await onSubmit({
        ...(mode === 'edit' && project !== null ? { projectId: project.id } : {}),
        name: effectiveName,
        paths,
      })
      onCancel()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '保存项目失败，请重试')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      classNames={{
        container: 'mydsh-glass-dialog',
        mask: 'mydsh-glass-mask',
      }}
      title={mode === 'edit' ? `编辑项目「${project?.name ?? ''}」` : '新建项目'}
      open={open}
      centered
      destroyOnHidden
      width={560}
      mask={{ closable: !saving }}
      keyboard={!saving}
      onCancel={() => {
        if (!saving) onCancel()
      }}
      footer={
        <ProjectEditorFooter
          mode={mode}
          saving={saving}
          saveDisabled={paths.length === 0 || (mode === 'edit' && name.trim() === '')}
          onRequestDelete={onRequestDelete}
          onCancel={() => {
            if (!saving) onCancel()
          }}
          onSave={() => {
            void handleSave()
          }}
        />
      }
    >
      <ProjectEditorFormBody
        name={name}
        paths={paths}
        picking={picking}
        saving={saving}
        error={error}
        onNameChange={setName}
        onAddPath={() => {
          void handleAddPath()
        }}
        onMovePath={movePath}
        onRemovePath={removePath}
      />
    </Modal>
  )
}
