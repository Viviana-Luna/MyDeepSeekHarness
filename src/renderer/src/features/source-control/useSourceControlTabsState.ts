/**
 * 源代码管理已打开 Diff 标签的状态 Hook：运行在 renderer。
 * 独立维护已打开差异列表与当前激活差异，使高频 Git 摘要刷新不牵动顶栏工作标签重渲染；
 * 仅持有 React 状态与引用，无外部资源。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { resolveAdjacentItemAfterClose } from '../workspace-tabs/tab-order.ts'
import { diffKey, type SourceControlTabsState } from './source-control-refresh.ts'
import type { GitDiff } from './source-control-types.ts'

/** 差异标签状态 Hook 的外部回调依赖。 */
export interface UseSourceControlTabsOptions {
  readonly onActivateChangesView: () => void
  readonly onClearAllDiffs: () => void
}

/**
 * 管理已打开 Git 差异标签列表、选中切换、相邻焦点回退与一键清空逻辑。
 * 返回的 tabsValue 在已打开差异集合未实质变化时保持引用稳定。
 */
export function useSourceControlTabsState(options: UseSourceControlTabsOptions) {
  const { onActivateChangesView, onClearAllDiffs } = options
  const [selectedDiff, setSelectedDiff] = useState<GitDiff | null>(null)
  const [openedDiffs, setOpenedDiffs] = useState<readonly GitDiff[]>([])
  const selectedDiffRef = useRef<GitDiff | null>(selectedDiff)
  selectedDiffRef.current = selectedDiff

  useEffect(() => {
    if (selectedDiff === null) return
    const targetKey = diffKey(selectedDiff)
    setOpenedDiffs(current => [
      ...current.filter(item => diffKey(item) !== targetKey),
      selectedDiff,
    ])
  }, [selectedDiff])

  const selectDiff = useCallback(
    (id: string) => {
      const matched = openedDiffs.find(item => diffKey(item) === id)
      if (matched === undefined) return
      setSelectedDiff(matched)
      onActivateChangesView()
    },
    [onActivateChangesView, openedDiffs],
  )

  const closeDiff = useCallback(
    (id: string) => {
      const closedIndex = openedDiffs.findIndex(item => diffKey(item) === id)
      const adjacent = resolveAdjacentItemAfterClose(openedDiffs, closedIndex)
      setOpenedDiffs(openedDiffs.filter(item => diffKey(item) !== id))
      if (selectedDiff !== null && diffKey(selectedDiff) === id) {
        setSelectedDiff(adjacent ?? null)
      }
    },
    [openedDiffs, selectedDiff],
  )

  const closeDiffs = useCallback(() => {
    onClearAllDiffs()
    setOpenedDiffs([])
    setSelectedDiff(null)
  }, [onClearAllDiffs])

  const resetTabs = useCallback(() => {
    setOpenedDiffs([])
    setSelectedDiff(null)
  }, [])

  const tabsValue = useMemo<SourceControlTabsState>(
    () => ({ openedDiffs, selectedDiff, selectDiff, closeDiff, closeDiffs }),
    [closeDiff, closeDiffs, openedDiffs, selectDiff, selectedDiff],
  )

  return {
    openedDiffs,
    selectedDiff,
    selectedDiffRef,
    setOpenedDiffs,
    setSelectedDiff,
    selectDiff,
    closeDiff,
    closeDiffs,
    resetTabs,
    tabsValue,
  }
}
