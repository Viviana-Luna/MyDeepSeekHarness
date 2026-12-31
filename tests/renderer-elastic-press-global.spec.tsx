/**
 * 全局弹性按压与轻压着色委托单元测试（运行在 Vitest jsdom 环境）：
 * 校验图标/胶囊按钮的弹性形变、常规矩形按钮的轻压着色、大幅拖动误触屏蔽、目标分类避让规则、
 * 既有 CSS transform 叠加保持及连续点击清理；测试后卸载全局监听器并还原所有桩。
 */
// @vitest-environment jsdom

import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { ElasticPress } from '../src/renderer/src/shared/ui/ElasticPress.tsx'
import {
  classifyGlobalPressTarget,
  findGlobalElasticTarget,
  installGlobalElasticPress,
} from '../src/renderer/src/shared/ui/elasticPressGlobal.ts'
import {
  dispatchVirtualPointer,
  nextAnimationFrame,
  stubElasticDomEnvironment,
  waitUntilPressSettled,
} from './helpers/elastic-press-fixture.ts'

beforeAll(() => {
  stubElasticDomEnvironment({ defaultWidth: 36, defaultHeight: 32, respectMockDataset: true })
})

let disposeGlobalListener: (() => void) | null = null

afterEach(() => {
  disposeGlobalListener?.()
  disposeGlobalListener = null
  cleanup()
  vi.restoreAllMocks()
})

