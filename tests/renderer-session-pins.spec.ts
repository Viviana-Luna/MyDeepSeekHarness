import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PINNED_ACP_SESSIONS_STORAGE_KEY,
  PINNED_SESSION_IDS_STORAGE_KEY,
  migrateProjectPinnedAcpKey,
  persistPinnedSessionIds,
  persistProjectPinnedAcpKeys,
  readPinnedSessionIds,
  readProjectPinnedAcpKeys,
  reconcilePinnedSessionIds,
  removeProjectPinnedAcpKey,
  removeProjectPinnedAcpProject,
  sortPinnedByActivity,
  togglePinnedSessionId,
  toggleProjectPinnedAcpKey,
  type SessionPinStorage,
} from '../src/renderer/src/domain/session-pins.ts'
import { normalizeProjectPath } from '../src/renderer/src/domain/project.ts'

function storageMock(
  values: Record<string, string> = {},
  overrides: Partial<SessionPinStorage> = {},
): SessionPinStorage & {
  readonly getItem: ReturnType<typeof vi.fn>
  readonly setItem: ReturnType<typeof vi.fn>
} {
  const map = new Map(Object.entries(values))
  const getItem = vi.fn((key: string) => map.get(key) ?? null)
  const setItem = vi.fn((key: string, value: string) => {
    map.set(key, value)
  })

  return {
    getItem,
    setItem,
    ...overrides,
  } as SessionPinStorage & {
    readonly getItem: ReturnType<typeof vi.fn>
    readonly setItem: ReturnType<typeof vi.fn>
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('会话置顶持久化', () => {
  it('首次读取、损坏 JSON、非法结构和读取异常都返回空数组', () => {
    expect(readPinnedSessionIds(storageMock())).toEqual([])
    expect(readPinnedSessionIds(storageMock({ [PINNED_SESSION_IDS_STORAGE_KEY]: '' }))).toEqual([])
    expect(
      readPinnedSessionIds(storageMock({ [PINNED_SESSION_IDS_STORAGE_KEY]: 'not-json' })),
    ).toEqual([])
    expect(readPinnedSessionIds(storageMock({ [PINNED_SESSION_IDS_STORAGE_KEY]: '{}' }))).toEqual(
      [],
    )
    expect(
      readPinnedSessionIds(storageMock({ [PINNED_SESSION_IDS_STORAGE_KEY]: '["a",1]' })),
    ).toEqual([])
    expect(readPinnedSessionIds(storageMock({ [PINNED_SESSION_IDS_STORAGE_KEY]: '[""]' }))).toEqual(
      [],
    )
    const tooLongSessionId = 'a'.repeat(513)
    expect(
      readPinnedSessionIds(
        storageMock({
          [PINNED_SESSION_IDS_STORAGE_KEY]: JSON.stringify([tooLongSessionId]),
        }),
      ),
    ).toEqual([])
    expect(
      readPinnedSessionIds(
        storageMock(
          {},
          {
            getItem: vi.fn(() => {
              throw new Error('读取失败')
            }),
            setItem: vi.fn(),
          },
        ),
      ),
    ).toEqual([])
  })

  it('只接受严格 JSON 字符串数组并在读取时规范化去重与截断', () => {
    const storage = storageMock({
      [PINNED_SESSION_IDS_STORAGE_KEY]: JSON.stringify(['会话-3', '会话-1', '会话-3', '会话-2']),
    })

    expect(readPinnedSessionIds(storage)).toEqual(['会话-3', '会话-1', '会话-2'])

    const manySessionIds = Array.from({ length: 205 }, (_, index) => '会话-' + String(index + 1))
    const largeStorage = storageMock({
      [PINNED_SESSION_IDS_STORAGE_KEY]: JSON.stringify(manySessionIds),
    })

    const readResult = readPinnedSessionIds(largeStorage)
    expect(readResult).toHaveLength(200)
    expect(readResult[0]).toBe('会话-1')
    expect(readResult[199]).toBe('会话-200')
  })

  it('写入前先规范化，并在 setItem 异常时静默返回规范化结果', () => {
    const storage = storageMock()
    const normalized = persistPinnedSessionIds(storage, [
      '会话-2',
      '会话-1',
      '会话-2',
      '',
      '会话-3',
    ])

    expect(normalized).toEqual(['会话-2', '会话-1', '会话-3'])
    expect(storage.setItem).toHaveBeenCalledWith(
      PINNED_SESSION_IDS_STORAGE_KEY,
      JSON.stringify(['会话-2', '会话-1', '会话-3']),
    )

    const failingStorage = storageMock(
      {},
      {
        setItem: vi.fn(() => {
          throw new Error('写入失败')
        }),
      },
    )
    expect(persistPinnedSessionIds(failingStorage, ['会话-1'])).toEqual(['会话-1'])
  })

  it('切换时将新置顶放到首位，已置顶则移除，非法输入保持当前状态', () => {
    expect(togglePinnedSessionId(['会话-2', '会话-1'], '会话-3')).toEqual([
      '会话-3',
      '会话-2',
      '会话-1',
    ])
    expect(togglePinnedSessionId(['会话-2', '会话-1'], '会话-1')).toEqual(['会话-2'])
    expect(togglePinnedSessionId(['会话-2', '会话-1'], '')).toEqual(['会话-2', '会话-1'])
    expect(togglePinnedSessionId(['会话-2', '会话-1'], 'a'.repeat(513))).toEqual([
      '会话-2',
      '会话-1',
    ])
  })

  it('回收时只保留当前存在的会话并维持既有置顶顺序', () => {
    expect(
      reconcilePinnedSessionIds(
        ['会话-3', '会话-1', '会话-2', '会话-4'],
        ['会话-1', '会话-2', '会话-5'],
      ),
    ).toEqual(['会话-1', '会话-2'])

    expect(
      reconcilePinnedSessionIds(['会话-2', '会话-1', '会话-3'], ['会话-3', '会话-1', '会话-2']),
    ).toEqual(['会话-2', '会话-1', '会话-3'])

    const moreThanTwoHundredSessions = [
      ...Array.from({ length: 200 }, (_, index) => `其他会话-${String(index)}`),
      '目标会话',
    ]
    expect(reconcilePinnedSessionIds(['目标会话'], moreThanTwoHundredSessions)).toEqual([
      '目标会话',
    ])
  })

  it('按项目隔离持久化 ACP 置顶会话，支持损坏恢复、切换、删除清理与按最近活跃时间倒序排列', () => {
    expect(readProjectPinnedAcpKeys(storageMock())).toEqual({})
    expect(
      readProjectPinnedAcpKeys(storageMock({ [PINNED_ACP_SESSIONS_STORAGE_KEY]: 'not-json' })),
    ).toEqual({})
    expect(
      readProjectPinnedAcpKeys(storageMock({ [PINNED_ACP_SESSIONS_STORAGE_KEY]: '[]' })),
    ).toEqual({})

    const storage = storageMock()
    let map = toggleProjectPinnedAcpKey({}, 'proj-a', 'acp:antigravity:r-1')
    map = toggleProjectPinnedAcpKey(map, 'proj-a', 'acp:antigravity:r-2')
    map = toggleProjectPinnedAcpKey(map, 'proj-b', 'acp:antigravity:r-9')
    persistProjectPinnedAcpKeys(map, storage)

    const reloaded = readProjectPinnedAcpKeys(storage)
    expect(reloaded).toEqual({
      'proj-a': ['acp:antigravity:r-2', 'acp:antigravity:r-1'],
      'proj-b': ['acp:antigravity:r-9'],
    })

    // 取消项目 A 中的置顶不影响项目 B。
    const unpinnedA = toggleProjectPinnedAcpKey(reloaded, 'proj-a', 'acp:antigravity:r-2')
    expect(unpinnedA).toEqual({
      'proj-a': ['acp:antigravity:r-1'],
      'proj-b': ['acp:antigravity:r-9'],
    })

    // 删除指定 ACP 置顶键时自动移除空项目条目。
    const cleaned = removeProjectPinnedAcpKey(unpinnedA, 'acp:antigravity:r-1')
    expect(cleaned).toEqual({ 'proj-b': ['acp:antigravity:r-9'] })

    // 临时活动态 ACP 置顶键可平滑迁移为稳定远端键并自动去重；删除项目时整组清理。
    const withTemp = toggleProjectPinnedAcpKey(
      { 'proj-a': ['acp:antigravity:r-2'] },
      'proj-a',
      'acp-live:local-1',
    )
    const migrated = migrateProjectPinnedAcpKey(withTemp, 'acp-live:local-1', 'acp:antigravity:r-1')
    expect(migrated).toEqual({ 'proj-a': ['acp:antigravity:r-1', 'acp:antigravity:r-2'] })
    expect(removeProjectPinnedAcpProject(migrated, 'proj-a')).toEqual({})

    // Windows 正反斜杠路径归一化一致，避免混用路径分隔符导致跨项目错配。
    expect(normalizeProjectPath('E:\\Projects\\MyApp\\')).toBe(
      normalizeProjectPath('e:/projects/myapp'),
    )

    // 置顶组严格按最近活跃时间倒序排序，同时间戳按稳定键保序。
    const sorted = sortPinnedByActivity(
      [
        { key: 'native:s-1', updatedAt: 100 },
        { key: 'acp:antigravity:r-2', updatedAt: 500 },
        { key: 'native:s-2', updatedAt: 300 },
        { key: 'acp:antigravity:r-1', updatedAt: 300 },
      ],
      item => item.updatedAt,
      item => item.key,
    )
    expect(sorted.map(item => item.key)).toEqual([
      'acp:antigravity:r-2',
      'acp:antigravity:r-1',
      'native:s-2',
      'native:s-1',
    ])
  })
})
