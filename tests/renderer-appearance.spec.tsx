/**
 * renderer 外观系统与外观设置页单元测试（运行在 Vitest jsdom 环境）：
 * 校验默认 12px 派生字号变量、字体预设、画布预设与自定义背景图 Blob URL 复用/回收、
 * 固定默认浮岛间隙与圆角公式、主题色对比度、外观设置页步进器及空会话引导位置交互；
 * 测试后清理根属性、Object URL 绑定与全局桩。
 */
// @vitest-environment jsdom

import { Provider } from '@umijs/max'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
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

const noopSubscribe = () => () => undefined

function buildSettings(patch: Partial<DesktopSettings> = {}): DesktopSettings {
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

function buildAppearanceBridge(initial: DesktopSettings = buildSettings()) {
  let state = initial
  const updateMock = vi.fn<DesktopBridge['settings']['update']>(async patch => {
    state = { ...state, ...patch, revision: state.revision + 1 }
    return state
  })
  const chooseBackgroundMock = vi.fn<DesktopBridge['settings']['chooseBackground']>(
    async () => null,
  )
  const applyBackgroundMock = vi.fn<DesktopBridge['settings']['applyBackground']>(async () => state)
  const clearBackgroundMock = vi.fn<DesktopBridge['settings']['clearBackground']>(async layer => {
    state = {
      ...state,
      backgrounds: { ...state.backgrounds, [layer]: null },
      revision: state.revision + 1,
    }
    return state
  })
  const bridge: DesktopBridge = {
    version: 11,
    remote: {
      call: async () => {
        throw new Error('外观测试不调用扩展 Remote')
      },
      cancelCall: async () => {},
      follow: noopSubscribe,
    },
    setPluginBusyReasons: async () => {},
    getFrontendPlugins: async () => [],
    onFrontendPluginsChanged: noopSubscribe,
    host: {
      status: async () => ({ kind: 'unavailable', message: '外观测试不依赖运行核心' }),
      call: async operation => {
        if (operation === 'listSessions') return { items: [] }
        throw new Error(`外观测试未处理 Host 操作：${operation}`)
      },
      onStatusChanged: noopSubscribe,
      onSessionFrame: noopSubscribe,
      onHostFrame: noopSubscribe,
    },
    settings: {
      read: async () => state,
      update: updateMock,
      chooseBackground: chooseBackgroundMock,
      applyBackground: applyBackgroundMock,
      cancelBackground: async () => undefined,
      clearBackground: clearBackgroundMock,
      onChanged: noopSubscribe,
      onOpenRequested: noopSubscribe,
    },
  }
  return { bridge, updateMock, chooseBackgroundMock, applyBackgroundMock, clearBackgroundMock }
}

async function mountAppearanceSettings(initial: DesktopSettings = buildSettings()) {
  const mocked = buildAppearanceBridge(initial)
  window.dshDesktop = mocked.bridge
  let capturedStore: WorkspaceStore | null = null

  function StoreProbe() {
    capturedStore = useWorkspaceStore()
    return null
  }

  render(
    <Provider models={{ workspace: useWorkspaceModel }}>
      <StoreProbe />
      <AppearanceSystem>
        <AppearanceSettings />
      </AppearanceSystem>
    </Provider>,
  )
  await screen.findByRole('spinbutton', { name: '界面字号' })
  if (capturedStore === null) throw new Error('测试未捕获 WorkspaceStore')
  return { ...mocked, store: capturedStore as WorkspaceStore }
}

function readRootVar(name: string): string {
  return document.documentElement.style.getPropertyValue(name)
}

beforeEach(() => {
  window.localStorage.clear()
  // jsdom 未实现原生的 Popover Top Layer，显式展开 [popover][data-open] 以便无障碍查询命中。
  const popoverStyle = document.createElement('style')
  popoverStyle.dataset.testPopover = 'true'
  popoverStyle.textContent = '[popover][data-open]{display:block!important;}'
  document.head.appendChild(popoverStyle)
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
  for (const attr of [
    'data-theme-mode',
    'data-color-scheme',
    'data-canvas-color-scheme',
    'data-canvas-preset',
    'data-empty-conversation-position',
    'data-custom-canvas',
    'style',
  ]) {
    document.documentElement.removeAttribute(attr)
  }
})

describe('applyAppearance CSS 令牌投影与画布背景管线', () => {
  it('默认 12px 界面字号基线与 tokens.css 声明一致，且支持全部字体预设与字号派生阶梯', () => {
    expect(DESKTOP_FONT_SIZE_RANGE).toEqual({ minimum: 11, maximum: 18, default: 12 })
    const tokensCss = readFileSync('src/renderer/src/styles/tokens.css', 'utf8')
    for (const tokenDecl of [
      '--text-caption: 11px;',
      '--text-meta: 12px;',
      '--text-control: 12px;',
      '--text-body: 12px;',
      '--text-title: 13px;',
      '--text-brand: 14px;',
      `--island-radius: max(0px, calc(var(--window-outer-radius, ${DESKTOP_WINDOW_CORNER_RADIUS}px) - var(--window-edge)));`,
    ]) {
      expect(tokensCss).toContain(tokenDecl)
    }

    const families: readonly DesktopFontFamily[] = ['system', 'humanist', 'monospace']
    for (const fontFamily of families) {
      applyAppearance(buildSettings({ fontFamily }))
      expect(readRootVar('--font-ui')).toBe(FONT_PRESETS[fontFamily].cssValue)
    }

    const scaleExpectations: readonly [number, Record<string, string>][] = [
      [
        11,
        {
          '--text-caption': '11px',
          '--text-meta': '12px',
          '--text-control': '12px',
          '--text-body': '11px',
          '--text-title': '12px',
          '--text-brand': '13px',
        },
      ],
      [
        12,
        {
          '--text-caption': '11px',
          '--text-meta': '12px',
          '--text-control': '12px',
          '--text-body': '12px',
          '--text-title': '13px',
          '--text-brand': '14px',
        },
      ],
      [
        14,
        {
          '--text-caption': '11px',
          '--text-meta': '12px',
          '--text-control': '13px',
          '--text-body': '14px',
          '--text-title': '15px',
          '--text-brand': '16px',
        },
      ],
      [18, { '--text-caption': '15px', '--text-brand': '20px' }],
    ]
    for (const [fontSize, vars] of scaleExpectations) {
      applyAppearance(buildSettings({ fontSize }))
      for (const [cssVar, expected] of Object.entries(vars)) {
        expect(readRootVar(cssVar)).toBe(expected)
      }
    }
  })

  it('清除历史代码排版变量、固定默认 8px 浮岛间隙并投影空会话位置与配色方案', () => {
    const root = document.documentElement
    root.style.setProperty('--code-editor-font-size', '18px')
    root.style.setProperty('--code-editor-line-height', '1.7')
    root.style.setProperty('--code-editor-font-ligatures', 'normal')

    applyAppearance(
      buildSettings({ editorFontSize: 18, editorLineHeight: 'relaxed', editorLigatures: true }),
    )
    expect(readRootVar('--code-editor-font-size')).toBe('')
    expect(readRootVar('--code-editor-line-height')).toBe('')
    expect(readRootVar('--code-editor-font-ligatures')).toBe('')
    expect(readRootVar('--text-body')).toBe('12px')

    applyAppearance(
      buildSettings({ editorFontSize: 11, editorLineHeight: 'compact', editorLigatures: false }),
    )
    expect(readRootVar('--code-editor-font-size')).toBe('')
    expect(readRootVar('--code-editor-line-height')).toBe('')
    expect(readRootVar('--code-editor-font-ligatures')).toBe('')

    const defaultGap = `${String(DESKTOP_ISLAND_GAP_RANGE.default)}px`
    for (const staleGap of [5, 20]) {
      applyAppearance(buildSettings({ islandGap: staleGap }))
      expect(readRootVar('--window-gap')).toBe(defaultGap)
      expect(readRootVar('--window-edge')).toBe(defaultGap)
    }

    applyAppearance(buildSettings())
    expect(root.dataset.emptyConversationPosition).toBe('center')
    applyAppearance(buildSettings({ emptyConversationPosition: 'bottom' }))
    expect(root.dataset.emptyConversationPosition).toBe('bottom')
    applyAppearance(buildSettings({ emptyConversationPosition: 'center' }))
    expect(root.dataset.emptyConversationPosition).toBe('center')

    const schemes: readonly [DesktopSettings['colorScheme'], string][] = [
      ['system', 'dark light'],
      ['light', 'light'],
      ['dark', 'dark'],
    ]
    for (const [colorScheme, expectedCssScheme] of schemes) {
      applyAppearance(buildSettings({ colorScheme }))
      expect(root.dataset.colorScheme).toBe(colorScheme)
      expect(root.style.colorScheme).toBe(expectedCssScheme)
    }

    expect(accentContrastColor('#ffffff')).toBe('#000000')
    expect(accentContrastColor('#facc15')).toBe('#000000')
    expect(accentContrastColor('#000000')).toBe('#ffffff')
    for (const accentColor of ['#4d6bfe', '#2d8dbd', '#2f9d77', '#d97745', '#c45a84', '#8069d4']) {
      expect(accentContrastColor(accentColor)).toBe('#ffffff')
      applyAppearance(buildSettings({ accentColor }))
      expect(readRootVar('--accent-contrast')).toBe('#ffffff')
    }
  })

  it('投影默认深海极光高密涂鸦预设与纯净纯色及自定义画布图片，复用/释放 Object URL 并拦截非法协议与侧栏/内容图', () => {
    const root = document.documentElement
    applyAppearance(buildSettings())
    expect(root.dataset.canvasPreset).toBe('aurora')
    expect(root.dataset.customCanvas).toBe('false')
    expect(readRootVar('--canvas-image')).toBe('none')
    expect(readRootVar('--canvas-pattern-image')).toContain('data:image/svg+xml,')
    expect(readRootVar('--canvas-pattern-size')).toBe('360px 360px')
    expect(readRootVar('--canvas-pattern-fill-dark')).toContain('radial-gradient')
    expect(readRootVar('--canvas-pattern-opacity-dark')).toBe('0.24')

    applyAppearance(buildSettings({ canvasPreset: 'clean' }))
    expect(root.dataset.canvasPreset).toBe('clean')
    expect(readRootVar('--canvas-pattern-image')).toBe('none')
    expect(readRootVar('--canvas-pattern-fill-dark')).toBe('none')
    expect(readRootVar('--canvas-pattern-opacity-dark')).toBe('0')

    const createUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValueOnce('blob:mydsh-test/canvas-1')
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)

    applyAppearance(
      buildSettings({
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
    expect(readRootVar('--accent')).toBe('#c45a84')
    expect(readRootVar('--accent-contrast')).toBe(accentContrastColor('#c45a84'))
    expect(readRootVar('--canvas-alpha')).toBe('0.68')
    expect(readRootVar('--canvas-layer-bg')).toBe('var(--canvas-bg)')
    expect(readRootVar('--scrim-alpha')).toBe('0.84')
    expect(readRootVar('--island-alpha')).toBe('')
    expect(readRootVar('--content-alpha')).toBe('')
    expect(readRootVar('--canvas-image')).toBe('url("blob:mydsh-test/canvas-1")')
    expect(createUrlSpy).toHaveBeenCalledTimes(1)
    expect(readRootVar('--canvas-pattern-image')).toBe('none')
    expect(readRootVar('--sidebar-image')).toBe('none')
    expect(readRootVar('--content-image')).toBe('none')

    applyAppearance(
      buildSettings({
        backgrounds: { canvas: 'data:image/png;base64,Y2FudmFz', sidebar: null, content: null },
      }),
    )
    expect(createUrlSpy).toHaveBeenCalledTimes(1)
    expect(revokeUrlSpy).not.toHaveBeenCalled()

    applyAppearance(
      buildSettings({
        colorScheme: 'light',
        canvasColorScheme: 'dark',
        canvasTransparency: 0,
        backgrounds: { canvas: 'javascript:alert(1)', sidebar: null, content: null },
      }),
    )
    expect(root.dataset.canvasColorScheme).toBe('follow-interface')
    expect(root.dataset.customCanvas).toBe('false')
    expect(readRootVar('--canvas-image')).toBe('none')
    expect(revokeUrlSpy).toHaveBeenCalledWith('blob:mydsh-test/canvas-1')
    expect(readRootVar('--canvas-layer-bg')).toBe('var(--canvas-bg)')
    expect(readRootVar('--canvas-alpha')).toBe('0.68')
  })

  it('超过 2 MiB 的大图转为短 Blob URL，切换或卸载回收旧句柄，不支持 createObjectURL 时安全回退', () => {
    const root = document.documentElement
    const hugeDataUrl = `data:image/png;base64,${'AAAA'.repeat(600_000)}`
    expect(hugeDataUrl.length).toBeGreaterThan(2 * 1024 * 1024)

    const createUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValueOnce('blob:mydsh-test/huge-1')
      .mockReturnValueOnce('blob:mydsh-test/huge-2')
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)

    applyAppearance(
      buildSettings({ backgrounds: { canvas: hugeDataUrl, sidebar: null, content: null } }),
    )
    const cssValue = readRootVar('--canvas-image')
    expect(cssValue).toBe('url("blob:mydsh-test/huge-1")')
    expect(cssValue.length).toBeLessThan(128)
    expect(root.dataset.customCanvas).toBe('true')

    applyAppearance(
      buildSettings({
        backgrounds: { canvas: 'data:image/png;base64,bmV3aW1n', sidebar: null, content: null },
      }),
    )
    expect(readRootVar('--canvas-image')).toBe('url("blob:mydsh-test/huge-2")')
    expect(revokeUrlSpy).toHaveBeenCalledWith('blob:mydsh-test/huge-1')

    unbindRootCanvasImageUrl(root)
    expect(revokeUrlSpy).toHaveBeenCalledWith('blob:mydsh-test/huge-2')
    expect(createUrlSpy).toHaveBeenCalledTimes(2)

    createUrlSpy.mockRestore()
    const nativeCreateObjectUrl = URL.createObjectURL
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: undefined })
    try {
      applyAppearance(
        buildSettings({
          backgrounds: {
            canvas: 'data:image/png;base64,ZmFsbGJhY2s=',
            sidebar: null,
            content: null,
          },
        }),
      )
      expect(readRootVar('--canvas-image')).toBe('url("data:image/png;base64,ZmFsbGJhY2s=")')
    } finally {
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        value: nativeCreateObjectUrl,
      })
    }
  })
})