describe('installGlobalElasticPress 两级按压委托', () => {
  it('紧凑图标按钮走弹性按压、常规设置按钮走轻压着色，大幅拖拽屏蔽点击', async () => {
    disposeGlobalListener = installGlobalElasticPress()
    const onRefresh = vi.fn()
    const onSave = vi.fn()
    const onCloseTab = vi.fn()

    const { container } = render(
      <div>
        <button type="button" className="ant-btn ant-btn-icon-only" onClick={onRefresh}>
          <span>↻</span>
        </button>
        <button type="button" className="settings-button" onClick={onSave}>
          <span>保存设置</span>
        </button>
        <div className="session-tab-shell">
          <button type="button" className="session-tab">
            会话一
          </button>
          <button type="button" className="session-tab-close" onClick={onCloseTab}>
            ×
          </button>
        </div>
      </div>,
    )

    const iconBtn = container.querySelector<HTMLButtonElement>('.ant-btn-icon-only')!
    const iconGlyph = iconBtn.querySelector('span')!
    const saveBtn = container.querySelector<HTMLButtonElement>('.settings-button')!
    const closeBtn = container.querySelector<HTMLButtonElement>('.session-tab-close')!

    dispatchVirtualPointer(iconGlyph, 'pointerover', { pointerId: 1, relatedTarget: document.body })
    await nextAnimationFrame()
    expect(iconBtn.dataset.press).toBeUndefined()
    expect(iconBtn.style.transform).toBe('')

    dispatchVirtualPointer(iconGlyph, 'pointerdown', { pointerId: 1, clientX: 16, clientY: 16 })
    await nextAnimationFrame()
    expect(iconBtn.dataset.press).toBe('active')
    expect(iconBtn.style.transform).toMatch(/scale/u)

    dispatchVirtualPointer(window, 'pointermove', { pointerId: 1, clientX: 24, clientY: 18 })
    dispatchVirtualPointer(window, 'pointerup', { pointerId: 1, clientX: 24, clientY: 18 })
    fireEvent.click(iconBtn)
    expect(onRefresh).toHaveBeenCalledTimes(1)
    await waitUntilPressSettled(iconBtn)
    expect(iconBtn.dataset.press).toBeUndefined()
    expect(iconBtn.style.transform).toBe('')

    dispatchVirtualPointer(saveBtn, 'pointerover', { pointerId: 2, relatedTarget: document.body })
    await nextAnimationFrame()
    expect(saveBtn.dataset.press).toBeUndefined()

    dispatchVirtualPointer(saveBtn, 'pointerdown', { pointerId: 2, clientX: 16, clientY: 16 })
    expect(saveBtn.dataset.pressTint).toBe('active')
    expect(saveBtn.style.transform).toBe('')
    dispatchVirtualPointer(window, 'pointerup', { pointerId: 2, clientX: 16, clientY: 16 })
    fireEvent.click(saveBtn)
    expect(onSave).toHaveBeenCalledTimes(1)
    expect(saveBtn.dataset.pressTint).toBe('idle')
    await new Promise(resolve => window.setTimeout(resolve, 310))
    expect(saveBtn.dataset.pressTint).toBeUndefined()

    dispatchVirtualPointer(closeBtn, 'pointerdown', { pointerId: 3, clientX: 16, clientY: 16 })
    await nextAnimationFrame()
    expect(closeBtn.dataset.press).toBe('active')
    dispatchVirtualPointer(window, 'pointermove', { pointerId: 3, clientX: 48, clientY: 16 })
    dispatchVirtualPointer(window, 'pointerup', { pointerId: 3, clientX: 48, clientY: 16 })
    fireEvent.click(closeBtn)
    expect(onCloseTab).not.toHaveBeenCalled()
    await waitUntilPressSettled(closeBtn)
    expect(closeBtn.style.transform).toBe('')
  })

  it('连续快速点击两个弹性按钮时并行回弹且最终各自归零', async () => {
    disposeGlobalListener = installGlobalElasticPress()
    const { container } = render(
      <div>
        <button type="button" id="first">
          一
        </button>
        <button type="button" id="second">
          二
        </button>
      </div>,
    )
    const first = container.querySelector<HTMLButtonElement>('#first')!
    const second = container.querySelector<HTMLButtonElement>('#second')!

    dispatchVirtualPointer(first, 'pointerdown', { pointerId: 10, clientX: 16, clientY: 16 })
    await nextAnimationFrame()
    dispatchVirtualPointer(window, 'pointerup', { pointerId: 10, clientX: 16, clientY: 16 })

    dispatchVirtualPointer(second, 'pointerdown', { pointerId: 11, clientX: 16, clientY: 16 })
    await nextAnimationFrame()
    expect(first.dataset.press).toBe('active')
    expect(second.dataset.press).toBe('active')

    dispatchVirtualPointer(window, 'pointerup', { pointerId: 11, clientX: 16, clientY: 16 })
    await Promise.all([waitUntilPressSettled(first), waitUntilPressSettled(second)])
    expect(first.style.transform).toBe('')
    expect(second.style.transform).toBe('')
  })

  it('精准分类弹性与轻压目标，避让显式托管、窗口按钮、会话标签、分隔柄、菜单与大块容器', () => {
    const { container } = render(
      <div>
        <ElasticPress>
          <button type="button" id="managed">
            已托管
          </button>
        </ElasticPress>
        <div className="window-controls">
          <button type="button" id="win-close">
            关闭
          </button>
        </div>
        <button type="button" className="session-tab" id="sess-tab">
          标签
        </button>
        <div className="panel-divider">
          <button type="button" className="panel-divider__capsule" id="divider-btn">
            折叠
          </button>
        </div>
        <div className="panel-resize-corner" role="button" id="resize-corner">
          缩放角
        </div>
        <div className="project-menu">
          <button type="button" id="popup-menu-item">
            重命名
          </button>
        </div>
        <div className="settings-dialog__actions">
          <button type="button" id="dialog-ok">
            确定
          </button>
        </div>
        <button type="button" className="ant-btn" id="rect-ant-btn">
          提交
        </button>
        <button type="button" className="ant-btn ant-btn-round" id="round-ant-btn">
          胶囊
        </button>
        <button type="button" role="menuitem" id="menu-item">
          菜单项
        </button>
        <button type="button" className="session-row" id="sess-row">
          会话行
        </button>
        <button type="button" className="session-row__action" id="row-action">
          置顶
        </button>
        <div data-no-elastic-press="">
          <button type="button" id="opted-out">
            跳过
          </button>
        </div>
        <div role="button" id="giant-card" data-mock-height="240">
          整卡
        </div>
      </div>,
    )

    const excludedElasticIds = [
      '#managed',
      '#win-close',
      '#sess-tab',
      '#divider-btn',
      '#popup-menu-item',
      '#menu-item',
      '#sess-row',
      '#opted-out',
      '#giant-card',
      '#dialog-ok',
    ]
    for (const selector of excludedElasticIds) {
      expect(findGlobalElasticTarget(container.querySelector(selector))).toBeNull()
    }

    expect(classifyGlobalPressTarget(container.querySelector('#resize-corner'))).toBeNull()
    expect(classifyGlobalPressTarget(container.querySelector('#popup-menu-item'))).toBeNull()
    expect(classifyGlobalPressTarget(container.querySelector('#dialog-ok'))?.kind).toBe('tint')
    expect(classifyGlobalPressTarget(container.querySelector('#rect-ant-btn'))?.kind).toBe('tint')
    expect(findGlobalElasticTarget(container.querySelector('#round-ant-btn'))).toBe(
      container.querySelector('#round-ant-btn'),
    )
    expect(findGlobalElasticTarget(container.querySelector('#row-action'))).toBe(
      container.querySelector('#row-action'),
    )
  })

  it('在弹性形变期间叠加节点原有计算 transform，收敛后恢复空行内样式', async () => {
    disposeGlobalListener = installGlobalElasticPress()
    const { container } = render(
      <button type="button" id="centered">
        回到最新
      </button>,
    )
    const button = container.querySelector<HTMLButtonElement>('#centered')!
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({
      transform: 'matrix(1, 0, 0, 1, -40, 0)',
    } as CSSStyleDeclaration)

    dispatchVirtualPointer(button, 'pointerdown', { pointerId: 20, clientX: 16, clientY: 16 })
    await nextAnimationFrame()
    expect(button.style.transform).toMatch(/^matrix\(1, 0, 0, 1, -40, 0\) translate3d\(/u)

    dispatchVirtualPointer(window, 'pointerup', { pointerId: 20, clientX: 16, clientY: 16 })
    await waitUntilPressSettled(button)
    expect(button.style.transform).toBe('')
  })

  it('连续按下两个轻压着色按钮时立刻清理前项收尾态，卸载委托时同步清理残留态', () => {
    disposeGlobalListener = installGlobalElasticPress()
    const { container } = render(
      <div>
        <button type="button" className="settings-button" id="tint-a">
          按钮 A
        </button>
        <button type="button" className="settings-button" id="tint-b">
          按钮 B
        </button>
      </div>,
    )
    const buttonA = container.querySelector<HTMLButtonElement>('#tint-a')!
    const buttonB = container.querySelector<HTMLButtonElement>('#tint-b')!

    dispatchVirtualPointer(buttonA, 'pointerdown', { pointerId: 30, clientX: 16, clientY: 16 })
    dispatchVirtualPointer(window, 'pointerup', { pointerId: 30, clientX: 16, clientY: 16 })
    expect(buttonA.dataset.pressTint).toBe('idle')

    dispatchVirtualPointer(buttonB, 'pointerdown', { pointerId: 31, clientX: 16, clientY: 16 })
    expect(buttonA.dataset.pressTint).toBeUndefined()
    expect(buttonB.dataset.pressTint).toBe('active')

    dispatchVirtualPointer(window, 'pointerup', { pointerId: 31, clientX: 16, clientY: 16 })
    expect(buttonB.dataset.pressTint).toBe('idle')

    disposeGlobalListener()
    disposeGlobalListener = null
    expect(buttonB.dataset.pressTint).toBeUndefined()
  })
})
