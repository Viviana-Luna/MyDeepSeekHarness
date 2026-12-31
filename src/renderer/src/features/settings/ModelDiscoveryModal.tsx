/**
 * 模型拉取结果选择弹窗：在 renderer 呈现从服务端点探测到的候选模型列表，
 * 支持关键词检索、批量全选/反选与已存在项去重导入。仅持有临时勾选状态，无外部资源。
 */
import { Checkbox, Modal } from 'antd'
import { Cpu, Search } from 'lucide-react'
import { GlassForm } from 'my-liquid-glass-ui'
import { useState } from 'react'
import type { ModelDraft } from './ModelCatalogEditor.tsx'
import { formatTokenCount } from './model-provider-meta.ts'
import { SettingsButton, SettingsInput } from './SettingsPrimitives.tsx'

/** 发现模型选择弹窗组件属性。 */
export interface ModelDiscoveryModalProps {
  readonly candidates: readonly ModelDraft[] | null
  readonly existingIds: ReadonlySet<string>
  readonly inputField: 'input' | 'inputModalities'
  readonly disabled: boolean
  onCancel(): void
  onConfirm(models: ModelDraft[]): void
}

function useDiscoverySelection(
  candidates: readonly ModelDraft[],
  existingIds: ReadonlySet<string>,
) {
  const [search, setSearch] = useState('')
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(
    () => new Set(candidates.filter(model => !existingIds.has(model.id)).map(model => model.id)),
  )

  const needle = search.trim().toLowerCase()
  const visible = candidates.filter(model =>
    `${model.id} ${String(model.name ?? '')}`.toLowerCase().includes(needle),
  )
  const selectableVisible = visible.filter(model => !existingIds.has(model.id))

  const toggleOne = (id: string, checked: boolean) => {
    setSelectedIds(current => {
      const next = new Set(current)
      if (checked) next.add(id)
      else next.delete(id)
      return next
    })
  }

  const selectAllVisible = () => {
    setSelectedIds(current => {
      const next = new Set(current)
      for (const model of selectableVisible) next.add(model.id)
      return next
    })
  }

  const invertVisible = () => {
    setSelectedIds(current => {
      const next = new Set(current)
      for (const model of selectableVisible) {
        if (next.has(model.id)) next.delete(model.id)
        else next.add(model.id)
      }
      return next
    })
  }

  return {
    search,
    setSearch,
    selectedIds,
    visible,
    selectableVisible,
    toggleOne,
    selectAllVisible,
    invertVisible,
  }
}

function DiscoveryCandidateRow({
  model,
  exists,
  checked,
  inputField,
  disabled,
  onToggle,
}: {
  readonly model: ModelDraft
  readonly exists: boolean
  readonly checked: boolean
  readonly inputField: 'input' | 'inputModalities'
  readonly disabled: boolean
  onToggle(checked: boolean): void
}) {
  const contextLabel = formatTokenCount(model.contextWindow)
  const outputLabel = formatTokenCount(model.maxTokens)
  const modalities = model[inputField]
  const hasVision = Array.isArray(modalities) && modalities.includes('image')
  const titleText = typeof model.name === 'string' && model.name ? model.name : model.id

  return (
    <li
      className="models-discovery-item"
      data-exists={exists || undefined}
      data-selected={!exists && checked ? 'true' : undefined}
    >
      <label className="models-discovery-item__label">
        <Checkbox
          disabled={disabled || exists}
          checked={checked}
          onChange={event => {
            onToggle(event.target.checked)
          }}
        />
        <div className="models-discovery-item__copy">
          <div className="models-discovery-item__head">
            <strong>{titleText}</strong>
            {exists && <span className="models-chip models-chip--muted">已添加</span>}
          </div>
          <code>{model.id}</code>
        </div>
        <div className="models-discovery-item__chips">
          {contextLabel !== null && <span className="models-chip">{contextLabel} 上下文</span>}
          {outputLabel !== null && <span className="models-chip">{outputLabel} 输出</span>}
          {hasVision && <span className="models-chip">图片输入</span>}
        </div>
      </label>
    </li>
  )
}

