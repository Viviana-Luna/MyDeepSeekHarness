/**
 * 液态玻璃组件库（my-liquid-glass-ui）接入回归测试：
 * 覆盖全局弹性按压避让 [data-glass-host] / [data-glass-popup]、
 * GlassModelReasoningCard 的任意推理档位映射、键盘微调、禁用态与空档位隐藏，
 * 以及 AppearanceSystem 对 data-mlg-theme 与 --mlg-accent 的同步行为。
 */
// @vitest-environment jsdom

import { Provider } from '@umijs/max'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DESKTOP_FONT_SIZE_RANGE, DESKTOP_ISLAND_GAP_RANGE } from '../src/shared/appearance.ts'
import { AppearanceSystem } from '../src/renderer/src/features/appearance/appearance-system.tsx'
import {
  GlassModelReasoningCard,
  mapChoicesToGlassReasoning,
} from '../src/renderer/src/features/composer/GlassModelReasoningCard.tsx'
import useWorkspaceModel from '../src/renderer/src/models/workspace.ts'
import type { DesktopBridge, DesktopSettings } from '../src/renderer/src/platform/contracts.ts'
import { classifyGlobalPressTarget } from '../src/renderer/src/shared/ui/elasticPressGlobal.ts'
import type { ReasoningEffortChoice } from '../src/renderer/src/shared/ui/ReasoningEffortSlider.tsx'

function createAppearanceBridge(colorScheme: 'dark' | 'light'): DesktopBridge {
  const current: DesktopSettings = {
    version: 7,
    revision: 0,
    colorScheme,
    canvasColorScheme: 'follow-interface',
    fontFamily: 'system',
    fontSize: DESKTOP_FONT_SIZE_RANGE.default,
    editorFontSize: 13,
    editorLineHeight: 'standard',
    editorLigatures: false,
    islandGap: DESKTOP_ISLAND_GAP_RANGE.default,
    accentColor: '#2f9d77',
    canvasTransparency: 0.32,
    contentScrimOpacity: 0.82,
    backgrounds: { canvas: null, sidebar: null, content: null },
  }
  return {
    version: 11,
    remote: {
      call: async () => {
        throw new Error('液态玻璃集成测试不调用扩展 Remote')
      },
      cancelCall: async () => {},
      follow: () => () => {},
    },
    setPluginBusyReasons: async () => {},
    getFrontendPlugins: async () => [],
    onFrontendPluginsChanged: () => () => undefined,
    host: {
      status: async () => ({ kind: 'unavailable', message: '液态玻璃集成测试不依赖运行核心' }),
      call: async operation => {
        if (operation === 'listSessions') return { items: [] }
        throw new Error(`液态玻璃集成测试未处理 Host 操作：${operation}`)
      },
      onStatusChanged: () => () => undefined,
      onSessionFrame: () => () => undefined,
      onHostFrame: () => () => undefined,
    },
    settings: {
      read: async () => current,
      update: async () => current,
      chooseBackground: async () => null,
      applyBackground: async () => current,
      cancelBackground: async () => undefined,
      clearBackground: async () => current,
      onChanged: () => () => undefined,
      onOpenRequested: () => () => undefined,
    },
  }
}

beforeEach(() => {
  window.localStorage.clear()
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(prefers-color-scheme: dark)',
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
  }))
})

afterEach(() => {
  cleanup()
  delete window.dshDesktop
  delete document.documentElement.dataset.mlgTheme
  document.documentElement.style.removeProperty('--mlg-accent')
  vi.unstubAllGlobals()
})

