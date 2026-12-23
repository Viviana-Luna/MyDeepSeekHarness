/**
 * renderer 外观系统与外观设置页单元测试：覆盖默认 12px 派生变量、固定默认通透度/间隙/无背景图投影、
 * 历史字段兼容以及步进字号输入框、Ant Design Switch 与主题色交互。
 */
// @vitest-environment jsdom

import { Provider } from '@umijs/max'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DESKTOP_FONT_SIZE_RANGE, DESKTOP_ISLAND_GAP_RANGE } from '../src/shared/appearance.ts'
import { DESKTOP_WINDOW_CORNER_RADIUS } from '../src/shared/window.ts'
import {
  AppearanceSystem,
  FONT_PRESETS,
  accentContrastColor,
  applyAppearance,
} from '../src/renderer/src/features/appearance/appearance-system.tsx'
import { unbindRootCanvasImageUrl } from '../src/renderer/src/features/appearance/canvas-image-url.ts'
import { AppearanceSettings } from '../src/renderer/src/features/settings/AppearanceSettings.tsx'
import { useWorkspaceStore } from '../src/renderer/src/hooks/useWorkspace.ts'
import useWorkspaceModel from '../src/renderer/src/models/workspace.ts'
import type { WorkspaceStore } from '../src/renderer/src/models/workspace/store.ts'
import type {
  DesktopBridge,
  DesktopFontFamily,
  DesktopSettings,
} from '../src/renderer/src/platform/contracts.ts'

function settings(patch: Partial<DesktopSettings> = {}): DesktopSettings {
  return {
    version: 7,
    revision: 0,
    colorScheme: 'system',
    canvasColorScheme: 'follow-interface',
    fontFamily: 'system',
    fontSize: DESKTOP_FONT_SIZE_RANGE.default,
    editorFontSize: 13,
    editorLineHeight: 'standard',
    editorLigatures: false,
    islandGap: DESKTOP_ISLAND_GAP_RANGE.default,
    accentColor: '#4d6bfe',
    canvasTransparency: 0.32,
    contentScrimOpacity: 0.82,
    backgrounds: { canvas: null, sidebar: null, content: null },
    ...patch,
  }
}

function createAppearanceBridge(initial: DesktopSettings = settings()): {
  readonly bridge: DesktopBridge
  readonly updateMock: ReturnType<typeof vi.fn<DesktopBridge['settings']['update']>>
  readonly chooseBackgroundMock: ReturnType<
    typeof vi.fn<DesktopBridge['settings']['chooseBackground']>
  >
  readonly applyBackgroundMock: ReturnType<
    typeof vi.fn<DesktopBridge['settings']['applyBackground']>
  >
  readonly clearBackgroundMock: ReturnType<
    typeof vi.fn<DesktopBridge['settings']['clearBackground']>
  >
} {
  let current = initial
  const updateMock = vi.fn<DesktopBridge['settings']['update']>(async patch => {
    current = { ...current, ...patch, revision: current.revision + 1 }
    return current
  })
  const chooseBackgroundMock = vi.fn<DesktopBridge['settings']['chooseBackground']>(
    async () => null,
  )
  const applyBackgroundMock = vi.fn<DesktopBridge['settings']['applyBackground']>(
    async () => current,
  )
  const clearBackgroundMock = vi.fn<DesktopBridge['settings']['clearBackground']>(async layer => {
    current = {
      ...current,
      backgrounds: { ...current.backgrounds, [layer]: null },
      revision: current.revision + 1,
    }
    return current
  })
  const bridge: DesktopBridge = {
    version: 11,
    remote: {
      call: async () => {
        throw new Error('外观测试不调用扩展 Remote')
      },
      cancelCall: async () => {},
      follow: () => () => {},
    },
    setPluginBusyReasons: async () => {},
    getFrontendPlugins: async () => [],
    onFrontendPluginsChanged: () => () => undefined,
    host: {
      status: async () => ({ kind: 'unavailable', message: '外观测试不依赖运行核心' }),
      call: async operation => {
        if (operation === 'listSessions') return { items: [] }
        throw new Error(`外观测试未处理 Host 操作：${operation}`)
      },
      onStatusChanged: () => () => undefined,
      onSessionFrame: () => () => undefined,
      onHostFrame: () => () => undefined,
    },
    settings: {
      read: async () => current,
      update: updateMock,
      chooseBackground: chooseBackgroundMock,
      applyBackground: applyBackgroundMock,
      cancelBackground: async () => undefined,
      clearBackground: clearBackgroundMock,
      onChanged: () => () => undefined,
      onOpenRequested: () => () => undefined,
    },
  }
  return {
    bridge,
    updateMock,
    chooseBackgroundMock,
    applyBackgroundMock,
    clearBackgroundMock,
  }
}