function DiscoveryCandidateList({
  totalCount,
  visible,
  existingIds,
  selectedIds,
  inputField,
  disabled,
  onToggle,
}: {
  readonly totalCount: number
  readonly visible: readonly ModelDraft[]
  readonly existingIds: ReadonlySet<string>
  readonly selectedIds: ReadonlySet<string>
  readonly inputField: 'input' | 'inputModalities'
  readonly disabled: boolean
  onToggle(id: string, checked: boolean): void
}) {
  if (totalCount === 0) {
    return (
      <div className="models-empty-box" role="status">
        <Cpu size={18} aria-hidden="true" />
        <strong>端点没有返回可用模型</strong>
        <small>你可以关闭弹窗后手动添加模型 ID 与能力参数。</small>
      </div>
    )
  }
  if (visible.length === 0) {
    return (
      <div className="models-empty-box" role="status">
        <Search size={18} aria-hidden="true" />
        <strong>没有匹配的模型</strong>
        <small>请尝试更换关键词，或清空搜索查看全部结果。</small>
      </div>
    )
  }
  return (
    <ul className="models-discovery-list" aria-label="发现的模型列表">
      {visible.map(model => {
        const exists = existingIds.has(model.id)
        return (
          <DiscoveryCandidateRow
            key={model.id}
            model={model}
            exists={exists}
            checked={exists || selectedIds.has(model.id)}
            inputField={inputField}
            disabled={disabled}
            onToggle={checked => {
              onToggle(model.id, checked)
            }}
          />
        )
      })}
    </ul>
  )
}

function DiscoveryDialogContent({
  candidates,
  existingIds,
  inputField,
  disabled,
  onCancel,
  onConfirm,
}: {
  readonly candidates: readonly ModelDraft[]
  readonly existingIds: ReadonlySet<string>
  readonly inputField: 'input' | 'inputModalities'
  readonly disabled: boolean
  onCancel(): void
  onConfirm(models: ModelDraft[]): void
}) {
  const selection = useDiscoverySelection(candidates, existingIds)
  const batchDisabled = disabled || selection.selectableVisible.length === 0

  return (
    <GlassForm surface="field" className="models-discovery-modal">
      <div className="models-discovery-toolbar">
        <SettingsInput
          clearable
          start={<Search size={14} className="models-search-icon" aria-hidden="true" />}
          aria-label="搜索发现的模型"
          placeholder="搜索模型名称或 ID"
          value={selection.search}
          onValueChange={selection.setSearch}
        />
        <div className="models-discovery-batch">
          <SettingsButton
            variant="subtle"
            disabled={batchDisabled}
            onClick={selection.selectAllVisible}
          >
            全选
          </SettingsButton>
          <SettingsButton
            variant="subtle"
            disabled={batchDisabled}
            onClick={selection.invertVisible}
          >
            反选
          </SettingsButton>
        </div>
      </div>

      <DiscoveryCandidateList
        totalCount={candidates.length}
        visible={selection.visible}
        existingIds={existingIds}
        selectedIds={selection.selectedIds}
        inputField={inputField}
        disabled={disabled}
        onToggle={selection.toggleOne}
      />

      <div className="models-modal-footer models-modal-footer--split">
        <span className="models-selection-summary">
          已选 <strong>{selection.selectedIds.size}</strong> 个模型
        </span>
        <div className="models-modal-footer__actions">
          <SettingsButton variant="subtle" onClick={onCancel}>
            取消
          </SettingsButton>
          <SettingsButton
            variant="primary"
            disabled={disabled || selection.selectedIds.size === 0}
            onClick={() => {
              const picked = candidates.filter(
                model => selection.selectedIds.has(model.id) && !existingIds.has(model.id),
              )
              onConfirm(picked)
            }}
          >
            添加所选模型
          </SettingsButton>
        </div>
      </div>
    </GlassForm>
  )
}

/** 展示远程探测模型列表的厚玻璃选择弹窗。 */
export function ModelDiscoveryModal({
  candidates,
  existingIds,
  inputField,
  disabled,
  onCancel,
  onConfirm,
}: ModelDiscoveryModalProps) {
  const count = candidates?.length ?? 0

  return (
    <Modal
      open={candidates !== null}
      centered
      destroyOnHidden
      width={560}
      footer={null}
      title={`选择要添加的模型（${count}）`}
      classNames={{
        container: 'mydsh-glass-dialog models-glass-modal',
        mask: 'mydsh-glass-mask',
      }}
      onCancel={onCancel}
    >
      {candidates !== null && (
        <DiscoveryDialogContent
          candidates={candidates}
          existingIds={existingIds}
          inputField={inputField}
          disabled={disabled}
          onCancel={onCancel}
          onConfirm={onConfirm}
        />
      )}
    </Modal>
  )
}
