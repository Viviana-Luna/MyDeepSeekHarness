/**
 * 桌面共享快捷键注册表、规范化校验、冲突检测、跨平台显示及事件匹配单元测试。
 */
import { afterEach, describe, expect, it } from 'vitest'
import {
  SHORTCUT_ACTION_IDS,
  SHORTCUT_DEFINITIONS,
  SHORTCUT_GROUPS,
  defaultShortcutFor,
  findShortcutConflict,
  formatShortcutDisplay,
  isShortcutRecordingActive,
  keyboardEventToAccelerator,
  matchElectronInput,
  matchKeyboardEvent,
  normalizeShortcutAccelerator,
  parseShortcutOverrides,
  resolveBrowserPlatform,
  resolveShortcut,
  sameShortcutOverrides,
  shortcutPlatformSignature,
} from '../src/shared/shortcuts.ts'

afterEach(() => {
  if (typeof document !== 'undefined') {
    delete document.documentElement.dataset.recordingShortcut
  }
})

describe('desktop shortcuts registry', () => {
  it('覆盖全部快捷键命令与分组定义', () => {
    expect(SHORTCUT_DEFINITIONS.map(item => item.id)).toEqual([...SHORTCUT_ACTION_IDS])
    const groupIds = new Set(SHORTCUT_GROUPS.map(group => group.id))
    for (const definition of SHORTCUT_DEFINITIONS) {
      expect(groupIds.has(definition.group)).toBe(true)
    }
    expect(defaultShortcutFor('newSession', 'darwin')).toBe('CommandOrControl+T')
    expect(defaultShortcutFor('closeWindow', 'darwin')).toBe('CommandOrControl+Shift+W')
    expect(defaultShortcutFor('closeWindow', 'win32')).toBe('Alt+F4')
    expect(defaultShortcutFor('toggleFullscreen', 'darwin')).toBe('Control+Command+F')
    expect(defaultShortcutFor('toggleFullscreen', 'win32')).toBe('F11')
  })

  it('校验并规范化别名与特殊键，拒绝无主键、未知命令或缺少修饰键的字符键', () => {
    expect(normalizeShortcutAccelerator('cmdorctrl+shift+o')).toBe('CommandOrControl+Shift+O')
    expect(normalizeShortcutAccelerator('ctrl+meta+alt+f12')).toBe('Control+Alt+Command+F12')
    expect(normalizeShortcutAccelerator('CommandOrControl++')).toBe('CommandOrControl+Plus')
    expect(normalizeShortcutAccelerator('f5')).toBe('F5')
    expect(normalizeShortcutAccelerator(null)).toBeNull()
    expect(normalizeShortcutAccelerator('')).toBeUndefined()
    expect(normalizeShortcutAccelerator('Shift+K')).toBeUndefined()
    expect(normalizeShortcutAccelerator('K')).toBeUndefined()
    expect(normalizeShortcutAccelerator('CommandOrControl')).toBeUndefined()

    expect(
      parseShortcutOverrides({
        newSession: 'ctrl+n',
        closeWindow: null,
        sessionSearch: undefined,
        tabOverview: 'CommandOrControl+Shift+O',
      }),
    ).toEqual({
      newSession: 'Control+N',
      closeWindow: null,
    })
    expect((SHORTCUT_ACTION_IDS as readonly string[]).includes('tabOverview')).toBe(false)

    expect(() => parseShortcutOverrides('not-object')).toThrow('快捷键设置必须是键值对象')
    expect(() => parseShortcutOverrides({ unknownCommand: 'F2' })).toThrow(
      '快捷键设置不支持命令：unknownCommand',
    )
    expect(() => parseShortcutOverrides({ newSession: 'A' })).toThrow('快捷键组合无效')
  })

  it('支持覆写解析、等价判定与跨别名冲突检测', () => {
    const overrides = {
      newTerminal: 'Command+T',
      newBrowser: null,
    }
    expect(resolveShortcut('newTerminal', overrides, 'darwin')).toBe('Command+T')
    expect(resolveShortcut('newBrowser', overrides, 'darwin')).toBeNull()
    expect(sameShortcutOverrides(overrides, { newBrowser: null, newTerminal: 'Command+T' })).toBe(
      true,
    )
    expect(sameShortcutOverrides(overrides, { newTerminal: 'CommandOrControl+T' })).toBe(false)

    // macOS 下 Command+T 与默认的 CommandOrControl+T（newSession）签名一致，应判定冲突。
    expect(shortcutPlatformSignature('Command+T', 'darwin')).toBe('M:T')
    expect(findShortcutConflict('newTerminal', 'Command+T', undefined, 'darwin')?.id).toBe(
      'newSession',
    )
    // Windows 下 CommandOrControl 对应 Ctrl，而 Control+T 与 CommandOrControl+T 冲突，但 Alt+T 不冲突。
    expect(findShortcutConflict('newTerminal', 'Control+T', undefined, 'win32')?.id).toBe(
      'newSession',
    )
    expect(findShortcutConflict('newTerminal', 'Alt+T', undefined, 'win32')).toBeUndefined()
  })

  it('按平台格式化快捷键标签并准确匹配 DOM 与 Electron 输入事件', () => {
    expect(formatShortcutDisplay('CommandOrControl+Shift+O', 'darwin')).toBe('⇧⌘O')
    expect(formatShortcutDisplay('CommandOrControl+Shift+O', 'win32')).toBe('Ctrl+Shift+O')
    expect(formatShortcutDisplay('Control+Command+F', 'darwin')).toBe('⌃⌘F')
    expect(formatShortcutDisplay('CommandOrControl+Plus', 'win32')).toBe('Ctrl++')
    expect(formatShortcutDisplay(null, 'darwin')).toBe('')

    expect(
      matchKeyboardEvent(
        {
          key: 'k',
          code: 'KeyK',
          ctrlKey: false,
          metaKey: true,
          altKey: false,
          shiftKey: false,
          isComposing: false,
        },
        'CommandOrControl+K',
        'darwin',
      ),
    ).toBe(true)
    expect(
      matchKeyboardEvent(
        {
          key: 'k',
          code: 'KeyK',
          ctrlKey: true,
          metaKey: false,
          altKey: false,
          shiftKey: false,
          isComposing: true,
        },
        'CommandOrControl+K',
        'win32',
      ),
    ).toBe(false)

    expect(
      matchKeyboardEvent(
        {
          key: 'a',
          code: 'KeyQ',
          ctrlKey: true,
          metaKey: false,
          altKey: false,
          shiftKey: false,
          isComposing: false,
        },
        'Control+A',
        'win32',
      ),
    ).toBe(true)
    expect(
      matchKeyboardEvent(
        {
          key: '+',
          code: 'Equal',
          ctrlKey: true,
          metaKey: false,
          altKey: false,
          shiftKey: true,
          isComposing: false,
        },
        'Control+Shift+Plus',
        'win32',
      ),
    ).toBe(true)

    expect(
      matchElectronInput(
        {
          type: 'keyDown',
          key: 'F4',
          code: 'F4',
          control: false,
          meta: false,
          alt: true,
          shift: false,
          isAutoRepeat: false,
        },
        'Alt+F4',
        'win32',
      ),
    ).toBe(true)
    expect(
      matchElectronInput(
        {
          type: 'keyDown',
          key: 'F4',
          code: 'F4',
          control: false,
          meta: false,
          alt: true,
          shift: false,
          isAutoRepeat: true,
        },
        'Alt+F4',
        'win32',
      ),
    ).toBe(false)
    // US 键盘按 Ctrl+Shift+= 产出 key='+' 且 code='Equal'，应同时兼容 Control+Shift+Plus 与 Control+Shift+=。
    expect(
      matchKeyboardEvent(
        {
          key: '+',
          code: 'Equal',
          ctrlKey: true,
          metaKey: false,
          altKey: false,
          shiftKey: true,
          isComposing: false,
        },
        'Control+Shift+=',
        'win32',
      ),
    ).toBe(true)
  })

  it('从键盘录键事件生成规范 Accelerator 并反映录键标志态', () => {
    expect(
      keyboardEventToAccelerator(
        {
          key: 'Meta',
          code: 'MetaLeft',
          ctrlKey: false,
          metaKey: true,
          altKey: false,
          shiftKey: false,
        },
        'darwin',
      ),
    ).toBeNull()
    expect(
      keyboardEventToAccelerator(
        {
          key: '?',
          code: 'Slash',
          ctrlKey: false,
          metaKey: true,
          altKey: false,
          shiftKey: true,
        },
        'darwin',
      ),
    ).toBe('CommandOrControl+Shift+/')
    expect(
      keyboardEventToAccelerator(
        {
          key: 'F12',
          code: 'F12',
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
        },
        'win32',
      ),
    ).toBe('F12')

    if (typeof document !== 'undefined') {
      expect(isShortcutRecordingActive()).toBe(false)
      document.documentElement.dataset.recordingShortcut = 'true'
      expect(isShortcutRecordingActive()).toBe(true)

      const previousPlatform = document.documentElement.dataset.platform
      delete document.documentElement.dataset.platform
      expect(['darwin', 'win32', 'linux']).toContain(resolveBrowserPlatform())
      document.documentElement.dataset.platform = 'win32'
      expect(resolveBrowserPlatform()).toBe('win32')
      if (previousPlatform === undefined) delete document.documentElement.dataset.platform
      else document.documentElement.dataset.platform = previousPlatform
    }
  })
})
