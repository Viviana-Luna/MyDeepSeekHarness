/**
 * 数据库连接新建/编辑/删除弹窗控制器：运行在 renderer，管理表单字段、SSH 通道候选、
 * Agent 权限草稿校验与保存/删除锁。仅操作配置接口，不持久化或回填密码明文。
 */
import { Form, type FormInstance, type Modal } from 'antd'
import { useRef, useState } from 'react'
import type { Dispatch, RefObject, SetStateAction } from 'react'
import type {
  DatabaseAgentAccess,
  DatabaseEngine,
  DatabaseProfile,
  SaveDatabaseProfile,
} from '../../../../../packages/connections/database/types.d.ts'
import type { SshProfile, SshStatus } from '../../../../../packages/connections/ssh/types.d.ts'
import { callRemote } from '../../plugins/sdk.ts'
import {
  cloneAgentAccess,
  createDefaultAgentAccess,
  validateAgentAccessDraft,
} from './DatabaseAgentAccessTab.tsx'
import { buildSaveDatabaseRequest, createDatabaseFormInitialValues } from './database-view-state.ts'
import type { DatabaseRemoteCall } from './useDatabaseBrowserState.ts'

interface DatabaseEditorInput {
  readonly selectedProjectId: string | null
  readonly modal: ReturnType<typeof Modal.useModal>[0]
  readonly call: DatabaseRemoteCall
  readonly refresh: () => Promise<void>
  readonly reportError: (cause: unknown) => void
  readonly setError: Dispatch<SetStateAction<string | null>>
  readonly lifetimeRef: RefObject<AbortController | null>
  readonly savingRef: RefObject<boolean>
  readonly onSavedConnection: (saved: DatabaseProfile) => void
}

function normalizeAgentAccessDraft(access: DatabaseAgentAccess): DatabaseAgentAccess {
  return {
    ...access,
    tableRules: access.tableRules.map(rule => ({
      ...rule,
      schema: rule.schema.trim(),
      table: rule.table.trim(),
    })),
  }
}

function createSaveConnectionHandler(input: {
  editorInput: DatabaseEditorInput
  editing: DatabaseProfile | 'new' | null
  saving: boolean
  agentAccess: DatabaseAgentAccess
  form: FormInstance<SaveDatabaseProfile>
  savePendingRef: RefObject<boolean>
  setFormTab: Dispatch<SetStateAction<string>>
  setEditing: Dispatch<SetStateAction<DatabaseProfile | 'new' | null>>
  updateSaving: (next: boolean) => void
}) {
  return async () => {
    const { editorInput, editing, saving, agentAccess, form, savePendingRef } = input
    if (saving) return
    const values = await form.validateFields()
    const previous = editing === 'new' ? null : editing
    const engine: DatabaseEngine =
      (values.engine as DatabaseEngine | undefined) ??
      (form.getFieldValue('engine') as DatabaseEngine | undefined) ??
      previous?.engine ??
      'mysql'
    const normalizedAccess = normalizeAgentAccessDraft(agentAccess)
    const validationError = validateAgentAccessDraft(normalizedAccess, engine)
    if (validationError) {
      editorInput.setError(validationError)
      input.setFormTab('agentAccess')
      return
    }
    if (savePendingRef.current) return
    savePendingRef.current = true
    input.updateSaving(true)
    editorInput.setError(null)
    try {
      const request = buildSaveDatabaseRequest({
        values,
        previous,
        engine,
        agentAccess: normalizedAccess,
      })
      const saved = await editorInput.call<DatabaseProfile>('save', { request })
      if (editorInput.lifetimeRef.current?.signal.aborted) return
      form.resetFields()
      input.setEditing(null)
      editorInput.onSavedConnection(saved)
      await editorInput.refresh()
    } catch (cause) {
      editorInput.reportError(cause)
    } finally {
      savePendingRef.current = false
      if (!editorInput.lifetimeRef.current?.signal.aborted) input.updateSaving(false)
    }
  }
}

function createRemoveConnectionHandler(
  editorInput: DatabaseEditorInput,
  updateSaving: (next: boolean) => void,
) {
  return (profile: DatabaseProfile) =>
    editorInput.modal.confirm({
      title: `删除“${profile.name}”？`,
      content: '将关闭此数据库连接，删除本机保存的连接配置和凭据。数据库中的数据不受影响。',
      okText: '删除连接',
      cancelText: '取消',
      okButtonProps: { danger: true },
      onOk: async () => {
        updateSaving(true)
        try {
          await editorInput.call('remove', { id: profile.id, revision: profile.revision })
          await editorInput.refresh()
        } catch (cause) {
          editorInput.reportError(cause)
          throw cause
        } finally {
          if (!editorInput.lifetimeRef.current?.signal.aborted) updateSaving(false)
        }
      },
    })
}

/** 驱动数据库连接编辑模态框与删除确认弹窗的完整读写流程。 */
export function useDatabaseConnectionEditor(input: DatabaseEditorInput) {
  const [editing, setEditing] = useState<DatabaseProfile | 'new' | null>(null)
  const [formTab, setFormTab] = useState('connection')
  const [agentAccess, setAgentAccess] = useState<DatabaseAgentAccess>(createDefaultAgentAccess)
  const [saving, setSaving] = useState(false)
  const [sshProfiles, setSshProfiles] = useState<SshProfile[]>([])
  const [form] = Form.useForm<SaveDatabaseProfile>()
  const savePendingRef = useRef(false)

  const updateSaving = (next: boolean) => {
    input.savingRef.current = next
    setSaving(next)
  }

  const openEditor = (target: DatabaseProfile | 'new', initialTab = 'connection') => {
    form.resetFields()
    form.setFieldsValue(createDatabaseFormInitialValues(target, input.selectedProjectId))
    setAgentAccess(
      target === 'new' ? createDefaultAgentAccess() : cloneAgentAccess(target.agentAccess),
    )
    input.setError(null)
    setFormTab(initialTab)
    setEditing(target)
    void callRemote('mydshSsh/status', {}, input.lifetimeRef.current?.signal)
      .then(status => {
        if (!input.lifetimeRef.current?.signal.aborted) {
          setSshProfiles((status as SshStatus).connections)
        }
      })
      .catch(input.reportError)
  }

  const closeEditor = () => {
    if (saving) return
    form.resetFields()
    setEditing(null)
  }

  const saveConnection = createSaveConnectionHandler({
    editorInput: input,
    editing,
    saving,
    agentAccess,
    form,
    savePendingRef,
    setFormTab,
    setEditing,
    updateSaving,
  })

  const submitEditor = () => {
    void saveConnection().catch(cause => {
      if (cause && typeof cause === 'object' && 'errorFields' in cause) {
        setFormTab('connection')
        return
      }
      input.reportError(cause)
    })
  }

  return {
    editing,
    formTab,
    setFormTab,
    agentAccess,
    setAgentAccess,
    saving,
    sshProfiles,
    form,
    openEditor,
    closeEditor,
    submitEditor,
    confirmRemoveConnection: createRemoveConnectionHandler(input, updateSaving),
  }
}
