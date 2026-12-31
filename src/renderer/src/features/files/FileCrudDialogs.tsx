/**
 * 文件树增删改确认弹窗：运行在 renderer。
 * 统一承载新建文件、新建目录、重命名与移入系统回收站确认交互，支持路径实时校验与键盘快捷提交。
 */
import { FilePlus, FolderPlus, Pencil, Trash2, X } from 'lucide-react'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import {
  normalizeProjectRelativePathInput,
  validateProjectRelativePathInput,
} from './code-navigation.ts'

/** 文件树操作弹窗当前激活的动作描述。 */
export type FileCrudDialogState =
  | { readonly kind: 'create-file'; readonly initialDir: string }
  | { readonly kind: 'create-directory'; readonly initialDir: string }
  | {
      readonly kind: 'rename'
      readonly relativePath: string
      readonly entryKind: 'file' | 'directory'
    }
  | {
      readonly kind: 'trash'
      readonly relativePath: string
      readonly entryKind: 'file' | 'directory'
    }

interface FileCrudDialogsProps {
  readonly state: FileCrudDialogState | null
  readonly onClose: () => void
  readonly onCreateFile: (relativePath: string) => Promise<void>
  readonly onCreateDirectory: (relativePath: string) => Promise<void>
  readonly onRenamePath: (relativePath: string, targetRelativePath: string) => Promise<void>
  readonly onTrashPath: (relativePath: string) => Promise<void>
}

function initialInputForState(state: FileCrudDialogState): string {
  if (state.kind === 'rename') return state.relativePath
  if (state.kind === 'create-file' || state.kind === 'create-directory') {
    return state.initialDir === '' ? '' : `${state.initialDir}/`
  }
  return ''
}

function selectInitialInputRange(input: HTMLInputElement, state: FileCrudDialogState): void {
  const value = input.value
  if (state.kind !== 'rename') {
    input.setSelectionRange(value.length, value.length)
    return
  }
  const slashIndex = value.lastIndexOf('/')
  const nameStart = slashIndex >= 0 ? slashIndex + 1 : 0
  if (state.entryKind === 'file') {
    const dotIndex = value.lastIndexOf('.')
    const nameEnd = dotIndex > nameStart ? dotIndex : value.length
    input.setSelectionRange(nameStart, nameEnd)
    return
  }
  input.setSelectionRange(nameStart, value.length)
}

function dialogMeta(state: FileCrudDialogState): {
  readonly title: string
  readonly description: string
  readonly submitLabel: string
  readonly placeholder: string
} {
  switch (state.kind) {
    case 'create-file':
      return {
        title: '新建文件',
        description: '支持一次输入嵌套路径（如 src/utils/helper.ts），缺失目录将自动创建。',
        submitLabel: '创建并打开',
        placeholder: '例如：src/utils/helper.ts',
      }
    case 'create-directory':
      return {
        title: '新建文件夹',
        description: '支持一次输入多级目录路径（如 src/features/demo）。',
        submitLabel: '创建文件夹',
        placeholder: '例如：src/features/demo',
      }
    case 'rename':
      return {
        title: state.entryKind === 'directory' ? '重命名文件夹' : '重命名文件',
        description: '修改名称或调整相对目录路径，已打开的文件标签会同步更新。',
        submitLabel: '确认重命名',
        placeholder: state.relativePath,
      }
    case 'trash':
      return {
        title: state.entryKind === 'directory' ? '将文件夹移入回收站？' : '将文件移入回收站？',
        description: `将把「${state.relativePath}」移入系统回收站，不会直接永久删除，可随时在系统回收站中恢复。`,
        submitLabel: '移入回收站',
        placeholder: '',
      }
  }
}

function DialogIcon({ kind }: { readonly kind: FileCrudDialogState['kind'] }) {
  if (kind === 'create-file') return <FilePlus size={18} aria-hidden="true" />
  if (kind === 'create-directory') return <FolderPlus size={18} aria-hidden="true" />
  if (kind === 'rename') return <Pencil size={18} aria-hidden="true" />
  return <Trash2 size={18} aria-hidden="true" />
}

