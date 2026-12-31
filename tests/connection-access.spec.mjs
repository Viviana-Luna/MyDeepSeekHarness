/**
 * 会话连接访问串行队列与执行租约单元测试（运行在 Vitest Node 进程）：
 * 验证连接串行队列在中间等待者取消后不破坏互斥顺序，以及连接租约视图深层冻结防篡改。
 * 每个用例在 afterEach 中统一释放创建的 Cordis 上下文。
 */
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { ConnectionAccess } from '../packages/connections/access/lib/index.js'

const activeContexts = []

afterEach(async () => {
  await Promise.all(activeContexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

function createGate() {
  let release
  const promise = new Promise(resolve => {
    release = resolve
  })
  return { promise, release }
}

async function mountConnectionAccess(agentsStub = {}) {
  const ctx = new Context()
  activeContexts.push(ctx)
  ctx.provide('agents', agentsStub)
  ctx.provide('sessions', {})
  ctx.provide('workspaceRegistry', { archivedSessionIds: [] })
  await ctx.plugin(ConnectionAccess).await()
  return ctx.mydshConnectionAccess
}

describe('ConnectionAccess 串行队列与租约不可变性', () => {
  it('取消排队中的请求不会让后续请求抢跑仍在运行的前驱任务', async () => {
    const access = await mountConnectionAccess()
    const timeline = []
    const holdFirst = createGate()
    const firstEntered = createGate()

    const firstTask = access.serializeForConnection('session', 'connection', async () => {
      timeline.push('first-start')
      firstEntered.release()
      await holdFirst.promise
      timeline.push('first-end')
    })
    await firstEntered.promise

    const abortSecond = new AbortController()
    const secondTask = access.serializeForConnection(
      'session',
      'connection',
      async () => {
        timeline.push('second-start')
      },
      abortSecond.signal,
    )
    await Promise.resolve()
    abortSecond.abort(new Error('取消等待'))
    await expect(secondTask).rejects.toThrow('取消等待')

    const thirdEntered = createGate()
    const thirdTask = access.serializeForConnection('session', 'connection', async () => {
      timeline.push('third-start')
      thirdEntered.release()
    })

    const raceOutcome = await Promise.race([
      thirdEntered.promise.then(() => 'started'),
      new Promise(resolve => setTimeout(() => resolve('waiting'), 20)),
    ])
    expect(raceOutcome).toBe('waiting')
    expect(timeline).toEqual(['first-start'])

    holdFirst.release()
    await Promise.all([firstTask, thirdTask])
    expect(timeline).toEqual(['first-start', 'first-end', 'third-start'])
  })

  it('签发租约后冻结视图、连接元数据与依赖数组，阻止外部原地修改', async () => {
    const ownerAgent = { id: 'session-freeze', session: { header: { origin: 'user' } } }
    const access = await mountConnectionAccess({
      get: id => (id === ownerAgent.id ? ownerAgent : undefined),
      isOwnedBy: () => false,
    })

    const lease = access.acquireLease(ownerAgent, {
      name: '测试连接',
      connection: { kind: 'database', id: 'db-1', revision: 1 },
      dependencies: [{ kind: 'ssh', id: 'ssh-1', revision: 1, fingerprint: 'SHA256:test' }],
      requireSessionConsent: false,
    })

    try {
      expect(Object.isFrozen(lease.view)).toBe(true)
      expect(Object.isFrozen(lease.view.connection)).toBe(true)
      expect(Object.isFrozen(lease.view.dependencies)).toBe(true)
      expect(Object.isFrozen(lease.view.dependencies[0])).toBe(true)
    } finally {
      access.releaseLease(lease)
    }
  })
})
