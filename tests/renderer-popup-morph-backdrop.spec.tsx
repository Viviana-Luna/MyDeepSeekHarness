// @vitest-environment jsdom

/**
 * 校验毛玻璃锚点弹层在液态展开与收回期间使用纯 border-radius（RRectF 快速路径、无 clip-path/mask）、
 * 动画期父组件重渲染防覆写与卸载清理。
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useRef, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { AnchoredMenu } from '../src/renderer/src/shared/ui/AnchoredMenu.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

async function nextFrame(): Promise<void> {
  await new Promise(resolve => window.requestAnimationFrame(() => resolve(undefined)))
}

async function waitUntilFrames(predicate: () => boolean, remaining = 60): Promise<void> {
  if (predicate() || remaining <= 0) return
  await nextFrame()
  await waitUntilFrames(predicate, remaining - 1)
}

function mockRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    x: left,
    y: top,
    toJSON: () => ({}),
  }
}

function GlassMorphMenuHarness() {
  const [open, setOpen] = useState(false)
  const [tick, setTick] = useState(0)
  const anchorRef = useRef<HTMLButtonElement>(null)
  return (
    <div>
      <button ref={anchorRef} type="button" onClick={() => setOpen(current => !current)}>
        权限模式
      </button>
      <button type="button" onClick={() => setTick(value => value + 1)}>
        触发重渲染
      </button>
      <AnchoredMenu
        open={open}
        anchorRef={anchorRef}
        side="top"
        motion="morph"
        className="glass-popup-sample"
        label="权限模式"
        onDismiss={() => setOpen(false)}
      >
        <button
          type="button"
          role="menuitemradio"
          aria-checked="true"
          data-tick={tick}
          onClick={() => setOpen(false)}
        >
          智能自动
        </button>
        <button
          type="button"
          role="menuitemradio"
          aria-checked="false"
          onClick={() => setOpen(false)}
        >
          计划模式
        </button>
      </AnchoredMenu>
    </div>
  )
}

describe('液态弹出菜单毛玻璃背景同步层', () => {
  it('展开与收回期间使用纯 border-radius 承载毛玻璃且不附加 clip-path/mask，防重渲染覆写且卸载无残留', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }))
    const rectSpy = vi
      .spyOn(window.HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        return this.tagName === 'BUTTON' ? mockRect(40, 620, 120, 28) : mockRect(40, 420, 260, 193)
      })
    const originalGetComputedStyle = window.getComputedStyle.bind(window)
    const styleSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
      const style = originalGetComputedStyle(element, pseudo)
      if (!(element instanceof HTMLElement) || !element.classList.contains('glass-popup-sample')) {
        return style
      }
      const isActive = element.dataset.menuMorph === 'active'
      return new Proxy(style, {
        get(target, prop, receiver) {
          if (prop === 'backgroundColor') {
            return isActive ? 'rgba(0, 0, 0, 0)' : 'rgba(28, 29, 37, 0.76)'
          }
          if (prop === 'backgroundImage') {
            return isActive
              ? 'none'
              : 'linear-gradient(170deg, rgba(42, 44, 54, 0.72), rgba(22, 23, 30, 0.8))'
          }
          if (prop === 'backdropFilter') {
            return isActive ? 'none' : 'blur(26px) saturate(1.85)'
          }
          if (prop === 'borderTopColor') {
            return isActive ? 'rgba(0, 0, 0, 0)' : 'rgba(255, 255, 255, 0.17)'
          }
          if (prop === 'zIndex') return '170'
          const value = Reflect.get(target, prop, receiver)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    })

    const view = render(<GlassMorphMenuHarness />)
    fireEvent.click(screen.getByRole('button', { name: '权限模式' }))
    const menu = screen.getByRole('menu', { name: '权限模式' })
    const svgSurface = document.querySelector<SVGSVGElement>('.anchored-menu-morph-svg')!
    const backdrop = document.querySelector<HTMLDivElement>('.anchored-menu-morph-backdrop')!

    expect(menu.dataset.menuMorph).toBe('active')
    expect(menu.dataset.menuMotionMode).toBe('morph')
    expect(backdrop).not.toBeNull()
    expect(backdrop.nextElementSibling).toBe(svgSurface)
    expect(svgSurface.dataset.morphGlass).toBe('true')
    expect(backdrop.style.display).toBe('block')
    expect(backdrop.style.backdropFilter).toBe('blur(26px) saturate(1.85)')
    expect(backdrop.style.backgroundImage).toContain('linear-gradient(')
    expect(backdrop.style.zIndex).toBe('170')
    // 必须走纯 border-radius（RRectF 快速路径）且禁止 clip-path / mask，避免 Chromium 漏出直角毛玻璃方框。
    expect(Number.parseFloat(backdrop.style.borderRadius)).toBeGreaterThan(0)
    expect(backdrop.style.clipPath).toBe('')
    expect(backdrop.style.mask).toBe('')
    expect(svgSurface.querySelector('clipPath[data-morph-backdrop-clip="true"]')).toBeNull()

    // 动画进行中父组件发生状态更新重渲染时，不得把 data-menu-morph="active" 覆写回 settled。
    fireEvent.click(screen.getByRole('button', { name: '触发重渲染' }))
    expect(menu.dataset.menuMorph).toBe('active')

    await waitUntilFrames(() => menu.dataset.menuMorph === 'settled', 45)
    expect(backdrop.style.display).toBe('none')
    expect(svgSurface.dataset.morphGlass).toBeUndefined()

    fireEvent.click(screen.getByRole('menuitemradio', { name: '计划模式' }))
    expect(backdrop.style.display).toBe('block')
    expect(Number.parseFloat(backdrop.style.borderRadius)).toBeGreaterThan(0)
    expect(backdrop.style.clipPath).toBe('')
    expect(backdrop.style.mask).toBe('')

    await waitUntilFrames(() => document.querySelector('.glass-popup-sample') === null, 60)
    expect(document.querySelector('.anchored-menu-morph-backdrop')).toBeNull()
    expect(document.querySelector('.anchored-menu-morph-svg')).toBeNull()

    // 展开中途直接卸载组件时也必须同步移除背景层，避免在 body 残留隐藏节点。
    fireEvent.click(screen.getByRole('button', { name: '权限模式' }))
    expect(document.querySelector('.anchored-menu-morph-backdrop')).not.toBeNull()
    view.unmount()
    expect(document.querySelector('.anchored-menu-morph-backdrop')).toBeNull()

    styleSpy.mockRestore()
    rectSpy.mockRestore()
  })
})
