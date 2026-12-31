/**
 * 统一按钮组件 AppButton 与主题按钮契约单元测试（运行在 Vitest jsdom 环境）：
 * 校验语义变体到 Ant Design 类名映射、胶囊样式、弹性按压属性开关、ref 与事件透传、
 * AppearanceSystem 禁用中文双字自动插空格以及全局 CSS 令牌接线；测试结束后还原全局桩与 DOM 属性。
 */
// @vitest-environment jsdom

import { Provider } from '@umijs/max'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Button } from 'antd'
import { readFileSync } from 'node:fs'
import { createRef, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DESKTOP_FONT_SIZE_RANGE, DESKTOP_ISLAND_GAP_RANGE } from '../src/shared/appearance.ts'
import { AppearanceSystem } from '../src/renderer/src/features/appearance/appearance-system.tsx'
import useWorkspaceModel from '../src/renderer/src/models/workspace.ts'
import type { DesktopBridge, DesktopSettings } from '../src/renderer/src/platform/contracts.ts'
import { AppButton, type AppButtonVariant } from '../src/renderer/src/shared/ui/AppButton.tsx'

function buildDefaultSettings(): DesktopSettings {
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
  }
}

const noopUnsubscribe = () => () => undefined

function mountDesktopBridgeStub(): void {
  const settingsSnapshot = buildDefaultSettings()
  const bridge: DesktopBridge = {
    version: 11,
    remote: {
      call: async () => {
        throw new Error('按钮测试不调用扩展 Remote')
      },
      cancelCall: async () => {},
      follow: noopUnsubscribe,
    },
    setPluginBusyReasons: async () => {},
    getFrontendPlugins: async () => [],
    onFrontendPluginsChanged: noopUnsubscribe,
    host: {
      status: async () => ({ kind: 'unavailable', message: '按钮测试不依赖运行核心' }),
      call: async operation => {
        if (operation === 'listSessions') return { items: [] }
        throw new Error(`按钮测试未处理 Host 操作：${operation}`)
      },
      onStatusChanged: noopUnsubscribe,
      onSessionFrame: noopUnsubscribe,
      onHostFrame: noopUnsubscribe,
    },
    settings: {
      read: async () => settingsSnapshot,
      update: async () => settingsSnapshot,
      chooseBackground: async () => null,
      applyBackground: async () => settingsSnapshot,
      cancelBackground: async () => undefined,
      clearBackground: async () => settingsSnapshot,
      onChanged: noopUnsubscribe,
      onOpenRequested: noopUnsubscribe,
    },
  }
  window.dshDesktop = bridge
}

function renderWithAppearance(children: ReactNode) {
  return render(
    <Provider models={{ workspace: useWorkspaceModel }}>
      <AppearanceSystem>{children}</AppearanceSystem>
    </Provider>,
  )
}

beforeEach(() => {
  window.localStorage.clear()
  mountDesktopBridgeStub()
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
  delete window.dshDesktop
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.documentElement.removeAttribute('data-color-scheme')
  document.documentElement.removeAttribute('data-canvas-color-scheme')
  document.documentElement.removeAttribute('style')
})

