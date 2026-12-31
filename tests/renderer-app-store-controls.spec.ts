/**
 * WorkspaceStore 消息提交、模型选择、权限预设与取消去重单元测试（运行在 Vitest Node 环境）：
 * 校验图片附件无路径提交、发送异常与切换会话隔离、等待回复收敛规则、模型目录合并与乐观推理等级切换、
 * 可路由门禁、权限目录流重置与序号保护，以及取消请求去重重试。
 */
import { describe, expect, it, vi } from 'vitest'

import { WorkspaceStore } from '../src/renderer/src/models/workspace/store.ts'
import {
  PERMISSION_CATALOG_FIXTURE,
  PERMISSION_PROJECTION_FIXTURE,
  SESSION_MODEL_CATALOG_FIXTURE,
  buildEmptyHistory,
  buildEventRecord,
  buildInitialSessions,
  createStoreHarness,
} from './helpers/app-store-fixture.ts'

async function promptEnabledHost(operation: string, payload: Record<string, unknown>) {
  if (operation === 'listSessions') return buildInitialSessions()
  if (operation === 'loadSessionPage') return buildEmptyHistory(payload.sessionId)
  if (operation === 'promptSession') return { accepted: true }
  throw new Error(`测试未处理 Host 操作：${operation}`)
}