describe('my-liquid-glass-ui 宿主底座与模型推理卡接入', () => {
  it('全局弹性按压委托自动避让 [data-glass-host] 与 [data-glass-popup] 内部按钮', () => {
    render(
      <div>
        <button type="button" data-glass-host="">
          玻璃触发器
        </button>
        <div data-glass-popup="">
          <button type="button">玻璃浮层按钮</button>
        </div>
        <button type="button">普通按钮</button>
      </div>,
    )

    expect(classifyGlobalPressTarget(screen.getByRole('button', { name: '玻璃触发器' }))).toBeNull()
    expect(
      classifyGlobalPressTarget(screen.getByRole('button', { name: '玻璃浮层按钮' })),
    ).toBeNull()
    expect(classifyGlobalPressTarget(screen.getByRole('button', { name: '普通按钮' }))?.kind).toBe(
      'elastic',
    )
  })

  it('mapChoicesToGlassReasoning 为默认档与重复/自定义档位分配唯一键并保持回传无损', () => {
    const choices: readonly ReasoningEffortChoice[] = [
      { id: undefined, label: '默认' },
      { id: 'custom-fast', label: '快速' },
      { id: 'high', label: '高', description: '深度分析' },
      { id: 'xhigh', label: '超高' },
    ]

    const mapped = mapChoicesToGlassReasoning(choices, 'high')
    const values = mapped.options.map(option => option.value)

    expect(new Set(values).size).toBe(choices.length)
    expect(mapped.selectedTier).toBe('high')
    expect(mapped.activeChoice?.id).toBe('high')
    expect(mapped.choiceByTier.get(mapped.options[0]!.value)?.id).toBeUndefined()
    expect(mapped.choiceByTier.get(mapped.options[1]!.value)?.id).toBe('custom-fast')
  })

  it('GlassModelReasoningCard 支持键盘切换档位、禁用保护与空档位隐藏', () => {
    const onChange = vi.fn()
    const choices: readonly ReasoningEffortChoice[] = [
      { id: 'low', label: '低', description: '轻量快速推理' },
      { id: 'high', label: '高', description: '深度推演' },
      { id: 'max', label: '最大' },
    ]

    const view = render(
      <GlassModelReasoningCard choices={choices} selectedId="low" onChange={onChange} />,
    )

    const slider = screen.getByRole('slider', { name: '推理等级' })
    expect(slider.getAttribute('aria-valuetext')).toBe('低')
    expect(screen.getByText('轻量快速推理')).toBeTruthy()

    fireEvent.keyDown(slider, { key: 'ArrowRight' })
    expect(onChange).toHaveBeenCalledWith(choices[1])

    fireEvent.keyDown(slider, { key: 'End' })
    expect(onChange).toHaveBeenCalledWith(choices[2])

    onChange.mockClear()
    view.rerender(
      <GlassModelReasoningCard choices={choices} selectedId="max" disabled onChange={onChange} />,
    )
    expect(screen.queryByText('轻量快速推理')).toBeNull()
    fireEvent.keyDown(screen.getByRole('slider', { name: '推理等级' }), { key: 'Home' })
    expect(onChange).not.toHaveBeenCalled()

    view.rerender(
      <GlassModelReasoningCard choices={[]} selectedId={undefined} onChange={onChange} />,
    )
    expect(document.querySelector('[data-reasoning-slider="true"]')).toBeNull()
  })

  it('AppearanceSystem 挂载 GlassProvider 透传布局盒并同步明暗主题与强调色', async () => {
    window.dshDesktop = createAppearanceBridge('light')
    const view = render(
      <Provider models={{ workspace: useWorkspaceModel }}>
        <AppearanceSystem>
          <div data-testid="glass-child">子内容</div>
        </AppearanceSystem>
      </Provider>,
    )

    const child = await screen.findByTestId('glass-child')
    const wrapper = child.parentElement
    expect(wrapper?.style.display).toBe('contents')
    expect(wrapper?.dataset.mlgTheme).toBe('light')
    expect(document.documentElement.dataset.mlgTheme).toBe('light')
    expect(document.documentElement.style.getPropertyValue('--mlg-accent')).toBe('#2f9d77')
    view.unmount()
  })
})
