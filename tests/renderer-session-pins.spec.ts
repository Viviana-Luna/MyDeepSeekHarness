/**
 * 会话置顶持久化单元测试（运行在 Vitest Node 环境）：
 * 覆盖原生会话与按项目隔离的 ACP 置顶会话读写、非法数据容错、去重截断、迁移回收与活跃排序。
 * 仅操作内存存储替身，不访问真实 localStorage 或磁盘。
 */
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { normalizeProjectPath } from '../src/renderer/src/domain/project.ts'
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

type MemoryPinStorage = SessionPinStorage & {
  readonly getItem: Mock<SessionPinStorage['getItem']>
  readonly setItem: Mock<SessionPinStorage['setItem']>
}

function createMemoryPinStorage(
  seed: Record<string, string> = {},
  overrides: Partial<SessionPinStorage> = {},
): MemoryPinStorage {
  const entries = new Map<string, string>(Object.entries(seed))
  const getItem = vi.fn<SessionPinStorage['getItem']>(key => entries.get(key) ?? null)
  const setItem = vi.fn<SessionPinStorage['setItem']>((key, value) => {
    entries.set(key, value)
  })
  return {
    getItem,
    setItem,
    ...overrides,
  } as MemoryPinStorage
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('原生会话置顶持久化', () => {
  it('遇到空值、损坏 JSON、越界标识或存储读取异常时统一回退为空列表', () => {
    const oversizedId = 'a'.repeat(513)
    const malformedPayloads = [
      '',
      'not-json',
      '{}',
      '["a",1]',
      '[""]',
      JSON.stringify([oversizedId]),
    ]

    expect(readPinnedSessionIds(createMemoryPinStorage())).toEqual([])
    for (const raw of malformedPayloads) {
      const storage = createMemoryPinStorage({ [PINNED_SESSION_IDS_STORAGE_KEY]: raw })
      expect(readPinnedSessionIds(storage)).toEqual([])
    }

    const throwingStorage = createMemoryPinStorage(
      {},
      {
        getItem: vi.fn(() => {
          throw new Error('读取失败')
        }),
      },
    )
    expect(readPinnedSessionIds(throwingStorage)).toEqual([])
  })

  it('读取合法字符串数组时保持顺序去重并截断至上限 200 条', () => {
    const dedupStorage = createMemoryPinStorage({
      [PINNED_SESSION_IDS_STORAGE_KEY]: JSON.stringify(['会话-3', '会话-1', '会话-3', '会话-2']),
    })
    expect(readPinnedSessionIds(dedupStorage)).toEqual(['会话-3', '会话-1', '会话-2'])

    const overflowing = Array.from({ length: 205 }, (_, idx) => `会话-${String(idx + 1)}`)
    const cappedStorage = createMemoryPinStorage({
      [PINNED_SESSION_IDS_STORAGE_KEY]: JSON.stringify(overflowing),
    })
    const result = readPinnedSessionIds(cappedStorage)
    expect(result).toHaveLength(200)
    expect(result[0]).toBe('会话-1')
    expect(result[199]).toBe('会话-200')
  })

  it('持久化前清洗非法项与重复项，且 setItem 抛错时仍返回规范化结果', () => {
    const storage = createMemoryPinStorage()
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

    const failingStorage = createMemoryPinStorage(
      {},
      {
        setItem: vi.fn(() => {
          throw new Error('写入失败')
        }),
      },
    )
    expect(persistPinnedSessionIds(failingStorage, ['会话-1'])).toEqual(['会话-1'])
  })

  it('切换置顶时新项插至队首、已存在项移除、非法输入忽略', () => {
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

  it('按当前存活会话集合回收已失效置顶项，且保留原置顶次序与大列表匹配能力', () => {
    expect(
      reconcilePinnedSessionIds(
        ['会话-3', '会话-1', '会话-2', '会话-4'],
        ['会话-1', '会话-2', '会话-5'],
      ),
    ).toEqual(['会话-1', '会话-2'])

    expect(
      reconcilePinnedSessionIds(['会话-2', '会话-1', '会话-3'], ['会话-3', '会话-1', '会话-2']),
    ).toEqual(['会话-2', '会话-1', '会话-3'])

    const activePool = [
      ...Array.from({ length: 200 }, (_, idx) => `其他会话-${String(idx)}`),
      '目标会话',
    ]
    expect(reconcilePinnedSessionIds(['目标会话'], activePool)).toEqual(['目标会话'])
  })
})

describe('按项目隔离的 ACP 置顶会话持久化', () => {
  it('损坏数据自动回退空映射，支持项目隔离切换、键清理、临时键迁移与活跃时间倒序', () => {
    expect(readProjectPinnedAcpKeys(createMemoryPinStorage())).toEqual({})
    expect(
      readProjectPinnedAcpKeys(
        createMemoryPinStorage({ [PINNED_ACP_SESSIONS_STORAGE_KEY]: 'not-json' }),
      ),
    ).toEqual({})
    expect(
      readProjectPinnedAcpKeys(createMemoryPinStorage({ [PINNED_ACP_SESSIONS_STORAGE_KEY]: '[]' })),
    ).toEqual({})

    const storage = createMemoryPinStorage()
    let pinnedMap = toggleProjectPinnedAcpKey({}, 'proj-a', 'acp:antigravity:r-1')
    pinnedMap = toggleProjectPinnedAcpKey(pinnedMap, 'proj-a', 'acp:antigravity:r-2')
    pinnedMap = toggleProjectPinnedAcpKey(pinnedMap, 'proj-b', 'acp:antigravity:r-9')
    persistProjectPinnedAcpKeys(pinnedMap, storage)

    const reloaded = readProjectPinnedAcpKeys(storage)
    expect(reloaded).toEqual({
      'proj-a': ['acp:antigravity:r-2', 'acp:antigravity:r-1'],
      'proj-b': ['acp:antigravity:r-9'],
    })

    const afterUnpinA = toggleProjectPinnedAcpKey(reloaded, 'proj-a', 'acp:antigravity:r-2')
    expect(afterUnpinA).toEqual({
      'proj-a': ['acp:antigravity:r-1'],
      'proj-b': ['acp:antigravity:r-9'],
    })

    // 项目内最后一个 ACP 置顶键被移除后同步清理空项目键，防止脏键残留。
    const afterRemoveKey = removeProjectPinnedAcpKey(afterUnpinA, 'acp:antigravity:r-1')
    expect(afterRemoveKey).toEqual({ 'proj-b': ['acp:antigravity:r-9'] })

    const withLiveKey = toggleProjectPinnedAcpKey(
      { 'proj-a': ['acp:antigravity:r-2'] },
      'proj-a',
      'acp-live:local-1',
    )
    const migrated = migrateProjectPinnedAcpKey(
      withLiveKey,
      'acp-live:local-1',
      'acp:antigravity:r-1',
    )
    expect(migrated).toEqual({ 'proj-a': ['acp:antigravity:r-1', 'acp:antigravity:r-2'] })
    expect(removeProjectPinnedAcpProject(migrated, 'proj-a')).toEqual({})

    // Windows 路径大小写与斜杠风格应归一化为同一项目键，避免跨入口错配。
    expect(normalizeProjectPath('E:\\Projects\\MyApp\\')).toBe(
      normalizeProjectPath('e:/projects/myapp'),
    )

    const ordered = sortPinnedByActivity(
      [
        { key: 'native:s-1', updatedAt: 100 },
        { key: 'acp:antigravity:r-2', updatedAt: 500 },
        { key: 'native:s-2', updatedAt: 300 },
        { key: 'acp:antigravity:r-1', updatedAt: 300 },
      ],
      entry => entry.updatedAt,
      entry => entry.key,
    )
    expect(ordered.map(entry => entry.key)).toEqual([
      'acp:antigravity:r-2',
      'acp:antigravity:r-1',
      'native:s-2',
      'native:s-1',
    ])
  })
})
