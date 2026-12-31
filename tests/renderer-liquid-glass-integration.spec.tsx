/**
 * 液态玻璃组件库（my-liquid-glass-ui）接入回归测试：
 * 覆盖全局弹性按压避让 [data-glass-host] / [data-glass-popup]、
 * GlassModelReasoningCard 的任意推理档位映射、键盘微调、禁用态与空档位隐藏，
 * 以及 AppearanceSystem 对 data-mlg-theme 与 --mlg-accent 的同步行为。
 */
// @vitest-environment jsdom

import { Provider } from '@umijs/max'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { GlassForm } from 'my-liquid-glass-ui'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DESKTOP_FONT_SIZE_RANGE, DESKTOP_ISLAND_GAP_RANGE } from '../src/shared/appearance.ts'
import { AppearanceSystem } from '../src/renderer/src/features/appearance/appearance-system.tsx'
import {
  GlassModelReasoningCard,
  mapChoicesToGlassReasoning,
} from '../src/renderer/src/features/composer/GlassModelReasoningCard.tsx'
import {
  SettingsButton,
  SettingsInput,
  SettingsSelect,
  SettingsSwitch,
  SettingsTabs,
} from '../src/renderer/src/features/settings/SettingsPrimitives.tsx'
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
  // jsdom 未实现原生的 Popover Top Layer，显式展开 [popover][data-open] 以便无障碍角色查询命中。
  const style = document.createElement('style')
  style.dataset.testPopover = 'true'
  style.textContent = '[popover][data-open]{display:block!important;}'
  document.head.appendChild(style)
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
  document.head.querySelector('style[data-test-popover="true"]')?.remove()
  delete window.dshDesktop
  delete document.documentElement.dataset.mlgTheme
  document.documentElement.style.removeProperty('--mlg-accent')
  vi.unstubAllGlobals()
})