describe('WorkspaceStore 消息提交、附件与等待收敛', () => {
  it('选择图片仅提交无路径公开字段并支持按快照清理，Host 拒收与切签竞态均妥善处理', async () => {
    const attachment = {
      name: '界面.png',
      mediaType: 'image/png' as const,
      base64: 'aW1hZ2U=',
      bytes: 5,
    }
    const harness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') return buildInitialSessions()
      if (operation === 'loadSessionPage') return buildEmptyHistory(payload.sessionId)
      if (operation === 'promptSession') return { accepted: true }
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    harness.bridge.attachments = {
      chooseImages: async () => [attachment],
      importImages: async () => [attachment],
    }
    const store = new WorkspaceStore(harness.bridge, harness.storage)
    try {
      await store.initialize()
      harness.hostCall.mockClear()

      await expect(store.chooseSessionAttachments()).resolves.toBe(true)
      const submittedAttachments = store.getSnapshot().sessionAttachments['甲-最近']
      await expect(store.sendMessage('  请检查项目  ')).resolves.toBe(true)

      expect(harness.hostCall).toHaveBeenCalledWith('promptSession', {
        sessionId: '甲-最近',
        mode: 'queue',
        content: [
          { type: 'text', text: '请检查项目' },
          { type: 'image', mediaType: 'image/png', data: 'aW1hZ2U=', name: '界面.png' },
        ],
        clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      })
      expect(store.getSnapshot()).toMatchObject({
        sendingMessage: false,
        awaitingResponseSessionIds: ['甲-最近'],
        error: null,
      })
      expect(submittedAttachments).toEqual([attachment])
      store.clearSessionAttachments('甲-最近', submittedAttachments)
      expect(store.getSnapshot().sessionAttachments['甲-最近']).toBeUndefined()
    } finally {
      store.dispose()
    }

    const rejectHarness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') return buildInitialSessions()
      if (operation === 'loadSessionPage') return buildEmptyHistory(payload.sessionId)
      if (operation === 'promptSession') throw new Error('Host 暂时无法接收消息')
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const rejectStore = new WorkspaceStore(rejectHarness.bridge, rejectHarness.storage)
    try {
      await rejectStore.initialize()
      await expect(rejectStore.sendMessage('继续')).resolves.toBe(false)
      expect(rejectStore.getSnapshot()).toMatchObject({
        sendingMessage: false,
        error: 'Host 暂时无法接收消息',
      })
    } finally {
      rejectStore.dispose()
    }

    const promptGate = Promise.withResolvers<unknown>()
    const switchHarness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') return buildInitialSessions()
      if (operation === 'loadSessionPage') return buildEmptyHistory(payload.sessionId)
      if (operation === 'promptSession') return promptGate.promise
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const switchStore = new WorkspaceStore(switchHarness.bridge, switchHarness.storage)
    try {
      await switchStore.initialize()
      const sending = switchStore.sendMessage('给甲会话的消息')
      await vi.waitFor(() => {
        expect(switchHarness.hostCall).toHaveBeenCalledWith(
          'promptSession',
          expect.objectContaining({ sessionId: '甲-最近' }),
        )
      })
      switchStore.selectSession('乙-会话')
      await vi.waitFor(() => {
        expect(switchStore.getSnapshot().history).toMatchObject({ sessionId: '乙-会话' })
      })
      promptGate.resolve({ accepted: true })
      await expect(sending).resolves.toBe(true)
      expect(switchStore.getSnapshot()).toMatchObject({
        selectedSessionId: '乙-会话',
        loadingHistory: false,
        history: { sessionId: '乙-会话' },
      })
    } finally {
      switchStore.dispose()
    }
  })

  it('等待状态维持至 Host 确认运行，状态帧未到达时仅按匹配新轮次 turn/end 收敛，取消请求去重可重试', async () => {
    const statusHarness = createStoreHarness(promptEnabledHost)
    const statusStore = new WorkspaceStore(statusHarness.bridge, statusHarness.storage)
    try {
      await statusStore.initialize()
      await expect(statusStore.sendMessage('开始处理')).resolves.toBe(true)
      expect(statusStore.getSnapshot().awaitingResponseSessionIds).toEqual(['甲-最近'])

      statusHarness.emitSessionFrame({
        type: 'session/event',
        sessionId: '甲-最近',
        event: buildEventRecord('turn/start', 100, 100, { turn: 1 }),
      })
      statusHarness.emitHostFrame({
        type: 'host/session-status',
        sessionId: '甲-最近',
        running: false,
      })
      statusHarness.emitSessionFrame({
        type: 'session/event',
        sessionId: '甲-最近',
        event: buildEventRecord('turn/end', 101, 101, { turn: 0 }),
      })
      expect(statusStore.getSnapshot().awaitingResponseSessionIds).toEqual(['甲-最近'])

      statusHarness.emitHostFrame({
        type: 'host/session-status',
        sessionId: '甲-最近',
        running: true,
      })
      expect(statusStore.getSnapshot().awaitingResponseSessionIds).toEqual([])
      expect(statusStore.selectedSession()?.running).toBe(true)

      statusHarness.emitHostFrame({
        type: 'host/session-status',
        sessionId: '甲-最近',
        running: false,
      })
      expect(statusStore.getSnapshot().awaitingResponseSessionIds).toEqual([])
      expect(statusStore.selectedSession()?.running).toBe(false)
    } finally {
      statusStore.dispose()
    }

    const fallbackHarness = createStoreHarness(promptEnabledHost)
    const fallbackStore = new WorkspaceStore(fallbackHarness.bridge, fallbackHarness.storage)
    try {
      await fallbackStore.initialize()
      await fallbackStore.sendMessage('开始处理')
      fallbackHarness.emitSessionFrame({
        type: 'session/event',
        sessionId: '甲-最近',
        event: buildEventRecord('turn/end', 100, 100, { turn: 1 }),
      })
      expect(fallbackStore.getSnapshot().awaitingResponseSessionIds).toEqual(['甲-最近'])

      fallbackHarness.emitSessionFrame({
        type: 'session/event',
        sessionId: '甲-最近',
        event: buildEventRecord('turn/start', 101, 101, { turn: 2 }),
      })
      fallbackHarness.emitSessionFrame({
        type: 'session/event',
        sessionId: '甲-最近',
        event: buildEventRecord('turn/end', 102, 102, { turn: 2 }),
      })
      expect(fallbackStore.getSnapshot().awaitingResponseSessionIds).toEqual([])
    } finally {
      fallbackStore.dispose()
    }

    const firstCancel = Promise.withResolvers<unknown>()
    let cancelAttempts = 0
    const cancelHarness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') return buildInitialSessions()
      if (operation === 'loadSessionPage') return buildEmptyHistory(payload.sessionId)
      if (operation === 'cancelSession') {
        cancelAttempts += 1
        return cancelAttempts === 1 ? firstCancel.promise : { accepted: true }
      }
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const cancelStore = new WorkspaceStore(cancelHarness.bridge, cancelHarness.storage)
    try {
      await cancelStore.initialize()
      const stopping = cancelStore.cancelSession()
      await cancelStore.cancelSession()
      expect(cancelAttempts).toBe(1)

      firstCancel.reject(new Error('停止请求未送达'))
      await stopping
      expect(cancelStore.getSnapshot().error).toBe('停止请求未送达')

      await cancelStore.cancelSession()
      expect(cancelAttempts).toBe(2)
      expect(cancelHarness.hostCall.mock.calls.some(([op]) => op === 'updateSessionQueue')).toBe(
        false,
      )
    } finally {
      cancelStore.dispose()
    }
  })
})

