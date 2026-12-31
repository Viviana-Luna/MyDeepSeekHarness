/**
 * AI 提交状态机的 React 绑定 Hook：运行在 renderer。
 * 按受信任项目标识隔离状态机实例并在项目切换或卸载时调用 dispose() 撤销后台快照。
 */
import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import type { SessionModels } from '../../domain/session-controls.ts'
import { getDesktopBridge } from '../../services/desktop.ts'
import { GitAiFlowController } from './git-ai-flow.ts'

/** 绑定 AI 提交流程 Hook 所需的项目上下文与回调参数。 */
export interface UseGitAiFlowOptions {
  readonly projectId: string | null
  readonly models: SessionModels | null
  openDiff(value: unknown): void
  refresh(): Promise<void>
}

/**
 * 为当前项目创建并订阅独立的 AI 提交状态机。
 * 项目标识在状态机创建时固定，避免项目切换后迟到的取消或释放请求发往新项目。
 */
export function useGitAiFlow(options: UseGitAiFlowOptions) {
  const { projectId } = options
  const latestOptionsRef = useRef(options)
  latestOptionsRef.current = options

  const controller = useMemo(() => {
    const scopedProjectId = projectId
    return new GitAiFlowController({
      get models() {
        return latestOptionsRef.current.models
      },
      set models(_value) {
        // 模型目录由外部最新快照通过 getter 提供，无需回写。
      },
      call: (operation, payload) => {
        if (scopedProjectId === null) return Promise.reject(new Error('请先选择项目'))
        return getDesktopBridge().projects!.call(operation, {
          ...payload,
          projectId: scopedProjectId,
        })
      },
      catalog: () => getDesktopBridge().host.call('listHostModels', {}),
      openDiff: value => {
        latestOptionsRef.current.openDiff(value)
      },
      refresh: () => latestOptionsRef.current.refresh(),
    })
  }, [projectId])

  const state = useSyncExternalStore(controller.subscribe, controller.snapshot)

  useEffect(() => {
    return () => {
      controller.dispose()
    }
  }, [controller])

  return useMemo(
    () => ({
      ...state,
      setPlan: controller.setPlan,
      setScope: controller.setScope,
      setModel: controller.setModel,
      setWholeFileIds: controller.setWholeFileIds,
      enter: controller.enter,
      release: controller.release,
      analyze: controller.analyze,
      execute: controller.execute,
      openFile: controller.openFile,
    }),
    [controller, state],
  )
}

/** 供左栏组件消费的 AI 提交状态与动作集合类型。 */
export type GitAiFlow = ReturnType<typeof useGitAiFlow>
