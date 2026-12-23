/**
 * ACP 会话消息待发队列单元测试：验证串行 FIFO 执行、插队发送、行内编辑、移除以及手动停止后暂停保留队列项。
 */
import { describe, expect, it, vi } from 'vitest'
import {
  AcpPromptQueue,
  assertAcpQueueReadRequest,
} from '../packages/acp/client/src/prompt-queue.ts'
import { checkAcpArguments } from '../src/main/runtime/acp-arguments.ts'

function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('AcpPromptQueue', () => {
  it('空闲时立即执行，运行中入队按 FIFO 顺序自动续发', async () => {
    const firstTurn = deferred<void>()
    const secondTurn = deferred<void>()
    const executed: string[] = []
    const queueSnapshots: string[][] = []
    const queue = new AcpPromptQueue({
      isClosed: () => false,
      runSingleTurn: async text => {
        executed.push(text)
        if (text === '第一条') await firstTurn.promise
        if (text === '第二条') await secondTurn.promise
      },
      cancelActiveTurn: vi.fn(),
      emit: event => {
        if (event.type === 'queue-updated') {
          queueSnapshots.push(event.queue.map(item => item.text))
        }
      },
    })

    const firstDone = queue.submit('第一条')
    const secondDone = queue.submit('第二条')
    const thirdDone = queue.submit('第三条')
    expect(executed).toEqual(['第一条'])
    expect(queue.snapshot().map(item => item.text)).toEqual(['第二条', '第三条'])

    firstTurn.resolve()
    await firstDone
    await vi.waitFor(() => {
      expect(executed).toEqual(['第一条', '第二条'])
    })
    expect(queue.snapshot().map(item => item.text)).toEqual(['第三条'])

    secondTurn.resolve()
    await Promise.all([secondDone, thirdDone])
    expect(executed).toEqual(['第一条', '第二条', '第三条'])
    expect(queue.snapshot()).toEqual([])
    expect(queueSnapshots.at(-1)).toEqual([])
  })

  it('支持编辑、移除与插队发送，并在手动停止后暂停保留待发项', async () => {
    const firstTurn = deferred<void>()
    const steeredTurn = deferred<void>()
    const executed: string[] = []
    const cancelActiveTurn = vi.fn(() => {
      firstTurn.resolve()
    })
    const queue = new AcpPromptQueue({
      isClosed: () => false,
      runSingleTurn: async text => {
        executed.push(text)
        if (text === '主回合') await firstTurn.promise
        if (text === '插队消息') await steeredTurn.promise
      },
      cancelActiveTurn,
      emit: () => {},
    })

    const mainDone = queue.submit('主回合')
    const editDone = queue.submit('待编辑消息')
    const removeDone = queue.submit('待删除消息')
    const [editTarget, deleteTarget] = queue.snapshot()
    expect(editTarget?.text).toBe('待编辑消息')
    expect(deleteTarget?.text).toBe('待删除消息')

    expect(queue.update('edit', editTarget!.id, '修改后的消息')).toBe(true)
    expect(queue.update('remove', deleteTarget!.id)).toBe(true)
    await removeDone
    expect(queue.snapshot().map(item => item.text)).toEqual(['修改后的消息'])

    const steeredDone = queue.submit('插队消息', [], true)
    expect(cancelActiveTurn).toHaveBeenCalledTimes(1)
    await mainDone
    await vi.waitFor(() => {
      expect(executed).toEqual(['主回合', '插队消息'])
    })
    expect(queue.snapshot().map(item => item.text)).toEqual(['修改后的消息'])

    // 手动停止当前回合后，剩余队列保持暂停而不自动触发
    queue.cancel()
    steeredTurn.resolve()
    await steeredDone
    await new Promise(resolve => {
      setTimeout(resolve, 20)
    })
    expect(executed).toEqual(['主回合', '插队消息'])
    expect(queue.snapshot().map(item => item.text)).toEqual(['修改后的消息'])

    // 手动点击「立即发送」可从暂停队列中直接发送该条目
    expect(queue.update('steer', queue.snapshot()[0]!.id)).toBe(true)
    await editDone
    expect(executed).toEqual(['主回合', '插队消息', '修改后的消息'])
    expect(queue.snapshot()).toEqual([])
    queue.dispose()
  })

  it('带图片附件的排队条目在事件快照中仅保留计数，通过 readItem 按需取回完整载荷并受主进程参数校验保护', async () => {
    const firstTurn = deferred<void>()
    const queue = new AcpPromptQueue({
      isClosed: () => false,
      runSingleTurn: async () => {
        await firstTurn.promise
      },
      cancelActiveTurn: vi.fn(),
      emit: () => {},
    })

    const image = {
      name: 'screenshot.png',
      mediaType: 'image/png' as const,
      base64: 'iVBORw0KGgo=',
      bytes: 8,
    }
    const first = queue.submit('首轮执行中')
    const queuedWithImage = queue.submit('请看这张截图', [image])
    const snapshot = queue.snapshot()
    expect(snapshot).toHaveLength(1)
    expect(snapshot[0]).toMatchObject({
      text: '请看这张截图',
      imageCount: 1,
      editable: false,
    })
    expect('images' in snapshot[0]!).toBe(false)

    // 按需读取返回完整文本与图片附件且不移除条目。
    const itemId = snapshot[0]!.id
    expect(queue.readItem(itemId)).toEqual({
      id: itemId,
      text: '请看这张截图',
      images: [image],
    })
    expect(queue.readItem('00000000-0000-4000-8000-000000000000')).toBeNull()
    expect(queue.snapshot()).toHaveLength(1)

    const validSessionId = '11111111-1111-4111-8111-111111111111'
    expect(assertAcpQueueReadRequest({ sessionId: validSessionId, itemId })).toEqual({
      sessionId: validSessionId,
      itemId,
    })
    expect(() =>
      checkAcpArguments('readQueueItem', { request: { sessionId: validSessionId, itemId } }),
    ).not.toThrow()
    expect(() =>
      checkAcpArguments('readQueueItem', {
        request: { sessionId: 'bad-id', itemId },
      }),
    ).toThrow('ACP 会话标识无效')
    expect(() =>
      checkAcpArguments('readQueueItem', {
        request: { sessionId: validSessionId, itemId, extra: true },
      }),
    ).toThrow('ACP 队列读取字段不在允许范围内')

    expect(queue.update('remove', itemId)).toBe(true)
    expect(queue.readItem(itemId)).toBeNull()
    await queuedWithImage
    firstTurn.resolve()
    await first
    queue.dispose()
  })
})
