/**
 * 桌面设置持久化失败与 Windows 占用重试测试：验证退避恢复、落盘失败不污染内存、
 * 清理临时与孤立背景文件，以及先落盘再删图的事务顺序。
 */
import { existsSync, mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DesktopSettingsStore,
  migrateLegacyDesktopSettings,
} from '../src/main/settings/desktop-settings.ts'

const temporaryDirectories: string[] = []

function temporaryDirectory(): string {
  const path = mkdtempSync(join(tmpdir(), 'dsh-desktop-settings-persist-'))
  temporaryDirectories.push(path)
  return path
}

function listTemporaryFiles(directory: string): string[] {
  if (!existsSync(directory)) return []
  return readdirSync(directory).filter(name => name.endsWith('.tmp'))
}

afterEach(() => {
  for (const path of temporaryDirectories.splice(0)) {
    rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

describe('桌面设置 Windows 占用重试与失败回滚', () => {
  it('标量更新与背景图写入遇到 Windows 瞬态 EPERM/EBUSY 时自动退避重试并成功落盘', () => {
    const root = temporaryDirectory()
    const sleep = vi.fn()
    let remainingFaults = 2
    const flakyRename: typeof renameSync = (source, destination) => {
      if (remainingFaults > 0) {
        remainingFaults -= 1
        throw Object.assign(new Error('杀毒软件短暂占用'), {
          code: remainingFaults === 1 ? 'EPERM' : 'EBUSY',
        })
      }
      renameSync(source, destination)
    }

    const store = new DesktopSettingsStore(root, {
      platform: 'win32',
      renameSync: flakyRename,
      sleep,
    })
    const updated = store.update({ accentColor: '#c45a84' })
    expect(updated.accentColor).toBe('#c45a84')
    expect(updated.revision).toBe(1)
    expect(sleep.mock.calls).toEqual([[20], [40]])

    remainingFaults = 1
    sleep.mockClear()
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d])
    const withBackground = store.setBackground('canvas', png)
    expect(withBackground.revision).toBe(2)
    expect(withBackground.backgrounds.canvas).toBe(
      `data:image/png;base64,${png.toString('base64')}`,
    )
    expect(sleep.mock.calls).toEqual([[20]])
    expect(listTemporaryFiles(root)).toEqual([])
    expect(listTemporaryFiles(join(root, 'backgrounds'))).toEqual([])
  })

  it('update 落盘持续失败时保留原内存态与 revision，清理临时文件且允许后续同值重试成功', () => {
    const root = temporaryDirectory()
    const sleep = vi.fn()
    let shouldFail = true
    const controlledRename: typeof renameSync = (source, destination) => {
      if (shouldFail) {
        throw Object.assign(new Error('目标文件被锁定'), { code: 'EPERM' })
      }
      renameSync(source, destination)
    }

    const store = new DesktopSettingsStore(root, {
      platform: 'win32',
      renameSync: controlledRename,
      sleep,
    })
    expect(() => store.update({ fontSize: 16 })).toThrow('目标文件被锁定')
    expect(store.read()).toMatchObject({ fontSize: 12, revision: 0 })
    expect(listTemporaryFiles(root)).toEqual([])

    // 解锁后提交完全相同的补丁不得被误判为 unchanged，必须真正写入磁盘。
    shouldFail = false
    const retried = store.update({ fontSize: 16 })
    expect(retried).toMatchObject({ fontSize: 16, revision: 1 })
    expect(new DesktopSettingsStore(root).read().fontSize).toBe(16)
  })

  it('setBackground 写设置 JSON 失败时清理全新孤立背景图并保持内存与磁盘一致', () => {
    const root = temporaryDirectory()
    const sleep = vi.fn()
    let failJsonRename = true
    const controlledRename: typeof renameSync = (source, destination) => {
      if (failJsonRename && String(destination).endsWith('desktop-settings.json')) {
        throw Object.assign(new Error('JSON 落盘受阻'), { code: 'EPERM' })
      }
      renameSync(source, destination)
    }

    const store = new DesktopSettingsStore(root, {
      platform: 'win32',
      renameSync: controlledRename,
      sleep,
    })
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xaa])
    expect(() => store.setBackground('sidebar', png)).toThrow('JSON 落盘受阻')
    expect(store.read()).toMatchObject({
      revision: 0,
      backgrounds: { sidebar: null },
    })
    expect(existsSync(join(root, 'backgrounds', 'sidebar.png'))).toBe(false)
    expect(listTemporaryFiles(root)).toEqual([])
    expect(listTemporaryFiles(join(root, 'backgrounds'))).toEqual([])

    failJsonRename = false
    const retried = store.setBackground('sidebar', png)
    expect(retried.revision).toBe(1)
    expect(retried.backgrounds.sidebar).toBe(`data:image/png;base64,${png.toString('base64')}`)
  })

  it('clearBackground 在设置 JSON 落盘失败时保留原背景图与内存索引，重试成功后再删图', () => {
    const root = temporaryDirectory()
    const sleep = vi.fn()
    let failJsonRename = false
    const controlledRename: typeof renameSync = (source, destination) => {
      if (failJsonRename && String(destination).endsWith('desktop-settings.json')) {
        throw Object.assign(new Error('JSON 落盘受阻'), { code: 'EBUSY' })
      }
      renameSync(source, destination)
    }

    const store = new DesktopSettingsStore(root, {
      platform: 'win32',
      renameSync: controlledRename,
      sleep,
    })
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xbb])
    store.setBackground('content', png)
    const imagePath = join(root, 'backgrounds', 'content.png')
    expect(existsSync(imagePath)).toBe(true)

    failJsonRename = true
    expect(() => store.clearBackground('content')).toThrow('JSON 落盘受阻')
    expect(existsSync(imagePath)).toBe(true)
    expect(store.read()).toMatchObject({
      revision: 1,
      backgrounds: { content: `data:image/png;base64,${png.toString('base64')}` },
    })

    failJsonRename = false
    const cleared = store.clearBackground('content')
    expect(cleared).toMatchObject({
      revision: 2,
      backgrounds: { content: null },
    })
    expect(existsSync(imagePath)).toBe(false)
  })

  it('旧版设置迁移遇到 Windows 瞬态占用时退避重试，失败时完整清理迁移临时文件', () => {
    const legacyRoot = temporaryDirectory()
    const legacyStore = new DesktopSettingsStore(legacyRoot)
    legacyStore.update({ accentColor: '#223344' })
    legacyStore.setBackground('sidebar', Buffer.from([0x89, 0x50, 0x4e, 0x47]))

    const targetRoot = temporaryDirectory()
    const sleep = vi.fn()
    let remainingFaults = 1
    const flakyRename: typeof renameSync = (source, destination) => {
      if (remainingFaults > 0) {
        remainingFaults -= 1
        throw Object.assign(new Error('迁移目标短暂占用'), { code: 'EACCES' })
      }
      renameSync(source, destination)
    }
    expect(
      migrateLegacyDesktopSettings(targetRoot, [legacyRoot], {
        platform: 'win32',
        renameSync: flakyRename,
        sleep,
      }),
    ).toBe(legacyRoot)
    expect(sleep.mock.calls).toEqual([[20]])
    expect(new DesktopSettingsStore(targetRoot).read().accentColor).toBe('#223344')

    const failedTarget = temporaryDirectory()
    expect(() =>
      migrateLegacyDesktopSettings(failedTarget, [legacyRoot], {
        platform: 'win32',
        renameSync: () => {
          throw Object.assign(new Error('迁移持续受阻'), { code: 'EPERM' })
        },
        sleep: vi.fn(),
        maxRetries: 1,
      }),
    ).toThrow('迁移持续受阻')
    expect(listTemporaryFiles(failedTarget)).toEqual([])
    expect(listTemporaryFiles(join(failedTarget, 'backgrounds'))).toEqual([])
  })
})
