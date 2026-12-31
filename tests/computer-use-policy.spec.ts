/**
 * Computer Use 坐标映射与安全策略单元测试（运行在 Vitest Node 进程）：
 * 覆盖 Retina/DPI 缩放与负坐标副屏映射、单窗口裁剪越界检测、敏感应用与自锁黑名单、
 * 用户鼠标抢夺检测、Z 序窗口命中、系统高危快捷键阻断与双端虚拟键码解析。
 * 本测试文件不持有外部资源。
 */
import { describe, expect, it, vi } from 'vitest'
import {
  assertPointInsideRect,
  assertSystemKeyComboAllowed,
  buildCaptureMapping,
  detectUserMouseOverride,
  findWindowAtPoint,
  intersectRect,
  isWindowBlocked,
  mapCapturePointToSystem,
} from '../src/main/automation/computer-use-policy.ts'
import {
  DEFAULT_BLOCKED_APPS,
  formatKillSwitchLabel,
  resolveKillSwitchShortcut,
} from '../src/shared/automation.ts'

vi.mock('electron', () => ({
  shell: { openExternal: vi.fn() },
}))

import { resolvePlatformKey } from '../src/main/automation/computer-use-native.ts'

describe('Computer Use 坐标归一与安全门禁', () => {
  it('在 Retina 主屏与负坐标副屏下准确换算逻辑坐标并拒绝越界输入', () => {
    const macMapping = buildCaptureMapping({
      captureId: 'cap_mac',
      displayId: 1,
      scope: 'display',
      displayBounds: { x: 0, y: 0, width: 1512, height: 982 },
      imageWidth: 1280,
      imageHeight: 831,
    })
    expect(mapCapturePointToSystem(macMapping, 640, 415.5)).toEqual({ x: 756, y: 491 })

    const leftDisplayMapping = buildCaptureMapping({
      captureId: 'cap_win_sec',
      displayId: 2,
      scope: 'display',
      displayBounds: { x: -1920, y: 100, width: 1280, height: 720 },
      imageWidth: 640,
      imageHeight: 360,
    })
    expect(mapCapturePointToSystem(leftDisplayMapping, 320, 180)).toEqual({ x: -1280, y: 460 })
    expect(() => mapCapturePointToSystem(leftDisplayMapping, 700, 100)).toThrow(
      'COORDINATE_OUT_OF_RANGE',
    )
  })

  it('单窗口模式按相交裁剪区映射坐标并在越出边界时抛错', () => {
    const clippedBounds = intersectRect(
      { x: 0, y: 0, width: 1440, height: 900 },
      { x: 200, y: 120, width: 800, height: 600 },
    )
    expect(clippedBounds).toEqual({ x: 200, y: 120, width: 800, height: 600 })

    const windowMapping = buildCaptureMapping({
      captureId: 'cap_win',
      displayId: 1,
      scope: 'window',
      displayBounds: { x: 0, y: 0, width: 1440, height: 900 },
      windowClipBounds: clippedBounds!,
      windowPid: 12345,
      windowAppName: 'TextEdit',
      imageWidth: 800,
      imageHeight: 600,
    })
    expect(mapCapturePointToSystem(windowMapping, 100, 50)).toEqual({ x: 300, y: 170 })
    expect(() => mapCapturePointToSystem(windowMapping, -1, 50)).toThrow('COORDINATE_OUT_OF_RANGE')
    expect(() => mapCapturePointToSystem(windowMapping, 801, 50)).toThrow('COORDINATE_OUT_OF_RANGE')
  })

  it('阻断自身进程、凭据管理与授权弹窗，准确检测鼠标漂移与窗口叠放命中', () => {
    expect(
      isWindowBlocked({
        window: { pid: 9999, appName: 'Electron', bundleId: 'com.mydsh.desktop', title: 'MyDSH' },
        blockedApps: DEFAULT_BLOCKED_APPS,
        selfPid: 9999,
      }).blocked,
    ).toBe(true)

    const sensitiveWindows = [
      {
        pid: 101,
        appName: 'Keychain Access',
        bundleId: 'com.apple.keychainaccess',
        title: '钥匙串访问',
      },
      { pid: 102, appName: '1Password', bundleId: 'com.1password.1password', title: '1Password' },
      { pid: 103, appName: 'SecurityAgent', bundleId: 'com.apple.SecurityAgent', title: '授权' },
      {
        pid: 104,
        appName: 'CredentialUIBroker.exe',
        bundleId: 'CredentialUIBroker.exe',
        title: 'Windows 安全',
      },
    ]
    for (const candidate of sensitiveWindows) {
      expect(
        isWindowBlocked({ window: candidate, blockedApps: DEFAULT_BLOCKED_APPS, selfPid: 9999 })
          .blocked,
      ).toBe(true)
    }

    expect(
      isWindowBlocked({
        window: { pid: 200, appName: 'Notes', bundleId: 'com.apple.Notes', title: '备忘录' },
        blockedApps: DEFAULT_BLOCKED_APPS,
        selfPid: 9999,
      }).blocked,
    ).toBe(false)

    expect(detectUserMouseOverride({ x: 100, y: 100 }, { x: 120, y: 110 })).toBe(false)
    expect(detectUserMouseOverride({ x: 100, y: 100 }, { x: 400, y: 100 })).toBe(true)

    const layeredWindows = [
      {
        windowId: 1,
        pid: 9999,
        appName: 'MyDSH',
        bundleId: 'com.mydsh.desktop',
        title: 'MyDSH',
        bounds: { x: 0, y: 0, width: 600, height: 600 },
        layer: 0,
        isFrontmost: true,
      },
      {
        windowId: 2,
        pid: 200,
        appName: 'Notes',
        bundleId: 'com.apple.Notes',
        title: '备忘录',
        bounds: { x: 200, y: 0, width: 800, height: 600 },
        layer: 0,
        isFrontmost: false,
      },
    ]
    expect(findWindowAtPoint(layeredWindows, 300, 300)?.windowId).toBe(1)
    expect(findWindowAtPoint(layeredWindows, 750, 300)?.windowId).toBe(2)
    expect(findWindowAtPoint(layeredWindows, 1300, 300)).toBeUndefined()
  })

  it('拦截高危系统组合键、解析跨平台虚拟键码并拒绝原型链键名与矩形越界', () => {
    const blockedCombos = [
      'Control+Alt+Delete',
      'Command+Option+Escape',
      'Command+Control+Q',
      'Meta+L',
      'Command+Shift+Escape',
      'Ctrl+Shift+Esc',
      'Control+Shift+F12',
    ]
    for (const combo of blockedCombos) {
      expect(() => assertSystemKeyComboAllowed(combo)).toThrow('SECURITY_BLOCK')
    }
    expect(() => assertSystemKeyComboAllowed('Command+C')).not.toThrow()
    expect(() => assertSystemKeyComboAllowed('Control+V')).not.toThrow()

    expect(resolveKillSwitchShortcut('darwin')).toBe('Command+Shift+Escape')
    expect(resolveKillSwitchShortcut('win32')).toBe('Control+Shift+F12')
    expect(formatKillSwitchLabel('Control+Shift+F12')).toBe('Ctrl+Shift+F12')

    expect(resolvePlatformKey('Command+V', [], 'darwin')).toEqual({ keyCode: 9, modifierMask: 4 })
    expect(resolvePlatformKey('Command++', [], 'darwin')).toEqual({ keyCode: 24, modifierMask: 12 })
    expect(resolvePlatformKey('+', [], 'win32')).toEqual({ keyCode: 0xbb, modifierMask: 8 })
    expect(resolvePlatformKey('Enter', [], 'darwin')).toEqual({ keyCode: 36, modifierMask: 0 })
    expect(resolvePlatformKey('Control+V', [], 'win32')).toEqual({ keyCode: 86, modifierMask: 2 })
    expect(resolvePlatformKey('Enter', [], 'win32')).toEqual({ keyCode: 0x0d, modifierMask: 0 })

    // 防止借助 Object.prototype 属性名绕过静态键码映射表。
    expect(() => resolvePlatformKey('constructor', [], 'darwin')).toThrow('暂不支持该按键名称')
    expect(() => resolvePlatformKey('__proto__', [], 'win32')).toThrow('暂不支持该按键名称')

    const rect = { x: 100, y: 100, width: 200, height: 100 }
    expect(() => assertPointInsideRect({ x: 150, y: 150 }, rect)).not.toThrow()
    expect(() => assertPointInsideRect({ x: 301, y: 150 }, rect)).toThrow('WINDOW_SCOPE_VIOLATION')
    expect(() => assertPointInsideRect({ x: 99, y: 150 }, rect)).toThrow('WINDOW_SCOPE_VIOLATION')
  })
})