async function renderAppearanceSettings(initial: DesktopSettings = settings()) {
  const mocked = createAppearanceBridge(initial)
  window.dshDesktop = mocked.bridge
  let capturedStore: WorkspaceStore | null = null
  function StoreCapture() {
    capturedStore = useWorkspaceStore()
    return null
  }
  render(
    <Provider models={{ workspace: useWorkspaceModel }}>
      <StoreCapture />
      <AppearanceSystem>
        <AppearanceSettings />
      </AppearanceSystem>
    </Provider>,
  )
  await screen.findByRole('spinbutton', { name: '界面字号' })
  if (capturedStore === null) throw new Error('测试未捕获 WorkspaceStore')
  return { ...mocked, store: capturedStore as WorkspaceStore }
}

beforeEach(() => {
  window.localStorage.clear()
  // jsdom 未实现原生的 Popover Top Layer，显式展开 [popover][data-open] 以便无障碍角色查询命中。
  const style = document.createElement('style')
  style.dataset.testPopover = 'true'
  style.textContent = '[popover][data-open]{display:block!important;}'
  document.head.appendChild(style)
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(prefers-reduced-motion: reduce)',
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
  }))
})

afterEach(() => {
  cleanup()
  document.head.querySelector('style[data-test-popover="true"]')?.remove()
  unbindRootCanvasImageUrl(document.documentElement)
  delete window.dshDesktop
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.documentElement.removeAttribute('data-theme-mode')
  document.documentElement.removeAttribute('data-color-scheme')
  document.documentElement.removeAttribute('data-canvas-color-scheme')
  document.documentElement.removeAttribute('data-canvas-preset')
  document.documentElement.removeAttribute('data-empty-conversation-position')
  document.documentElement.removeAttribute('data-custom-canvas')
  document.documentElement.removeAttribute('style')
})

