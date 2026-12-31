/**
 * 渲染进程更新提示浮条与通用设置更新区块单元测试：验证检查、下载进度、取消、
 * 双平台安装入口、错误重试与稍后关闭交互。
 */
// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppUpdatesSettingsSection } from '../src/renderer/src/features/updates/AppUpdatesSettingsSection.tsx'
import { UpdateBanner } from '../src/renderer/src/features/updates/UpdateBanner.tsx'
import type { DesktopBridge, DesktopUpdateState } from '../src/renderer/src/platform/contracts.ts'
import { PRODUCT_UPDATE_REPOSITORY } from '../src/shared/product.ts'

function createUpdateState(overrides: Partial<DesktopUpdateState> = {}): DesktopUpdateState {
  return {
    currentVersion: '0.1.0-preview.7',
    platform: 'win32',
    supported: true,
    status: 'idle',
    available: null,
    progress: null,
    downloadedFileName: null,
    installerOpened: false,
    dismissedVersion: null,
    error: null,
    checkedAt: null,
    ...overrides,
  }
}

function setupBridge(initial: DesktopUpdateState) {
  let current = initial
  let listener: ((state: DesktopUpdateState) => void) | undefined
  const emit = (next: DesktopUpdateState) => {
    current = next
    act(() => {
      listener?.(next)
    })
  }
  const updates = {
    read: vi.fn(async () => current),
    check: vi.fn(async () => current),
    download: vi.fn(async () => current),
    cancelDownload: vi.fn(async () => current),
    install: vi.fn(async () => current),
    openExternal: vi.fn(async () => {}),
    dismiss: vi.fn(async () => {
      const next = { ...current, dismissedVersion: current.available?.version ?? null }
      emit(next)
      return next
    }),
    onChanged: vi.fn((cb: (state: DesktopUpdateState) => void) => {
      listener = cb
      return () => {
        listener = undefined
      }
    }),
  }
  window.dshDesktop = {
    version: 24,
    updates,
  } as unknown as DesktopBridge
  return { updates, emit }
}

const sampleAvailable = {
  version: '0.2.0',
  releaseNotes: '1. 支持应用内更新。\n2. 修复已知问题。',
  downloadUrl: `https://github.com/${PRODUCT_UPDATE_REPOSITORY}/releases/download/v0.2.0/mydsh-Windows-x64-0.2.0.exe`,
  assetName: 'mydsh-Windows-x64-0.2.0.exe',
  assetSize: 10 * 1024 * 1024,
  checksumUrl: `https://github.com/${PRODUCT_UPDATE_REPOSITORY}/releases/download/v0.2.0/SHA256SUMS.txt`,
}

afterEach(() => {
  cleanup()
  delete window.dshDesktop
  vi.restoreAllMocks()
})

describe('应用更新前端组件', () => {
  it('无可用更新时不渲染浮条，发现新版、下载与就绪时展示对应操作', async () => {
    const { updates, emit } = setupBridge(createUpdateState())
    render(<UpdateBanner />)

    await waitFor(() => expect(updates.read).toHaveBeenCalledOnce())
    expect(screen.queryByRole('status', { name: '应用更新' })).toBeNull()

    emit(createUpdateState({ status: 'available', available: sampleAvailable }))
    expect(await screen.findByText('发现新版本 v0.2.0')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /下载更新/u }))
    expect(updates.download).toHaveBeenCalledOnce()

    emit(
      createUpdateState({
        status: 'downloading',
        available: sampleAvailable,
        progress: { receivedBytes: 5 * 1024 * 1024, totalBytes: 10 * 1024 * 1024 },
      }),
    )
    expect(await screen.findByText('50%')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /^取\s*消$/u }))
    expect(updates.cancelDownload).toHaveBeenCalledOnce()

    emit(
      createUpdateState({
        status: 'ready',
        available: sampleAvailable,
        downloadedFileName: sampleAvailable.assetName,
      }),
    )
    fireEvent.click(await screen.findByRole('button', { name: /^立即安装$/u }))
    expect(updates.install).toHaveBeenCalledOnce()
  })

  it('macOS 就绪与打开安装包后展示引导文案，错误状态支持重试与浏览器下载', async () => {
    const { updates, emit } = setupBridge(
      createUpdateState({
        platform: 'darwin',
        status: 'ready',
        available: { ...sampleAvailable, assetName: 'mydsh-macOS-arm64-0.2.0.dmg' },
        downloadedFileName: 'mydsh-macOS-arm64-0.2.0.dmg',
        installerOpened: true,
      }),
    )
    render(<UpdateBanner />)

    expect(await screen.findByText('已打开 v0.2.0 安装包')).toBeTruthy()
    expect(screen.getByRole('button', { name: /^再次打开$/u })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /^关\s*闭$/u }))
    await waitFor(() => expect(screen.queryByRole('status', { name: '应用更新' })).toBeNull())

    emit(
      createUpdateState({
        platform: 'darwin',
        status: 'error',
        available: sampleAvailable,
        error: '校验失败',
      }),
    )
    expect(await screen.findByText('校验失败')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /^浏览器下载$/u }))
    expect(updates.openExternal).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: /^重\s*试$/u }))
    expect(updates.download).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: /^关\s*闭$/u }))
    await waitFor(() => expect(screen.queryByRole('status', { name: '应用更新' })).toBeNull())
  })

  it('通用设置更新区块展示当前版本、检查更新按钮与版本说明', async () => {
    const { updates, emit } = setupBridge(createUpdateState({ status: 'up-to-date' }))
    render(<AppUpdatesSettingsSection />)

    expect(await screen.findByText('当前版本 0.1.0-preview.7')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /检查更新/u }))
    expect(updates.check).toHaveBeenCalledOnce()

    emit(createUpdateState({ status: 'available', available: sampleAvailable }))
    expect(await screen.findByText(/1\. 支持应用内更新。/)).toBeTruthy()
    expect(screen.getByRole('button', { name: /下载更新/u })).toBeTruthy()
  })
})