describe('WorkspaceStore 会话模型选择与权限预设控制', () => {
  it('合并模型目录与高序号投影，支持后台会话同步、乐观推理等级切换与失败回滚，并按 routable 门禁发送', async () => {
    const initialModelProjection = {
      asOfSeq: 4,
      values: {
        modelSelection: {
          lastUsed: null,
          next: { provider: '官方', model: 'flash', reasoningEffort: 'high' },
        },
      },
    }

    const mergeHarness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') return buildInitialSessions(initialModelProjection)
      if (operation === 'loadSessionPage') return buildEmptyHistory(payload.sessionId)
      if (operation === 'getSessionModels') return SESSION_MODEL_CATALOG_FIXTURE
      if (operation === 'selectSessionModel') {
        return {
          selected: {
            provider: payload.provider,
            model: payload.model,
            reasoningEffort: payload.reasoningEffort,
          },
        }
      }
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const mergeStore = new WorkspaceStore(mergeHarness.bridge, mergeHarness.storage)
    try {
      await mergeStore.initialize()
      await expect(mergeStore.loadSessionModels()).resolves.toBe(true)
      expect(mergeStore.getSnapshot().sessionModels).toEqual({
        ...SESSION_MODEL_CATALOG_FIXTURE,
        current: { provider: '官方', model: 'flash', reasoningEffort: 'high' },
        routable: true,
      })

      mergeHarness.emitSessionFrame({
        type: 'session/model-selection',
        sessionId: '甲-最近',
        seq: 6,
        value: { next: { provider: '官方', model: 'flash', reasoningEffort: 'max' } },
      })
      mergeHarness.emitSessionFrame({
        type: 'session/model-selection',
        sessionId: '甲-最近',
        seq: 5,
        value: { next: { provider: '官方', model: 'flash', reasoningEffort: 'high' } },
      })
      await mergeStore.refreshSessions()
      expect(mergeStore.getSnapshot().sessionModels?.current.reasoningEffort).toBe('max')

      mergeHarness.emitHostFrame({
        type: 'host/session-status',
        sessionId: '甲-最近',
        running: true,
      })
      await expect(
        mergeStore.selectSessionModel({
          provider: '官方',
          model: 'flash',
          reasoningEffort: 'high',
        }),
      ).resolves.toBe(true)
      expect(mergeHarness.hostCall).toHaveBeenCalledWith('selectSessionModel', {
        sessionId: '甲-最近',
        provider: '官方',
        model: 'flash',
        reasoningEffort: 'high',
      })

      mergeStore.selectSession('乙-会话')
      mergeHarness.emitSessionFrame({
        type: 'session/model-selection',
        sessionId: '甲-最近',
        seq: 7,
        value: { next: { provider: '官方', model: 'flash', reasoningEffort: 'max' } },
      })
      expect(mergeStore.sessionSnapshot('甲-最近').sessionModels?.current.reasoningEffort).toBe(
        'max',
      )
      mergeStore.selectSessionTab('甲-最近')
      await mergeStore.loadSessionModels()
      expect(mergeStore.getSnapshot().sessionModels?.current.reasoningEffort).toBe('max')
    } finally {
      mergeStore.dispose()
    }

    const pendingSelects: Array<PromiseWithResolvers<unknown>> = []
    const bgCatalogGate = Promise.withResolvers<unknown>()
    let catalogReads = 0
    const optHarness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') return buildInitialSessions(initialModelProjection)
      if (operation === 'loadSessionPage') return buildEmptyHistory(payload.sessionId)
      if (operation === 'getSessionModels') {
        catalogReads += 1
        if (catalogReads === 1) return SESSION_MODEL_CATALOG_FIXTURE
        return bgCatalogGate.promise
      }
      if (operation === 'selectSessionModel') {
        const handle = Promise.withResolvers<unknown>()
        pendingSelects.push(handle)
        return handle.promise
      }
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const optStore = new WorkspaceStore(optHarness.bridge, optHarness.storage)
    try {
      await optStore.initialize()
      await expect(optStore.loadSessionModels()).resolves.toBe(true)

      const firstSwitch = optStore.selectSessionModel({
        provider: '官方',
        model: 'flash',
        reasoningEffort: 'max',
      })
      expect(optStore.getSnapshot().selectingSessionModel).toBe(false)
      expect(optStore.getSnapshot().sessionModels?.current.reasoningEffort).toBe('max')

      optHarness.emitHostFrame({
        type: 'host/settings-updated',
        namespace: 'agent-default-model',
        revision: 1,
      })
      expect(optStore.getSnapshot().loadingSessionModels).toBe(false)

      const secondSwitch = optStore.selectSessionModel({
        provider: '官方',
        model: 'flash',
        reasoningEffort: 'high',
      })
      expect(optStore.getSnapshot().sessionModels?.current.reasoningEffort).toBe('high')
      bgCatalogGate.resolve(SESSION_MODEL_CATALOG_FIXTURE)
      await Promise.resolve()
      await Promise.resolve()
      expect(optStore.getSnapshot().sessionModels?.current.reasoningEffort).toBe('high')

      pendingSelects[0]?.resolve({
        selected: { provider: '官方', model: 'flash', reasoningEffort: 'max' },
      })
      await expect(firstSwitch).resolves.toBe(true)
      expect(optStore.getSnapshot().sessionModels?.current.reasoningEffort).toBe('high')

      pendingSelects[1]?.resolve({
        selected: { provider: '官方', model: 'flash', reasoningEffort: 'high' },
      })
      await expect(secondSwitch).resolves.toBe(true)

      const failingSwitch = optStore.selectSessionModel({
        provider: '官方',
        model: 'flash',
        reasoningEffort: 'max',
      })
      expect(optStore.getSnapshot().sessionModels?.current.reasoningEffort).toBe('max')
      pendingSelects[2]?.reject(new Error('档位切换失败'))
      await expect(failingSwitch).resolves.toBe(false)
      expect(optStore.getSnapshot().sessionModels?.current.reasoningEffort).toBe('high')
      expect(optStore.getSnapshot().sessionModelsError).toBe('档位切换失败')
    } finally {
      optStore.dispose()
    }

    const offCatalogProjection = {
      asOfSeq: 3,
      values: {
        modelSelection: {
          lastUsed: null,
          next: { provider: '仍可路由', model: '目录外模型' },
        },
      },
    }
    let routablePromptCalls = 0
    const routableHarness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') return buildInitialSessions(offCatalogProjection)
      if (operation === 'loadSessionPage') return buildEmptyHistory(payload.sessionId)
      if (operation === 'getSessionModels') {
        return {
          ...SESSION_MODEL_CATALOG_FIXTURE,
          routableProviders: ['官方', '仍可路由'],
          groups: [],
        }
      }
      if (operation === 'promptSession') {
        routablePromptCalls += 1
        return { accepted: true }
      }
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const routableStore = new WorkspaceStore(routableHarness.bridge, routableHarness.storage)
    try {
      await routableStore.initialize()
      await routableStore.loadSessionModels()
      await expect(routableStore.sendMessage('仍然允许发送')).resolves.toBe(true)
      expect(routablePromptCalls).toBe(1)
    } finally {
      routableStore.dispose()
    }

    const blockedHarness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') return buildInitialSessions(offCatalogProjection)
      if (operation === 'loadSessionPage') return buildEmptyHistory(payload.sessionId)
      if (operation === 'getSessionModels') return SESSION_MODEL_CATALOG_FIXTURE
      if (operation === 'promptSession') throw new Error('不可调用')
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const blockedStore = new WorkspaceStore(blockedHarness.bridge, blockedHarness.storage)
    try {
      await blockedStore.initialize()
      await blockedStore.loadSessionModels()
      await expect(blockedStore.sendMessage('不应发送')).resolves.toBe(false)
      expect(blockedHarness.hostCall).not.toHaveBeenCalledWith('promptSession', expect.anything())
    } finally {
      blockedStore.dispose()
    }
  })

  it('权限由目录与高序号投影合成，流重置与卸载隔离过期目录，业务报错不伪造成功', async () => {
    const permHarness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') return buildInitialSessions()
      if (operation === 'loadSessionPage') {
        return {
          ...buildEmptyHistory(payload.sessionId),
          projections: { asOfSeq: 2, values: { permissions: PERMISSION_PROJECTION_FIXTURE } },
        }
      }
      if (operation === 'listPermissionPresets') return PERMISSION_CATALOG_FIXTURE
      if (operation === 'selectPermissionPreset') {
        return {
          commandId: '命令-1',
          result: { kind: 'success', text: `preset ${String(payload.preset)}` },
        }
      }
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const permStore = new WorkspaceStore(permHarness.bridge, permHarness.storage)
    try {
      await permStore.initialize()
      expect(permStore.getSnapshot().sessionPermission).toBeNull()
      await expect(permStore.loadPermissionCatalog()).resolves.toBe(true)
      expect(permStore.getSnapshot().sessionPermission).toMatchObject({
        currentValue: 'workspace-write',
        options: [
          { value: 'workspace-write', selectable: true },
          { value: 'danger-full-access', selectable: true },
        ],
      })

      permHarness.emitHostFrame({
        type: 'host/session-status',
        sessionId: '甲-最近',
        running: true,
      })
      await expect(permStore.selectPermissionPreset('danger-full-access')).resolves.toBe(true)
      expect(permStore.getSnapshot().sessionPermission?.currentValue).toBe('workspace-write')

      permHarness.emitSessionFrame({
        type: 'session/permissions',
        sessionId: '甲-最近',
        seq: 4,
        value: { ...PERMISSION_PROJECTION_FIXTURE, currentValue: 'danger-full-access' },
      })
      expect(permStore.getSnapshot().sessionPermission?.currentValue).toBe('danger-full-access')

      permHarness.emitSessionFrame({
        type: 'session/permissions',
        sessionId: '甲-最近',
        seq: 6,
        value: { ...PERMISSION_PROJECTION_FIXTURE, currentValue: 'workspace-write' },
      })
      permHarness.emitSessionFrame({
        type: 'session/permissions',
        sessionId: '甲-最近',
        seq: 5,
        value: { ...PERMISSION_PROJECTION_FIXTURE, currentValue: 'danger-full-access' },
      })
      permHarness.emitSessionFrame({
        type: 'session/event',
        sessionId: '甲-最近',
        event: {
          type: 'permission/preset',
          seq: 5,
          time: 5,
          data: { preset: 'danger-full-access' },
        },
      })
      expect(permStore.getSnapshot().sessionPermission?.currentValue).toBe('workspace-write')

      permHarness.emitSessionFrame({
        type: 'session/event',
        sessionId: '甲-最近',
        event: { type: 'permission/preset', seq: 7, time: 7, data: { preset: 'read-only' } },
      })
      expect(permStore.getSnapshot().sessionPermission?.currentValue).toBe('read-only')

      const pendingSelect = permStore.selectPermissionPreset('danger-full-access')
      permStore.selectSession('乙-会话')
      permHarness.emitSessionFrame({
        type: 'session/permissions',
        sessionId: '甲-最近',
        seq: 8,
        value: { currentValue: 'danger-full-access' },
      })
      await expect(pendingSelect).resolves.toBe(true)
      expect(permStore.sessionSnapshot('甲-最近').sessionPermission?.currentValue).toBe(
        'danger-full-access',
      )
      permStore.selectSessionTab('甲-最近')
      expect(permStore.getSnapshot().sessionPermission?.currentValue).toBe('danger-full-access')
    } finally {
      permStore.dispose()
    }

    const catalogResolvers: Array<(value: unknown) => void> = []
    const resetHarness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') return buildInitialSessions()
      if (operation === 'loadSessionPage') {
        return {
          ...buildEmptyHistory(payload.sessionId),
          projections: { asOfSeq: 2, values: { permissions: PERMISSION_PROJECTION_FIXTURE } },
        }
      }
      if (operation === 'listPermissionPresets') {
        return new Promise(resolve => {
          catalogResolvers.push(resolve)
        })
      }
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const resetStore = new WorkspaceStore(resetHarness.bridge, resetHarness.storage)
    await resetStore.initialize()
    const staleCatalogLoad = resetStore.loadPermissionCatalog()
    resetHarness.emitSessionFrame({ type: 'session/stream-reset' })
    await resetStore.refreshSessions()
    resetHarness.emitSessionFrame({
      type: 'session/permissions',
      sessionId: '甲-最近',
      seq: 10,
      value: { currentValue: 'read-only' },
    })
    expect(catalogResolvers).toHaveLength(2)
    catalogResolvers[1]?.({ options: [{ value: 'read-only', name: 'read-only' }] })
    await vi.waitFor(() => {
      expect(resetStore.getSnapshot().sessionPermission?.currentValue).toBe('read-only')
    })
    catalogResolvers[0]?.(PERMISSION_CATALOG_FIXTURE)
    await expect(staleCatalogLoad).resolves.toBe(false)
    expect(resetStore.getSnapshot().permissionCatalog?.map(opt => opt.value)).toEqual(['read-only'])

    const lateLoad = resetStore.loadPermissionCatalog(true)
    resetStore.dispose()
    catalogResolvers[2]?.(PERMISSION_CATALOG_FIXTURE)
    await expect(lateLoad).resolves.toBe(false)
    expect(resetStore.getSnapshot().permissionCatalog).toBeNull()
    expect(resetStore.getSnapshot().sessionPermission).toBeNull()

    const errHarness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') return buildInitialSessions()
      if (operation === 'loadSessionPage') {
        return {
          ...buildEmptyHistory(payload.sessionId),
          projections: { asOfSeq: 2, values: { permissions: PERMISSION_PROJECTION_FIXTURE } },
        }
      }
      if (operation === 'listPermissionPresets') return PERMISSION_CATALOG_FIXTURE
      if (operation === 'selectPermissionPreset') {
        return { commandId: '命令-失败', result: { kind: 'error', text: '当前状态拒绝切换' } }
      }
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const errStore = new WorkspaceStore(errHarness.bridge, errHarness.storage)
    try {
      await errStore.initialize()
      await errStore.loadPermissionCatalog()
      await expect(errStore.selectPermissionPreset('danger-full-access')).resolves.toBe(false)
      expect(errStore.getSnapshot()).toMatchObject({
        error: '当前状态拒绝切换',
        switchingPermissionPreset: false,
        sessionPermission: { currentValue: 'workspace-write' },
      })
    } finally {
      errStore.dispose()
    }
  })
})