function FileCrudPathField({
  inputRef,
  inputValue,
  placeholder,
  submitting,
  validationError,
  onChange,
}: {
  readonly inputRef: React.RefObject<HTMLInputElement | null>
  readonly inputValue: string
  readonly placeholder: string
  readonly submitting: boolean
  readonly validationError: string | null
  readonly onChange: (value: string) => void
}) {
  return (
    <div className="file-crud-dialog__body">
      <label className="file-crud-dialog__field">
        <span>相对路径</span>
        <input
          ref={inputRef}
          type="text"
          value={inputValue}
          placeholder={placeholder}
          autoComplete="off"
          spellCheck="false"
          disabled={submitting}
          onChange={event => {
            onChange(event.currentTarget.value)
          }}
        />
      </label>
      {validationError !== null && inputValue.trim() !== '' && (
        <p className="file-crud-dialog__error" role="alert">
          {validationError}
        </p>
      )}
    </div>
  )
}

/** 渲染项目文件树的新建、重命名与移入回收站模态对话框。 */
export function FileCrudDialogs({
  state,
  onClose,
  onCreateFile,
  onCreateDirectory,
  onRenamePath,
  onTrashPath,
}: FileCrudDialogsProps) {
  const [inputValue, setInputValue] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const confirmButtonRef = useRef<HTMLButtonElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (state === null) return
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
    setInputValue(initialInputForState(state))
    setSubmitting(false)
    setSubmitError(null)
    const frame = window.requestAnimationFrame(() => {
      if (state.kind === 'trash') {
        confirmButtonRef.current?.focus()
        return
      }
      const input = inputRef.current
      if (input !== null) {
        input.focus()
        selectInitialInputRange(input, state)
      }
    })
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || submitting) return
      event.preventDefault()
      onClose()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      window.cancelAnimationFrame(frame)
      document.removeEventListener('keydown', onKeyDown)
      previousFocusRef.current?.focus()
      previousFocusRef.current = null
    }
  }, [onClose, state])

  if (state === null) return null

  const meta = dialogMeta(state)
  const isTrash = state.kind === 'trash'
  const normalizedInput = isTrash ? '' : normalizeProjectRelativePathInput(inputValue)
  const validationError = isTrash
    ? null
    : (validateProjectRelativePathInput(inputValue) ??
      (state.kind === 'rename' && normalizedInput === state.relativePath
        ? '请输入与当前不同的路径'
        : null))
  const canSubmit = !submitting && (isTrash || validationError === null)

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!canSubmit) return
    setSubmitting(true)
    setSubmitError(null)
    try {
      if (state.kind === 'create-file') {
        await onCreateFile(normalizedInput)
      } else if (state.kind === 'create-directory') {
        await onCreateDirectory(normalizedInput)
      } else if (state.kind === 'rename') {
        await onRenamePath(state.relativePath, normalizedInput)
      } else {
        await onTrashPath(state.relativePath)
      }
      onClose()
    } catch (caught) {
      setSubmitError(caught instanceof Error ? caught.message : '文件操作失败')
      setSubmitting(false)
    }
  }

  return createPortal(
    <div
      className="file-crud-backdrop"
      onClick={event => {
        if (event.target === event.currentTarget && !submitting) onClose()
      }}
    >
      <form
        className="file-crud-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="file-crud-dialog-title"
        aria-describedby="file-crud-dialog-description"
        onSubmit={event => {
          void handleSubmit(event)
        }}
      >
        <header>
          <span
            className={`file-crud-dialog__icon${isTrash ? ' is-danger' : ''}`}
            aria-hidden="true"
          >
            <DialogIcon kind={state.kind} />
          </span>
          <div>
            <h2 id="file-crud-dialog-title">{meta.title}</h2>
            <p id="file-crud-dialog-description">{meta.description}</p>
          </div>
          <button type="button" aria-label="关闭弹窗" disabled={submitting} onClick={onClose}>
            <X size={16} aria-hidden="true" />
          </button>
        </header>
        {!isTrash && (
          <FileCrudPathField
            inputRef={inputRef}
            inputValue={inputValue}
            placeholder={meta.placeholder}
            submitting={submitting}
            validationError={validationError}
            onChange={value => {
              setInputValue(value)
              setSubmitError(null)
            }}
          />
        )}
        {submitError !== null && (
          <p className="file-crud-dialog__error file-crud-dialog__error--submit" role="alert">
            {submitError}
          </p>
        )}
        <footer>
          <button type="button" disabled={submitting} onClick={onClose}>
            取消
          </button>
          <button
            ref={confirmButtonRef}
            type="submit"
            className={isTrash ? 'file-crud-dialog__danger' : 'file-crud-dialog__primary'}
            disabled={!canSubmit}
          >
            {submitting ? '处理中…' : meta.submitLabel}
          </button>
        </footer>
      </form>
    </div>,
    document.body,
  )
}
