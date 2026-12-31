/**
 * AI 提交主进程控制器单元测试（运行在 Vitest Node 进程）：
 * 校验主进程对请求确认、白名单方法与深层批次字段的拦截，
 * 以及方案窗口归属、页面生命周期自动释放和迟到响应竞争处理；仅使用内存事件桩。
 */
import { EventEmitter } from 'node:events'
import type { BrowserWindow } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { createGitAiController } from '../src/main/runtime/git-ai-controller.ts'

type RemoteCall = Parameters<typeof createGitAiController>[0]['call']

const VALID_ANALYZE_PAYLOAD = {
  id: 'test',
  provider: 'test',
  model: 'test',
  confirmed: true,
  scope: { staged: true, working: true, untracked: true },
}

function createDeferred<T = unknown>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createControllerHarness(remoteImpl: RemoteCall = async () => ({})) {
  const hostWindow = Object.assign(new EventEmitter(), {
    webContents: new EventEmitter(),
  })
  const remoteCall = vi.fn(remoteImpl)
  const invoke = createGitAiController({
    window: hostWindow as unknown as BrowserWindow,
    call: remoteCall,
  })
  return { hostWindow, remoteCall, invoke }
}

describe('AI 提交主进程边界与方案生命周期', () => {
  it('拦截未确认、附加字段与未知方法，并阻止方案跨项目或跨窗口复用', async () => {
    const { invoke, remoteCall } = createControllerHarness()

    await expect(
      invoke('a', 'gitAiAnalyze', { ...VALID_ANALYZE_PAYLOAD, confirmed: false }),
    ).rejects.toThrow('确认')
    await expect(
      invoke('a', 'gitAiAnalyze', { ...VALID_ANALYZE_PAYLOAD, path: '../other' }),
    ).rejects.toThrow('字段')
    await expect(invoke('a', 'gitAiCommand', VALID_ANALYZE_PAYLOAD)).rejects.toThrow('方法')
    expect(remoteCall).not.toHaveBeenCalled()

    await invoke('a', 'gitAiAnalyze', VALID_ANALYZE_PAYLOAD)
    await expect(invoke('a', 'gitAiAnalyze', VALID_ANALYZE_PAYLOAD)).rejects.toThrow('已有')
    await expect(invoke('b', 'gitAiValidate', { id: 'test' })).rejects.toThrow('当前窗口')
    await expect(invoke('a', 'gitAiValidate', { id: 'other' })).rejects.toThrow('当前窗口')

    const anotherWindow = createControllerHarness()
    await expect(anotherWindow.invoke('a', 'gitAiValidate', { id: 'test' })).rejects.toThrow(
      '当前窗口',
    )
  })

  it.each(['did-navigate', 'render-process-gone', 'closed'] as const)(
    '页面或窗口触发 %s 事件时立即释放后台方案并丢弃迟到响应',
    async lifecycleEvent => {
      const pendingAnalyze = createDeferred()
      const { hostWindow, invoke, remoteCall } = createControllerHarness(async (_, operation) =>
        operation === 'gitAiAnalyze' ? pendingAnalyze.promise : {},
      )

      const analyzePromise = invoke('a', 'gitAiAnalyze', VALID_ANALYZE_PAYLOAD)
      if (lifecycleEvent === 'closed') {
        hostWindow.emit(lifecycleEvent)
      } else {
        hostWindow.webContents.emit(lifecycleEvent)
      }

      expect(remoteCall).toHaveBeenCalledWith('a', 'gitAiRelease', { id: 'test' })
      pendingAnalyze.resolve({ id: 'test' })

      await expect(analyzePromise).rejects.toThrow('结果已丢弃')
      await expect(invoke('a', 'gitAiValidate', { id: 'test' })).rejects.toThrow('当前窗口')
    },
  )

  it('在执行前校验深层批次结构，拒绝夹带未知补丁字段或重复变更标识', async () => {
    const { invoke, remoteCall } = createControllerHarness()
    await invoke('a', 'gitAiAnalyze', VALID_ANALYZE_PAYLOAD)

    const validChangeId = 'a'.repeat(64)
    const runExecute = (plan: unknown) =>
      invoke('a', 'gitAiExecute', { id: 'test', confirmed: true, wholeFileIds: [], plan })

    await expect(
      runExecute({
        batches: [{ message: '更新', itemIds: [validChangeId], patch: '未知补丁' }],
        deferred: [],
      }),
    ).rejects.toThrow()
    await expect(
      runExecute({
        batches: [{ message: '更新', itemIds: [validChangeId, validChangeId] }],
        deferred: [],
      }),
    ).rejects.toThrow()

    expect(remoteCall).toHaveBeenCalledTimes(1)
  })

  it('旧方案的迟到释放回包不会误清已经登记的新方案', async () => {
    const pendingAnalyze = createDeferred()
    const pendingRelease = createDeferred()
    const { invoke } = createControllerHarness(async (_, operation, input) => {
      if (operation === 'gitAiAnalyze' && input.id === 'test') {
        return pendingAnalyze.promise
      }
      if (operation === 'gitAiRelease') {
        return pendingRelease.promise
      }
      return {}
    })

    const firstAnalyze = invoke('a', 'gitAiAnalyze', VALID_ANALYZE_PAYLOAD)
    const releaseTask = invoke('a', 'gitAiRelease', { id: 'test' })
    pendingAnalyze.reject(new Error('已取消'))
    await expect(firstAnalyze).rejects.toThrow('已取消')

    await invoke('a', 'gitAiAnalyze', { ...VALID_ANALYZE_PAYLOAD, id: 'new-request' })
    pendingRelease.resolve({ released: true })
    await releaseTask

    await expect(invoke('a', 'gitAiValidate', { id: 'new-request' })).resolves.toEqual({})
  })

  it('分析失败后重复释放为空操作，且旧标识或跨项目释放不影响当前有效方案', async () => {
    const { invoke, remoteCall } = createControllerHarness(async (_, operation, input) => {
      if (operation === 'gitAiAnalyze' && input.id === 'test') {
        throw new Error('快照超过预算')
      }
      return {}
    })

    await expect(invoke('a', 'gitAiAnalyze', VALID_ANALYZE_PAYLOAD)).rejects.toThrow('快照超过预算')
    await expect(invoke('a', 'gitAiRelease', { id: 'test' })).resolves.toEqual({ released: true })
    expect(remoteCall).toHaveBeenCalledTimes(1)

    await invoke('a', 'gitAiAnalyze', { ...VALID_ANALYZE_PAYLOAD, id: 'new' })
    await expect(invoke('a', 'gitAiCancel', { id: 'test' })).resolves.toEqual({ released: true })
    await expect(invoke('other-project', 'gitAiRelease', { id: 'new' })).resolves.toEqual({
      released: true,
    })
    expect(remoteCall).toHaveBeenCalledTimes(2)
    await expect(invoke('a', 'gitAiValidate', { id: 'new' })).resolves.toEqual({})
  })
})
