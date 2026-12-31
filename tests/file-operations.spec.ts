/**
 * Windows 原子替换重试工具单测：验证异步、同步及 `@mydsh/acp` 副本在瞬态占用、上限与非瞬态错误下的退避行为。
 */
import { describe, expect, it, vi } from 'vitest'
import { renameWithRetry as renameAcpWithRetry } from '../packages/acp/client/src/file-rename.ts'
import {
  removeFileSyncBestEffort,
  renameSyncWithRetry,
  renameWithRetry,
} from '../src/runtime/filesystem/file-operations.ts'

describe('Windows 原子替换的占用恢复', () => {
  it('短暂占用只重试同一对路径，最终完成替换', async () => {
    const rename = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('暂时占用'), { code: 'EBUSY' }))
      .mockResolvedValue(undefined)
    const wait = vi.fn().mockResolvedValue(undefined)
    await renameWithRetry('临时文件', '原文件', { platform: 'win32', rename, wait })
    expect(rename.mock.calls).toEqual([
      ['临时文件', '原文件'],
      ['临时文件', '原文件'],
    ])
    expect(wait).toHaveBeenCalledWith(20)
  })

  it('持续占用有上限，非瞬态错误及其他平台立即返回错误', async () => {
    const failure = Object.assign(new Error('持续占用'), { code: 'EPERM' })
    const rename = vi.fn().mockRejectedValue(failure)
    const wait = vi.fn().mockResolvedValue(undefined)
    await expect(
      renameWithRetry('临时文件', '原文件', { platform: 'win32', rename, wait }),
    ).rejects.toBe(failure)
    expect(rename).toHaveBeenCalledTimes(9)
    rename.mockClear()
    await expect(
      renameWithRetry('临时文件', '原文件', { platform: 'darwin', rename, wait }),
    ).rejects.toBe(failure)
    expect(rename).toHaveBeenCalledOnce()
    rename.mockClear().mockRejectedValue(Object.assign(new Error('目标无效'), { code: 'ENOENT' }))
    await expect(
      renameWithRetry('临时文件', '原文件', { platform: 'win32', rename, wait }),
    ).rejects.toThrow('目标无效')
    expect(rename).toHaveBeenCalledOnce()
  })

  it('同步原子替换在 Windows 瞬态占用下按指数退避重试，并在上限或非瞬态错误时立即停止', () => {
    const move = vi
      .fn()
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('杀软扫描中'), { code: 'EPERM' })
      })
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('索引器占用'), { code: 'EBUSY' })
      })
      .mockImplementation(() => undefined)
    const sleep = vi.fn()
    renameSyncWithRetry('临时文件', '目标文件', { platform: 'win32', renameSync: move, sleep })
    expect(move).toHaveBeenCalledTimes(3)
    expect(sleep.mock.calls).toEqual([[20], [40]])

    const persistentError = Object.assign(new Error('持续占用'), { code: 'EACCES' })
    const alwaysFail = vi.fn(() => {
      throw persistentError
    })
    sleep.mockClear()
    expect(() =>
      renameSyncWithRetry('临时文件', '目标文件', {
        platform: 'win32',
        renameSync: alwaysFail,
        sleep,
      }),
    ).toThrow(persistentError)
    expect(alwaysFail).toHaveBeenCalledTimes(7)
    expect(sleep.mock.calls).toEqual([[20], [40], [80], [160], [200], [200]])

    alwaysFail.mockClear()
    sleep.mockClear()
    expect(() =>
      renameSyncWithRetry('临时文件', '目标文件', {
        platform: 'darwin',
        renameSync: alwaysFail,
        sleep,
      }),
    ).toThrow(persistentError)
    expect(alwaysFail).toHaveBeenCalledOnce()
    expect(sleep).not.toHaveBeenCalled()

    const enoent = Object.assign(new Error('源文件缺失'), { code: 'ENOENT' })
    const missing = vi.fn(() => {
      throw enoent
    })
    expect(() =>
      renameSyncWithRetry('临时文件', '目标文件', {
        platform: 'win32',
        renameSync: missing,
        sleep,
      }),
    ).toThrow(enoent)
    expect(missing).toHaveBeenCalledOnce()
    expect(sleep).not.toHaveBeenCalled()
  })

  it('ACP 独立包的原子替换重试副本遵循相同的 Windows 瞬态退避策略', async () => {
    const rename = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('短暂锁定'), { code: 'EPERM' }))
      .mockResolvedValue(undefined)
    const wait = vi.fn().mockResolvedValue(undefined)
    await renameAcpWithRetry('临时配置', '正式配置', { platform: 'win32', rename, wait })
    expect(rename).toHaveBeenCalledTimes(2)
    expect(wait).toHaveBeenCalledWith(20)
  })

  it('同步尽力删除临时文件在 Windows 瞬态占用下执行有界重试，并在 ENOENT 或耗尽时静默退出', () => {
    const removeSync = vi
      .fn()
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('杀软扫描中'), { code: 'EBUSY' })
      })
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('短暂权限占用'), { code: 'EPERM' })
      })
      .mockImplementation(() => undefined)
    const sleep = vi.fn()
    removeFileSyncBestEffort('临时文件', { platform: 'win32', removeSync, sleep })
    expect(removeSync).toHaveBeenCalledTimes(3)
    expect(sleep.mock.calls).toEqual([[20], [20]])

    const missing = vi.fn(() => {
      throw Object.assign(new Error('文件已不存在'), { code: 'ENOENT' })
    })
    sleep.mockClear()
    expect(() =>
      removeFileSyncBestEffort('缺失文件', { platform: 'win32', removeSync: missing, sleep }),
    ).not.toThrow()
    expect(missing).toHaveBeenCalledOnce()
    expect(sleep).not.toHaveBeenCalled()

    const alwaysLocked = vi.fn(() => {
      throw Object.assign(new Error('持续占用'), { code: 'EACCES' })
    })
    sleep.mockClear()
    expect(() =>
      removeFileSyncBestEffort('锁定文件', {
        platform: 'win32',
        removeSync: alwaysLocked,
        sleep,
        maxRetries: 3,
        retryDelayMs: 15,
      }),
    ).not.toThrow()
    expect(alwaysLocked).toHaveBeenCalledTimes(4)
    expect(sleep.mock.calls).toEqual([[15], [15], [15]])

    alwaysLocked.mockClear()
    sleep.mockClear()
    removeFileSyncBestEffort('非 Windows 文件', {
      platform: 'darwin',
      removeSync: alwaysLocked,
      sleep,
    })
    expect(alwaysLocked).toHaveBeenCalledOnce()
    expect(sleep).not.toHaveBeenCalled()
  })
})
