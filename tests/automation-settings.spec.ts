/**
 * 自动化配置与主进程急停总控单元测试（运行在 Vitest Node 进程）：
 * 验证自动化共享设置契约、原子写盘与 Windows 重试退避、损坏回退，
 * 以及主进程 AutomationSystem 的权限拦截、接管追踪与全局急停中止传播。
 * 每个用例在 afterEach 中清理临时配置目录。
 */
import { mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAutomationSettingsStore } from '../src/main/automation/automation-settings.ts'
import {
  createDefaultAutomationSettings,
  isLocalhostOrigin,
  normalizeAutomationSettings,
  normalizeOriginRule,
} from '../src/shared/automation.ts'

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  globalShortcut: { register: vi.fn(() => true), unregister: vi.fn() },
  screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }) },
  BrowserWindow: vi.fn(),
}))

import { createAutomationSystem } from '../src/main/automation/automation-system.ts'

const createdDirectories: string[] = []

afterEach(() => {
  for (const dir of createdDirectories.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function allocateSettingsFile(): string {
  const folder = mkdtempSync(join(tmpdir(), 'mydsh-automation-settings-'))
  createdDirectories.push(folder)
  return join(folder, 'automation.json')
}

function waitUntilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
}

describe('自动化设置契约与原子持久化', () => {
  it('默认全部关闭，正确规整来源规则并拦截非法协议、越界参数与未知键', () => {
    const initial = createDefaultAutomationSettings()
    expect(initial.embeddedBrowser.enabled).toBe(false)
    expect(initial.externalBrowser.enabled).toBe(false)
    expect(initial.computerUse.enabled).toBe(false)

    expect(normalizeOriginRule('https://Docs.Example.com/path?a=1')).toBe(
      'https://docs.example.com',
    )
    expect(isLocalhostOrigin('http://localhost:3000/app')).toBe(true)
    expect(isLocalhostOrigin('http://127.0.0.1:5173')).toBe(true)
    expect(isLocalhostOrigin('https://example.com')).toBe(false)

    expect(() => normalizeOriginRule('file:///etc/passwd')).toThrow('http:// 或 https://')
    expect(() => normalizeAutomationSettings({ externalBrowser: { attachPort: 80 } })).toThrow(
      '1024 至 65535',
    )
    expect(() => normalizeAutomationSettings({ computerUse: { maxImageLongEdge: 2560 } })).toThrow(
      '640 至 2048',
    )
    expect(() => normalizeAutomationSettings({ unknownSection: true })).toThrow('未知顶级字段')
  })

  it('原子落盘后可跨实例恢复，配置文件损坏时降级为全关闭并附带告警', () => {
    const settingsPath = allocateSettingsFile()
    const store = createAutomationSettingsStore(settingsPath)

    const saved = store.update({
      embeddedBrowser: { enabled: true, allowedOrigins: ['https://example.com/foo'] },
      externalBrowser: { mode: 'attached', attachPort: 9333 },
    })
    expect(saved.embeddedBrowser.enabled).toBe(true)
    expect(saved.embeddedBrowser.allowedOrigins).toEqual(['https://example.com'])
    expect(saved.externalBrowser.attachPort).toBe(9333)

    const restored = createAutomationSettingsStore(settingsPath).read()
    expect(restored.embeddedBrowser.enabled).toBe(true)
    expect(restored.externalBrowser.attachPort).toBe(9333)

    writeFileSync(settingsPath, '{corrupted json', 'utf8')
    const fallback = createAutomationSettingsStore(settingsPath).read()
    expect(fallback.embeddedBrowser.enabled).toBe(false)
    expect(fallback.warning).toContain('配置文件损坏')
  })

  it('Windows 文件锁冲突按退避重试，持续失败时回滚原状态并清理残留临时文件', () => {
    const settingsPath = allocateSettingsFile()
    const parentDir = join(settingsPath, '..')
    const sleepStub = vi.fn()
    let failPermanently = false
    let remainingTransientFaults = 2

    const flakyRename: typeof renameSync = (from, to) => {
      if (failPermanently) {
        throw Object.assign(new Error('自动化配置被锁定'), { code: 'EPERM' })
      }
      if (remainingTransientFaults > 0) {
        remainingTransientFaults -= 1
        throw Object.assign(new Error('杀软短暂扫盘'), { code: 'EBUSY' })
      }
      renameSync(from, to)
    }

    const store = createAutomationSettingsStore(settingsPath, {
      platform: 'win32',
      renameSync: flakyRename,
      sleep: sleepStub,
    })

    const saved = store.update({ computerUse: { enabled: true } })
    expect(saved.computerUse.enabled).toBe(true)
    expect(sleepStub.mock.calls).toEqual([[20], [40]])

    failPermanently = true
    sleepStub.mockClear()
    expect(() => store.update({ embeddedBrowser: { enabled: true } })).toThrow('自动化配置被锁定')
    expect(store.read().embeddedBrowser.enabled).toBe(false)
    expect(sleepStub).toHaveBeenCalledTimes(6)
    expect(readdirSync(parentDir).filter(file => file.endsWith('.tmp'))).toEqual([])
  })
})

describe('主进程自动化总控与急停信号传播', () => {
  it('未开启的驱动默认拦截，开启后追踪接管状态并在急停或关开关时立即中止任务', async () => {
    const system = createAutomationSystem({ settingsPath: allocateSettingsFile(), headless: true })
    const releaseInputs = vi.fn()
    const stopEmbedded = vi.fn(async () => {})
    const stopExternal = vi.fn(async () => {})

    try {
      await expect(
        system.handleRuntimeCall(
          'automation.browser.embedded.snapshot',
          {},
          new AbortController().signal,
        ),
      ).rejects.toThrow('PERMISSION_DENIED')

      system.updateSettings({ computerUse: { enabled: true } })
      let observedSignal: AbortSignal | undefined
      system.registerDrivers({
        releaseInputs,
        callComputerUse: (_action, _payload, signal) => {
          observedSignal = signal
          return waitUntilAborted(signal)
        },
      })

      const computerTask = system.handleRuntimeCall(
        'automation.computer.click',
        { sessionId: 's-1', targetLabel: 'Notes' },
        new AbortController().signal,
      )
      await vi.waitFor(() => expect(system.getTakeoverState().active).toBe(true))
      expect(system.getTakeoverState().targetLabel).toBe('Notes')
      expect(system.getTakeoverState().stepCount).toBe(1)

      await system.stopTakeover('触发急停测试')
      await expect(computerTask).rejects.toThrow('AUTOMATION_STOPPED')
      expect(observedSignal?.aborted).toBe(true)
      expect(releaseInputs).toHaveBeenCalledOnce()
      expect(system.getTakeoverState().active).toBe(false)

      system.registerDrivers({
        stopEmbedded,
        stopExternal,
        callEmbeddedBrowser: (_action, _payload, signal) => waitUntilAborted(signal),
      })
      system.updateSettings({
        embeddedBrowser: { enabled: true },
        externalBrowser: { enabled: true },
      })

      const embeddedTask = system.handleRuntimeCall(
        'automation.browser.embedded.snapshot',
        { sessionId: 's-2' },
        new AbortController().signal,
      )
      await vi.waitFor(() => expect(system.getTakeoverState().kind).toBe('embedded-browser'))

      system.updateSettings({ embeddedBrowser: { enabled: false } })
      await expect(embeddedTask).rejects.toThrow('AUTOMATION_STOPPED')
      expect(stopEmbedded).toHaveBeenCalledOnce()

      system.updateSettings({ externalBrowser: { enabled: false } })
      expect(stopExternal).toHaveBeenCalledOnce()
    } finally {
      await system.dispose()
    }
  })
})