describe('AppearanceSettings 外观设置页交互', () => {
  it('展示画布预设、图片上传、空会话引导位置、字号步进器与主题色，不渲染废弃滑块与旧开关', async () => {
    await mountAppearanceSettings()
    expect(screen.queryAllByRole('slider')).toHaveLength(0)
    for (const removedText of [
      '背景与可读性',
      '浮岛间隙',
      '画布配色',
      '画布透明度',
      '内容可读性遮罩',
    ]) {
      expect(screen.queryByText(removedText)).toBeNull()
    }
    const presetGroup = screen.getByRole('radiogroup', { name: '画布样式预设' })
    expect(presetGroup).toBeTruthy()
    expect(within(presetGroup).getAllByRole('radio')).toHaveLength(2)
    expect(
      within(presetGroup).getByRole('radio', { name: '深海极光' }).getAttribute('aria-checked'),
    ).toBe('true')
    expect(
      within(presetGroup).getByRole('radio', { name: '纯净纯色' }).getAttribute('aria-checked'),
    ).toBe('false')
    expect(screen.getByRole('button', { name: '上传图片…' })).toBeTruthy()
    expect(screen.getByRole('combobox', { name: '空会话引导位置' })).toBeTruthy()
    expect(screen.getByRole('spinbutton', { name: '界面字号' })).toBeTruthy()
    expect(screen.queryByRole('switch', { name: '缩放胶囊常驻' })).toBeNull()
    expect(screen.getByRole('radiogroup', { name: '主题色' })).toBeTruthy()
    expect(screen.getByText('#4D6BFE')).toBeTruthy()
  })

  it('支持更换自定义画布图、切回内置预设自动清除自定义图，并仅在外观操作失败时提示错误', async () => {
    const { updateMock, chooseBackgroundMock, clearBackgroundMock } = await mountAppearanceSettings(
      buildSettings({
        canvasPreset: 'aurora',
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

    fireEvent.click(screen.getByRole('radio', { name: '纯净纯色' }))
    await waitFor(() => {
      expect(clearBackgroundMock).toHaveBeenCalledWith('canvas')
      expect(updateMock).toHaveBeenLastCalledWith({ canvasPreset: 'clean' })
    })

    cleanup()
    const failedHarness = await mountAppearanceSettings()
    await act(async () => {
      ;(failedHarness.store as unknown as { set: (patch: { error: string }) => void }).set({
        error: '无关的会话加载失败',
      })
    })
    expect(screen.queryByText('外观设置操作未完成')).toBeNull()
    expect(screen.queryByText('无关的会话加载失败')).toBeNull()

    failedHarness.chooseBackgroundMock.mockRejectedValueOnce(new Error('无法解码所选背景图片'))
    fireEvent.click(screen.getByRole('button', { name: '上传图片…' }))
    expect(await screen.findByText('外观设置操作未完成')).toBeTruthy()
    expect(screen.getByText('无法解码所选背景图片')).toBeTruthy()
  })

  it('字号步进器支持按钮增减、越界夹紧、非法恢复与方向键/Home/End/Escape 快捷键', async () => {
    const { updateMock } = await mountAppearanceSettings(buildSettings({ fontSize: 12 }))
    const input = screen.getByRole<HTMLInputElement>('spinbutton', { name: '界面字号' })
    const decreaseBtn = screen.getByRole<HTMLButtonElement>('button', { name: '减小界面字号' })
    const increaseBtn = screen.getByRole<HTMLButtonElement>('button', { name: '增大界面字号' })

    expect(input.value).toBe('12')
    expect(decreaseBtn.disabled).toBe(false)
    expect(increaseBtn.disabled).toBe(false)

    fireEvent.click(decreaseBtn)
    await waitFor(() => {
      expect(updateMock).toHaveBeenLastCalledWith({ fontSize: 11 })
      expect(input.value).toBe('11')
      expect(decreaseBtn.disabled).toBe(true)
    })

    fireEvent.change(input, { target: { value: '28' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => {
      expect(updateMock).toHaveBeenLastCalledWith({ fontSize: 18 })
      expect(input.value).toBe('18')
      expect(increaseBtn.disabled).toBe(true)
    })
    const countAfterEnter = updateMock.mock.calls.length
    fireEvent.blur(input)
    expect(updateMock).toHaveBeenCalledTimes(countAfterEnter)

    fireEvent.change(input, { target: { value: '4' } })
    fireEvent.blur(input)
    await waitFor(() => {
      expect(updateMock).toHaveBeenLastCalledWith({ fontSize: 11 })
      expect(input.value).toBe('11')
    })

    const countBeforeInvalid = updateMock.mock.calls.length
    fireEvent.change(input, { target: { value: 'abc' } })
    fireEvent.blur(input)
    expect(input.value).toBe('11')
    expect(updateMock).toHaveBeenCalledTimes(countBeforeInvalid)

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

  it('支持切换主题色色块与空会话引导位置并同步更新设置与 DOM 投影', async () => {
    const { updateMock } = await mountAppearanceSettings(
      buildSettings({ accentColor: '#4d6bfe', emptyConversationPosition: 'center' }),
    )
    expect(screen.queryByRole('switch', { name: '缩放胶囊常驻' })).toBeNull()

    const pineRadio = screen.getByRole('radio', { name: '松绿' })
    fireEvent.click(pineRadio)
    await waitFor(() => {
      expect(updateMock).toHaveBeenLastCalledWith({ accentColor: '#2f9d77' })
      expect(pineRadio.getAttribute('aria-checked')).toBe('true')
      expect(screen.getByText('#2F9D77')).toBeTruthy()
    })

    const positionTrigger = screen.getByRole('combobox', { name: '空会话引导位置' })
    expect(positionTrigger.textContent).toContain('画布居中')
    fireEvent.click(positionTrigger)
    fireEvent.click(await screen.findByRole('option', { name: '输入框上方' }))
    await waitFor(() => {
      expect(updateMock).toHaveBeenLastCalledWith({ emptyConversationPosition: 'bottom' })
      expect(document.documentElement.dataset.emptyConversationPosition).toBe('bottom')
    })
  })
})