describe('renderer 外观系统', () => {
  it('界面字号默认基线为 12px，并与 tokens.css 初始字号变量一致', () => {
    expect(DESKTOP_FONT_SIZE_RANGE).toEqual({ minimum: 11, maximum: 18, default: 12 })
    const stylesheet = readFileSync('src/renderer/src/styles/tokens.css', 'utf8')
    expect(stylesheet).toContain('--text-caption: 11px;')
    expect(stylesheet).toContain('--text-meta: 12px;')
    expect(stylesheet).toContain('--text-control: 12px;')
    expect(stylesheet).toContain('--text-body: 12px;')
    expect(stylesheet).toContain('--text-title: 13px;')
    expect(stylesheet).toContain('--text-brand: 14px;')
  })

  it('应用三个字体预设', () => {
    const fontFamilies = [
      'system',
      'humanist',
      'monospace',
    ] as const satisfies readonly DesktopFontFamily[]
    for (const fontFamily of fontFamilies) {
      applyAppearance(settings({ fontFamily }))
      expect(document.documentElement.style.getPropertyValue('--font-ui')).toBe(
        FONT_PRESETS[fontFamily].cssValue,
      )
    }
  })

  it('从正文字号派生完整界面字号变量', () => {
    applyAppearance(settings({ fontSize: 11 }))
    expect(document.documentElement.style.getPropertyValue('--text-caption')).toBe('11px')
    expect(document.documentElement.style.getPropertyValue('--text-meta')).toBe('12px')
    expect(document.documentElement.style.getPropertyValue('--text-control')).toBe('12px')
    expect(document.documentElement.style.getPropertyValue('--text-body')).toBe('11px')
    expect(document.documentElement.style.getPropertyValue('--text-title')).toBe('12px')
    expect(document.documentElement.style.getPropertyValue('--text-brand')).toBe('13px')

    applyAppearance(settings({ fontSize: 12 }))
    expect(document.documentElement.style.getPropertyValue('--text-caption')).toBe('11px')
    expect(document.documentElement.style.getPropertyValue('--text-meta')).toBe('12px')
    expect(document.documentElement.style.getPropertyValue('--text-control')).toBe('12px')
    expect(document.documentElement.style.getPropertyValue('--text-body')).toBe('12px')
    expect(document.documentElement.style.getPropertyValue('--text-title')).toBe('13px')
    expect(document.documentElement.style.getPropertyValue('--text-brand')).toBe('14px')

    applyAppearance(settings({ fontSize: 14 }))
    expect(document.documentElement.style.getPropertyValue('--text-caption')).toBe('11px')
    expect(document.documentElement.style.getPropertyValue('--text-meta')).toBe('12px')
    expect(document.documentElement.style.getPropertyValue('--text-control')).toBe('13px')
    expect(document.documentElement.style.getPropertyValue('--text-body')).toBe('14px')
    expect(document.documentElement.style.getPropertyValue('--text-title')).toBe('15px')
    expect(document.documentElement.style.getPropertyValue('--text-brand')).toBe('16px')

    applyAppearance(settings({ fontSize: 18 }))
    expect(document.documentElement.style.getPropertyValue('--text-caption')).toBe('15px')
    expect(document.documentElement.style.getPropertyValue('--text-brand')).toBe('20px')
  })

  it('清除旧版代码排版覆盖，代码区域使用内置样式', () => {
    const root = document.documentElement
    root.style.setProperty('--code-editor-font-size', '18px')
    root.style.setProperty('--code-editor-line-height', '1.7')
    root.style.setProperty('--code-editor-font-ligatures', 'normal')
    applyAppearance(
      settings({ editorFontSize: 18, editorLineHeight: 'relaxed', editorLigatures: true }),
    )
    expect(root.style.getPropertyValue('--code-editor-font-size')).toBe('')
    expect(root.style.getPropertyValue('--code-editor-line-height')).toBe('')
    expect(root.style.getPropertyValue('--code-editor-font-ligatures')).toBe('')
    expect(root.style.getPropertyValue('--text-body')).toBe('12px')

    applyAppearance(
      settings({ editorFontSize: 11, editorLineHeight: 'compact', editorLigatures: false }),
    )
    expect(root.style.getPropertyValue('--code-editor-font-size')).toBe('')
    expect(root.style.getPropertyValue('--code-editor-line-height')).toBe('')
    expect(root.style.getPropertyValue('--code-editor-font-ligatures')).toBe('')
  })

  it('浮岛间隙固定按官方默认值 8px 投影，忽略历史脏配置', () => {
    const expectedGap = `${String(DESKTOP_ISLAND_GAP_RANGE.default)}px`
    applyAppearance(settings({ islandGap: 5 }))
    expect(document.documentElement.style.getPropertyValue('--window-gap')).toBe(expectedGap)
    expect(document.documentElement.style.getPropertyValue('--window-edge')).toBe(expectedGap)

    applyAppearance(settings({ islandGap: 20 }))
    expect(document.documentElement.style.getPropertyValue('--window-gap')).toBe(expectedGap)
    expect(document.documentElement.style.getPropertyValue('--window-edge')).toBe(expectedGap)
  })

  it('浮岛圆角由窗口外角减去边距，且不会小于零', () => {
    const stylesheet = readFileSync('src/renderer/src/styles/tokens.css', 'utf8')
    expect(stylesheet).toContain(
      `--island-radius: max(0px, calc(var(--window-outer-radius, ${DESKTOP_WINDOW_CORNER_RADIUS}px) - var(--window-edge)));`,
    )
  })

  it('将空会话引导位置投影到根节点，缺省回退 center 并支持切换为 bottom', () => {
    const root = document.documentElement
    applyAppearance(settings())
    expect(root.dataset.emptyConversationPosition).toBe('center')

    applyAppearance(settings({ emptyConversationPosition: 'bottom' }))
    expect(root.dataset.emptyConversationPosition).toBe('bottom')

    applyAppearance(settings({ emptyConversationPosition: 'center' }))
    expect(root.dataset.emptyConversationPosition).toBe('center')
  })

  it('投影默认抽象肌理画布预设与自定义画布背景图，拒绝非法图片 URL 并忽略侧栏/内容背景图', () => {
    const root = document.documentElement
    applyAppearance(settings())
    expect(root.dataset.canvasPreset).toBe('contour')
    expect(root.dataset.customCanvas).toBe('false')
    expect(root.style.getPropertyValue('--canvas-image')).toBe('none')
    expect(root.style.getPropertyValue('--canvas-pattern-image')).toContain('data:image/svg+xml,')
    expect(root.style.getPropertyValue('--canvas-pattern-size')).toBe('480px 480px')

    applyAppearance(settings({ canvasPreset: 'clean' }))
    expect(root.dataset.canvasPreset).toBe('clean')
    expect(root.style.getPropertyValue('--canvas-pattern-image')).toBe('none')

    const createObjectUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValueOnce('blob:mydsh-test/canvas-1')
    const revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)

    applyAppearance(
      settings({
        accentColor: '#c45a84',
        canvasColorScheme: 'light',
        canvasTransparency: 1,
        contentScrimOpacity: 0.15,
        backgrounds: {
          canvas: 'data:image/png;base64,Y2FudmFz',
          sidebar: 'data:image/png;base64,c2lkZWJhcg==',
          content: 'data:image/png;base64,Y29udGVudA==',
        },
      }),
    )
    expect(root.dataset.themeMode).toBeUndefined()
    expect(root.dataset.canvasColorScheme).toBe('follow-interface')
    expect(root.dataset.customCanvas).toBe('true')
    expect(root.style.getPropertyValue('--accent')).toBe('#c45a84')
    expect(root.style.getPropertyValue('--accent-contrast')).toBe(accentContrastColor('#c45a84'))
    expect(root.style.getPropertyValue('--canvas-alpha')).toBe('0.68')
    expect(root.style.getPropertyValue('--canvas-layer-bg')).toBe('var(--canvas-bg)')
    expect(root.style.getPropertyValue('--scrim-alpha')).toBe('0.84')
    expect(root.style.getPropertyValue('--island-alpha')).toBe('')
    expect(root.style.getPropertyValue('--content-alpha')).toBe('')
    expect(root.style.getPropertyValue('--canvas-image')).toBe('url("blob:mydsh-test/canvas-1")')
    expect(createObjectUrlSpy).toHaveBeenCalledTimes(1)
    expect(root.style.getPropertyValue('--canvas-pattern-image')).toBe('none')
    expect(root.style.getPropertyValue('--sidebar-image')).toBe('none')
    expect(root.style.getPropertyValue('--content-image')).toBe('none')

    // 同一张背景重复应用时直接复用已创建的 Object URL，不重复分配也不误释放。
    applyAppearance(
      settings({
        backgrounds: { canvas: 'data:image/png;base64,Y2FudmFz', sidebar: null, content: null },
      }),
    )
    expect(createObjectUrlSpy).toHaveBeenCalledTimes(1)
    expect(revokeObjectUrlSpy).not.toHaveBeenCalled()

    applyAppearance(
      settings({
        colorScheme: 'light',
        canvasColorScheme: 'dark',
        canvasTransparency: 0,
        backgrounds: { canvas: 'javascript:alert(1)', sidebar: null, content: null },
      }),
    )
    expect(root.dataset.canvasColorScheme).toBe('follow-interface')
    expect(root.dataset.customCanvas).toBe('false')
    expect(root.style.getPropertyValue('--canvas-image')).toBe('none')
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith('blob:mydsh-test/canvas-1')
    expect(root.style.getPropertyValue('--canvas-layer-bg')).toBe('var(--canvas-bg)')
    expect(root.style.getPropertyValue('--canvas-alpha')).toBe('0.68')
  })

  it('超过 2 MiB 的大图 Data URL 会转为短 blob URL，切换或回退环境均正确处理', () => {
    const root = document.documentElement
    const hugeBase64 = 'AAAA'.repeat(600_000)
    const hugeDataUrl = `data:image/png;base64,${hugeBase64}`
    expect(hugeDataUrl.length).toBeGreaterThan(2 * 1024 * 1024)

    const createObjectUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValueOnce('blob:mydsh-test/huge-1')
      .mockReturnValueOnce('blob:mydsh-test/huge-2')
    const revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)

    applyAppearance(
      settings({ backgrounds: { canvas: hugeDataUrl, sidebar: null, content: null } }),
    )
    const appliedCssValue = root.style.getPropertyValue('--canvas-image')
    expect(appliedCssValue).toBe('url("blob:mydsh-test/huge-1")')
    expect(appliedCssValue.length).toBeLessThan(128)
    expect(root.dataset.customCanvas).toBe('true')

    applyAppearance(
      settings({
        backgrounds: { canvas: 'data:image/png;base64,bmV3aW1n', sidebar: null, content: null },
      }),
    )
    expect(root.style.getPropertyValue('--canvas-image')).toBe('url("blob:mydsh-test/huge-2")')
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith('blob:mydsh-test/huge-1')

    unbindRootCanvasImageUrl(root)
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith('blob:mydsh-test/huge-2')
    expect(createObjectUrlSpy).toHaveBeenCalledTimes(2)

    // 运行环境缺少 URL.createObjectURL 时安全回退为原 Data URL。
    createObjectUrlSpy.mockRestore()
    const originalCreate = URL.createObjectURL
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: undefined })
    try {
      applyAppearance(
        settings({
          backgrounds: {
            canvas: 'data:image/png;base64,ZmFsbGJhY2s=',
            sidebar: null,
            content: null,
          },
        }),
      )
      expect(root.style.getPropertyValue('--canvas-image')).toBe(
        'url("data:image/png;base64,ZmFsbGJhY2s=")',
      )
    } finally {
      Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: originalCreate })
    }
  })

  it('分别应用跟随系统、浅色和深色配色', () => {
    const root = document.documentElement

    applyAppearance(settings({ colorScheme: 'system' }))
    expect(root.dataset.colorScheme).toBe('system')
    expect(root.style.colorScheme).toBe('dark light')

    applyAppearance(settings({ colorScheme: 'light' }))
    expect(root.dataset.colorScheme).toBe('light')
    expect(root.style.colorScheme).toBe('light')

    applyAppearance(settings({ colorScheme: 'dark' }))
    expect(root.dataset.colorScheme).toBe('dark')
    expect(root.style.colorScheme).toBe('dark')
  })

  it('为任意主题色选择对比度更高的按钮前景', () => {
    expect(accentContrastColor('#ffffff')).toBe('#000000')
    expect(accentContrastColor('#000000')).toBe('#ffffff')
    for (const accentColor of ['#4d6bfe', '#2d8dbd', '#2f9d77', '#d97745', '#c45a84', '#8069d4']) {
      applyAppearance(settings({ accentColor }))
      expect(document.documentElement.style.getPropertyValue('--accent-contrast')).toBe(
        accentContrastColor(accentColor),
      )
    }
  })
})