describe('AppButton 与统一按钮样式体系', () => {
  it('按语义变体输出对应 data 属性、Ant Design 类名与胶囊圆角标记', () => {
    const variantMatrix: readonly {
      readonly variant: AppButtonVariant
      readonly label: string
      readonly classes: readonly string[]
    }[] = [
      {
        variant: 'default',
        label: '恢复',
        classes: ['mydsh-btn--default', 'ant-btn-color-default', 'ant-btn-variant-outlined'],
      },
      {
        variant: 'primary',
        label: '创建提供方',
        classes: ['mydsh-btn--primary', 'ant-btn-color-primary', 'ant-btn-variant-solid'],
      },
      {
        variant: 'danger',
        label: '永久删除',
        classes: [
          'mydsh-btn--danger',
          'ant-btn-dangerous',
          'ant-btn-color-dangerous',
          'ant-btn-variant-outlined',
        ],
      },
      {
        variant: 'danger-solid',
        label: '确认删除',
        classes: [
          'mydsh-btn--danger-solid',
          'ant-btn-dangerous',
          'ant-btn-color-dangerous',
          'ant-btn-variant-solid',
        ],
      },
      {
        variant: 'ghost',
        label: '透明操作',
        classes: ['mydsh-btn--ghost', 'ant-btn-background-ghost'],
      },
      {
        variant: 'text',
        label: '取消选择',
        classes: ['mydsh-btn--text', 'ant-btn-variant-text'],
      },
    ]

    renderWithAppearance(
      <>
        {variantMatrix.map(entry => (
          <AppButton key={entry.variant} variant={entry.variant}>
            {entry.label}
          </AppButton>
        ))}
        <AppButton variant="primary" pill>
          胶囊按钮
        </AppButton>
      </>,
    )

    for (const entry of variantMatrix) {
      const button = screen.getByRole('button', { name: entry.label })
      expect(button.dataset.mydshVariant).toBe(entry.variant)
      expect(button.classList.contains('mydsh-btn')).toBe(true)
      for (const expectedClass of entry.classes) {
        expect(button.classList.contains(expectedClass)).toBe(true)
      }
    }

    const pillButton = screen.getByRole('button', { name: '胶囊按钮' })
    expect(pillButton.classList.contains('mydsh-btn--pill')).toBe(true)
    expect(pillButton.classList.contains('ant-btn-round')).toBe(true)
  })

  it('默认启用弹性按压、支持显式禁用，并完整透传 ref、属性、禁用态与点击回调', () => {
    const handleElastic = vi.fn()
    const handleStatic = vi.fn()
    const elasticRef = createRef<HTMLButtonElement>()
    const staticRef = createRef<HTMLButtonElement>()

    renderWithAppearance(
      <>
        <AppButton ref={elasticRef} onClick={handleElastic} aria-describedby="tip">
          弹性按钮
        </AppButton>
        <AppButton ref={staticRef} elastic={false} onClick={handleStatic}>
          静态按钮
        </AppButton>
        <AppButton disabled>禁用按钮</AppButton>
      </>,
    )

    const elasticBtn = screen.getByRole<HTMLButtonElement>('button', { name: '弹性按钮' })
    const staticBtn = screen.getByRole<HTMLButtonElement>('button', { name: '静态按钮' })
    const disabledBtn = screen.getByRole<HTMLButtonElement>('button', { name: '禁用按钮' })

    expect(elasticRef.current).toBe(elasticBtn)
    expect(staticRef.current).toBe(staticBtn)
    expect(elasticBtn.dataset.elasticManaged).toBe('true')
    expect(elasticBtn.getAttribute('aria-describedby')).toBe('tip')
    expect(staticBtn.dataset.elasticManaged).toBeUndefined()
    expect(staticBtn.dataset.noElasticPress).toBe('true')
    expect(disabledBtn.disabled).toBe(true)

    fireEvent.click(elasticBtn)
    fireEvent.click(staticBtn)
    expect(handleElastic).toHaveBeenCalledTimes(1)
    expect(handleStatic).toHaveBeenCalledTimes(1)
  })

  it('AppearanceSystem 禁用 Ant Design 双字中文按钮自动插入空格', () => {
    renderWithAppearance(
      <>
        <Button>取消</Button>
        <Button type="primary">保存</Button>
        <AppButton variant="danger">删除</AppButton>
      </>,
    )

    for (const label of ['取消', '保存', '删除']) {
      const button = screen.getByRole('button', { name: label })
      expect(button.textContent).toBe(label)
      expect(button.classList.contains('ant-btn-two-chinese-chars')).toBe(false)
    }
  })

  it('全局样式入口引入 buttons.css 并与发送按钮复用同源嵌压令牌', () => {
    const globalCss = readFileSync('src/renderer/src/global.css', 'utf8')
    const buttonsCss = readFileSync('src/renderer/src/styles/buttons.css', 'utf8')
    const componentsCss = readFileSync('src/renderer/src/styles/components.css', 'utf8')

    expect(globalCss).toContain("@import './styles/buttons.css';")
    expect(buttonsCss).toContain('--relief-recessed:')
    expect(buttonsCss).toContain('--mydsh-btn-shadow: var(--relief-recessed);')
    expect(buttonsCss).toContain('@media (forced-colors: active)')
    expect(buttonsCss).toContain('@media (prefers-reduced-motion: reduce)')
    expect(componentsCss).toContain('box-shadow: var(--mydsh-btn-shadow);')
    expect(componentsCss).toContain('background: var(--mydsh-btn-primary-face);')
  })
})