describe('my-liquid-glass-ui 宿主底座、设置克制表单与模型推理卡接入', () => {
  it('全局弹性按压委托自动避让 [data-glass-host]、[data-glass-popup] 与 [data-glass-field-popup]，并识别设置按钮轻压层', () => {
    render(
      <div>
        <button type="button" data-glass-host="">
          玻璃触发器
        </button>
        <div data-glass-popup="">
          <button type="button">玻璃浮层按钮</button>
        </div>
        <div data-glass-field-popup="">
          <button type="button">字段弹层按钮</button>
        </div>
        <SettingsButton variant="subtle">设置克制按钮</SettingsButton>
        <button type="button">普通按钮</button>
      </div>,
    )

    expect(classifyGlobalPressTarget(screen.getByRole('button', { name: '玻璃触发器' }))).toBeNull()
    expect(
      classifyGlobalPressTarget(screen.getByRole('button', { name: '玻璃浮层按钮' })),
    ).toBeNull()
    expect(
      classifyGlobalPressTarget(screen.getByRole('button', { name: '字段弹层按钮' })),
    ).toBeNull()
    const settingsButton = screen.getByRole('button', { name: '设置克制按钮' })
    expect(settingsButton.hasAttribute('data-glass-host')).toBe(false)
    expect(classifyGlobalPressTarget(settingsButton)?.kind).toBe('tint')
    expect(classifyGlobalPressTarget(screen.getByRole('button', { name: '普通按钮' }))?.kind).toBe(
      'elastic',
    )
  })

  it('SettingsSelect 在 GlassForm 下使用克制字段表面，按 Esc 仅收起列表不冒泡到外层', async () => {
    const onEscapeParent = vi.fn()
    const onChange = vi.fn()
    render(
      <div
        onKeyDown={event => {
          if (event.key === 'Escape') onEscapeParent()
        }}
      >
        <GlassForm surface="field">
          <SettingsSelect
            label="测试选择"
            value="a"
            options={[
              { value: 'a', label: '选项 A' },
              { value: 'b', label: '选项 B' },
            ]}
            onChange={onChange}
          />
          <SettingsInput aria-label="测试输入框" value="hello" clearable onValueChange={() => {}} />
        </GlassForm>
      </div>,
    )

    const trigger = screen.getByRole('combobox', { name: '测试选择' })
    expect(trigger.hasAttribute('data-glass-host')).toBe(false)
    expect(trigger.classList.contains('settings-select')).toBe(true)
    expect(
      screen.getByRole('textbox', { name: '测试输入框' }).closest('[data-glass-host]'),
    ).toBeNull()

    trigger.focus()
    fireEvent.keyDown(trigger, { key: 'ArrowDown', keyCode: 40 })
    const listbox = await screen.findByRole('listbox')
    expect(listbox.closest('[data-glass-field-popup]')).toBeTruthy()
    fireEvent.keyDown(document.activeElement ?? trigger, { key: 'Escape', keyCode: 27 })
    await waitFor(() => {
      expect(trigger.getAttribute('aria-expanded')).toBe('false')
    })
    expect(onEscapeParent).not.toHaveBeenCalled()

    fireEvent.keyDown(trigger, { key: 'ArrowDown', keyCode: 40 })
    fireEvent.click(await screen.findByRole('option', { name: '选项 B' }))
    expect(onChange).toHaveBeenCalledWith('b')
  })

  it('SettingsSwitch 保留原始开关引用并在受控父级拒绝修改时自动回弹', async () => {
    const rejectedChange = vi.fn()
    const view = render(
      <SettingsSwitch aria-label="回弹测试开关" checked={true} onChange={rejectedChange} />,
    )

    const toggle = screen.getByRole('switch', { name: '回弹测试开关' })
    expect(toggle.hasAttribute('data-glass-host')).toBe(true)
    expect(toggle.getAttribute('aria-checked')).toBe('true')

    fireEvent.click(toggle)
    expect(rejectedChange).toHaveBeenCalledWith(false)
    await waitFor(() => {
      expect(toggle.getAttribute('aria-checked')).toBe('true')
    })

    view.rerender(
      <SettingsSwitch aria-label="回弹测试开关" checked={false} onChange={rejectedChange} />,
    )
    await waitFor(() => {
      expect(toggle.getAttribute('aria-checked')).toBe('false')
    })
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

  it('SettingsTabs 使用原生 DOM 滑块渲染分段单选组，不挂载 WebGL 透镜画布并支持键盘切换', () => {
    const onValueChange = vi.fn()
    const view = render(
      <SettingsTabs
        aria-label="测试分段"
        fullWidth
        options={[
          { value: 'prs', label: '拉取请求' },
          { value: 'disabled-tab', label: '禁用项', disabled: true },
          { value: 'issues', label: '议题' },
        ]}
        value="prs"
        onValueChange={onValueChange}
      />,
    )

    const group = screen.getByRole('radiogroup', { name: '测试分段' })
    expect(group.classList.contains('settings-glass-tabs--full')).toBe(true)
    expect(group.hasAttribute('data-no-elastic-press')).toBe(true)
    expect(group.hasAttribute('data-glass-host')).toBe(false)
    expect(group.querySelector('canvas')).toBeNull()
    expect(group.querySelector('[data-glass-highlight]')).toBeNull()

    const indicator = group.querySelector<HTMLElement>('[data-tabs-indicator]')
    expect(indicator).toBeTruthy()

    const prsTab = screen.getByRole('radio', { name: '拉取请求' })
    const issuesTab = screen.getByRole('radio', { name: '议题' })
    expect(classifyGlobalPressTarget(prsTab)).toBeNull()
    expect(prsTab.getAttribute('aria-checked')).toBe('true')
    expect(issuesTab.getAttribute('aria-checked')).toBe('false')

    // 右方向键应跳过禁用项并选中「议题」
    prsTab.focus()
    fireEvent.keyDown(prsTab, { key: 'ArrowRight' })
    expect(onValueChange).toHaveBeenCalledWith('issues')
    expect(document.activeElement).toBe(issuesTab)

    // 模拟真实几何测量后切换选中项，滑块应同步更新坐标并开启平滑过渡
    vi.spyOn(group, 'getBoundingClientRect').mockReturnValue({
      left: 10,
      top: 0,
      right: 210,
      bottom: 34,
      width: 200,
      height: 34,
      x: 10,
      y: 0,
      toJSON: () => ({}),
    })
    Object.defineProperty(group, 'offsetWidth', { configurable: true, value: 200 })
    Object.defineProperty(group, 'clientLeft', { configurable: true, value: 1 })
    vi.spyOn(prsTab, 'getBoundingClientRect').mockReturnValue({
      left: 14,
      top: 4,
      right: 110,
      bottom: 32,
      width: 96,
      height: 28,
      x: 14,
      y: 4,
      toJSON: () => ({}),
    })
    vi.spyOn(issuesTab, 'getBoundingClientRect').mockReturnValue({
      left: 114,
      top: 4,
      right: 206,
      bottom: 32,
      width: 92,
      height: 28,
      x: 114,
      y: 4,
      toJSON: () => ({}),
    })

    view.rerender(
      <SettingsTabs
        aria-label="测试分段"
        fullWidth
        options={[
          { value: 'prs', label: '拉取请求' },
          { value: 'disabled-tab', label: '禁用项', disabled: true },
          { value: 'issues', label: '议题' },
        ]}
        value="prs"
        onValueChange={onValueChange}
      />,
    )
    expect(group.dataset.indicatorReady).toBe('true')
    expect(indicator?.style.getPropertyValue('--tabs-indicator-x')).toBe('3.00px')
    expect(indicator?.style.getPropertyValue('--tabs-indicator-w')).toBe('96.00px')

    view.rerender(
      <SettingsTabs
        aria-label="测试分段"
        fullWidth
        options={[
          { value: 'prs', label: '拉取请求' },
          { value: 'disabled-tab', label: '禁用项', disabled: true },
          { value: 'issues', label: '议题' },
        ]}
        value="issues"
        onValueChange={onValueChange}
      />,
    )
    expect(indicator?.dataset.animated).toBe('true')
    expect(indicator?.style.getPropertyValue('--tabs-indicator-x')).toBe('103.00px')
    expect(indicator?.style.getPropertyValue('--tabs-indicator-w')).toBe('92.00px')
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