describe('AppearanceSettings 外观设置页', () => {
  it('呈现画布预设、自定义图片上传、字号步进器与主题色，且不再使用 range 滑块', async () => {
    await renderAppearanceSettings()
    expect(screen.queryAllByRole('slider')).toHaveLength(0)
    expect(screen.queryByText('背景与可读性')).toBeNull()
    expect(screen.queryByText('浮岛间隙')).toBeNull()
    expect(screen.queryByText('画布配色')).toBeNull()
    expect(screen.queryByText('画布透明度')).toBeNull()
    expect(screen.queryByText('内容可读性遮罩')).toBeNull()
    expect(screen.getByRole('radiogroup', { name: '画布样式预设' })).toBeTruthy()
    expect(screen.getByRole('radio', { name: '极简等高线' }).getAttribute('aria-checked')).toBe(
      'true',
    )
    expect(screen.getByRole('button', { name: '上传图片…' })).toBeTruthy()
    expect(screen.getByRole('combobox', { name: '空会话引导位置' })).toBeTruthy()
    expect(screen.getByRole('spinbutton', { name: '界面字号' })).toBeTruthy()
    expect(screen.queryByRole('switch', { name: '缩放胶囊常驻' })).toBeNull()
    expect(screen.getByRole('radiogroup', { name: '主题色' })).toBeTruthy()
    expect(screen.getByText('#4D6BFE')).toBeTruthy()
  })

  it('画布背景支持切换内置预设、上传自定义图片及清除回退', async () => {
    const { updateMock, chooseBackgroundMock, clearBackgroundMock } =
      await renderAppearanceSettings(
        settings({
          canvasPreset: 'contour',
          backgrounds: {
            canvas: 'data:image/png;base64,Y2FudmFz',
            sidebar: null,
            content: null,
          },
        }),
      )

    expect(screen.getByLabelText('当前自定义画布预览')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '更换图片…' }))
    await waitFor(() => {
      expect(chooseBackgroundMock).toHaveBeenCalledWith(
        expect.objectContaining({ layer: 'canvas' }),
      )
    })

    fireEvent.click(screen.getByRole('radio', { name: '冷雾波纹' }))
    await waitFor(() => {
      expect(clearBackgroundMock).toHaveBeenCalledWith('canvas')
      expect(updateMock).toHaveBeenLastCalledWith({ canvasPreset: 'mist' })
    })
  })

  it('上传背景图失败时在外观设置页直接呈现明确错误提示，且不误报无关工作台全局错误', async () => {
    const { store, chooseBackgroundMock } = await renderAppearanceSettings()
    await act(async () => {
      ;(store as unknown as { set: (patch: { error: string }) => void }).set({
        error: '无关的会话加载失败',
      })
    })
    expect(screen.queryByText('外观设置操作未完成')).toBeNull()
    expect(screen.queryByText('无关的会话加载失败')).toBeNull()

    chooseBackgroundMock.mockRejectedValueOnce(new Error('无法解码所选背景图片'))

    fireEvent.click(screen.getByRole('button', { name: '上传图片…' }))
    expect(await screen.findByText('外观设置操作未完成')).toBeTruthy()
    expect(screen.getByText('无法解码所选背景图片')).toBeTruthy()
  })

  it('步进字号输入框支持按钮加减、直接键入、键盘调节、越界夹紧与非法回退', async () => {
    const { updateMock } = await renderAppearanceSettings(settings({ fontSize: 12 }))
    const input = screen.getByRole<HTMLInputElement>('spinbutton', { name: '界面字号' })
    const decrease = screen.getByRole<HTMLButtonElement>('button', { name: '减小界面字号' })
    const increase = screen.getByRole<HTMLButtonElement>('button', { name: '增大界面字号' })

    expect(input.value).toBe('12')
    expect(decrease.disabled).toBe(false)
    expect(increase.disabled).toBe(false)

    // 减到下界 11 后减号按钮禁用。
    fireEvent.click(decrease)
    await waitFor(() => {
      expect(updateMock).toHaveBeenLastCalledWith({ fontSize: 11 })
      expect(input.value).toBe('11')
      expect(decrease.disabled).toBe(true)
    })

    // 键入超大值并回车自动夹紧到上界 18，加号按钮禁用。
    fireEvent.change(input, { target: { value: '28' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => {
      expect(updateMock).toHaveBeenLastCalledWith({ fontSize: 18 })
      expect(input.value).toBe('18')
      expect(increase.disabled).toBe(true)
    })
    const callsAfterEnter = updateMock.mock.calls.length
    fireEvent.blur(input)
    expect(updateMock).toHaveBeenCalledTimes(callsAfterEnter)

    // 键入小于下界的值并失焦自动夹紧到 11。
    fireEvent.change(input, { target: { value: '4' } })
    fireEvent.blur(input)
    await waitFor(() => {
      expect(updateMock).toHaveBeenLastCalledWith({ fontSize: 11 })
      expect(input.value).toBe('11')
    })

    // 键入非法字符后失焦安全恢复当前值，不发送更新。
    const callsBeforeInvalid = updateMock.mock.calls.length
    fireEvent.change(input, { target: { value: 'abc' } })
    fireEvent.blur(input)
    expect(input.value).toBe('11')
    expect(updateMock).toHaveBeenCalledTimes(callsBeforeInvalid)

    // 上下方向键即时步进，Escape 撤销未提交草稿。
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    await waitFor(() => {
      expect(updateMock).toHaveBeenLastCalledWith({ fontSize: 12 })
      expect(input.value).toBe('12')
    })
    fireEvent.change(input, { target: { value: '16' } })
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(input.value).toBe('12')
    fireEvent.keyDown(input, { key: 'End' })
    await waitFor(() => {
      expect(updateMock).toHaveBeenLastCalledWith({ fontSize: 18 })
      expect(input.value).toBe('18')
    })
    fireEvent.keyDown(input, { key: 'Home' })
    await waitFor(() => {
      expect(updateMock).toHaveBeenLastCalledWith({ fontSize: 11 })
      expect(input.value).toBe('11')
    })
  })

  it('移除缩放胶囊常驻开关后，主题色仍正确更新当前色值胶囊与选中态', async () => {
    const { updateMock } = await renderAppearanceSettings(settings({ accentColor: '#4d6bfe' }))
    expect(screen.queryByRole('switch', { name: '缩放胶囊常驻' })).toBeNull()

    const pineSwatch = screen.getByRole('radio', { name: '松绿' })
    fireEvent.click(pineSwatch)
    await waitFor(() => {
      expect(updateMock).toHaveBeenLastCalledWith({ accentColor: '#2f9d77' })
      expect(pineSwatch.getAttribute('aria-checked')).toBe('true')
      expect(screen.getByText('#2F9D77')).toBeTruthy()
    })
  })

  it('外观设置页支持切换空会话引导位置为输入框上方或画布居中', async () => {
    const { updateMock } = await renderAppearanceSettings(
      settings({ emptyConversationPosition: 'center' }),
    )
    const selectTrigger = screen.getByRole('combobox', { name: '空会话引导位置' })
    expect(selectTrigger.textContent).toContain('画布居中')

    fireEvent.click(selectTrigger)
    fireEvent.click(await screen.findByRole('option', { name: '输入框上方' }))
    await waitFor(() => {
      expect(updateMock).toHaveBeenLastCalledWith({ emptyConversationPosition: 'bottom' })
      expect(document.documentElement.dataset.emptyConversationPosition).toBe('bottom')
    })
  })
})
