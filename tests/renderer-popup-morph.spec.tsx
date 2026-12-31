// @vitest-environment jsdom
/**
 * 液态弹出菜单形变动效与组件集成单元测试（运行在 Vitest jsdom 环境）：
 * 覆盖形变数学轨迹、单调收敛不越界、SVG 遮罩与层级同步、减少动态降级、
 * 顶部新建标签菜单的点击/连点/焦点隔离，以及命令面板与读数面板的形变生命周期。
 * 每次用例结束后通过 `cleanup`、`vi.useRealTimers`、`vi.unstubAllGlobals` 与 `vi.restoreAllMocks` 回收状态。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CommandPalette,
  type CommandPaletteItem,
} from '../src/renderer/src/features/composer/CommandPalette.tsx'
import { NewTabMenu } from '../src/renderer/src/pages/workspace/components/topbar/NewTabMenu.tsx'
import {
  POPUP_DISMISS_DURATION_S,
  POPUP_OPEN_DURATION_S,
  computeClosingMorphFrame,
  computeOpeningMorphFrame,
  gooPairSvgPath,
} from '../src/renderer/src/shared/ui/popupMorphMath.ts'
import {
  MorphAnchoredPanelFixture,
  MorphCommandPaletteFixture,
  MorphMenuFixture,
  createSyntheticRect,
  waitFramesUntil,
  waitNextAnimationFrame,
} from './renderer-popup-morph-harness.tsx'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function stubReducedMotion(enabled: boolean) {
  vi.stubGlobal('matchMedia', () => ({ matches: enabled }))
}

function buildNewTabMenuItems(sessionDisabled: boolean) {
  return [
    { key: 'session', label: '新聊天', icon: null, disabled: sessionDisabled },
    { key: 'terminal', label: '新终端', icon: null, disabled: false },
    { key: 'browser', label: '新浏览器', icon: null, disabled: false },
  ]
}

describe('液态弹出菜单形变数学', () => {
  it('展开过程从锚点平滑融出并最终收敛，收回与液桥生成合法闭合 SVG 路径', () => {
    const anchor = { left: 0, top: -35, width: 32, height: 32 }
    const card = { left: 0, top: 0, width: 180, height: 140 }

    const earlyFrame = computeOpeningMorphFrame({ timeSeconds: 0.04, anchor, card, cardRadius: 10 })
    const finalFrame = computeOpeningMorphFrame({
      timeSeconds: POPUP_OPEN_DURATION_S,
      anchor,
      card,
      cardRadius: 10,
    })

    expect(earlyFrame.platter.width).toBeLessThan(card.width)
    expect(earlyFrame.contentBlur).toBeGreaterThan(1)
    expect(earlyFrame.svgPath).toContain('M ')
    expect(earlyFrame.svgPath).toContain('Z')

    expect(finalFrame.progress).toBeGreaterThan(0.95)
    expect(finalFrame.platter.width).toBeGreaterThan(card.width * 0.96)
    expect(finalFrame.contentBlur).toBeLessThan(0.5)

    const closingFrame = computeClosingMorphFrame({
      timeSeconds: 0.16,
      totalDurationSeconds: POPUP_DISMISS_DURATION_S,
      start: null,
      anchor,
      card,
      cardRadius: 10,
    })
    expect(closingFrame.contentOpacity).toBe(0)
    expect(closingFrame.platter.width).toBeLessThan(card.width)
    expect(closingFrame.svgPath).toContain('M ')
    expect(closingFrame.svgPath).toContain('Z')

    const bridgePath = gooPairSvgPath(
      { left: 0, top: 10, width: 120, height: 100 },
      18,
      { left: 40, top: -18, width: 32, height: 32 },
      28,
    )
    expect(bridgePath.startsWith('M ')).toBe(true)
    expect(bridgePath.endsWith('Z')).toBe(true)
  })

  it('底部锚点菜单收回全程单调收敛进锚点，不向下越界且在后段提前消除描边', () => {
    const anchor = { left: 120, top: 250, width: 160, height: 30 }
    const card = { left: 0, top: 0, width: 290, height: 240 }
    const anchorBottom = anchor.top + anchor.height
    let lastProgress = -1

    for (let step = 0; step <= 20; step += 1) {
      const frame = computeClosingMorphFrame({
        timeSeconds: (POPUP_DISMISS_DURATION_S * step) / 20,
        totalDurationSeconds: POPUP_DISMISS_DURATION_S,
        start: null,
        anchor,
        card,
        cardRadius: 16,
      })
      expect(frame.progress).toBeGreaterThanOrEqual(lastProgress)
      expect(frame.progress).toBeLessThanOrEqual(1)
      expect(frame.platter.top + frame.platter.height).toBeLessThanOrEqual(anchorBottom + 0.01)
      expect(frame.droplet.top + frame.droplet.height).toBeLessThanOrEqual(anchorBottom + 0.01)
      lastProgress = frame.progress
    }

    const lateFrame = computeClosingMorphFrame({
      timeSeconds: POPUP_DISMISS_DURATION_S * 0.65,
      totalDurationSeconds: POPUP_DISMISS_DURATION_S,
      start: null,
      anchor,
      card,
      cardRadius: 16,
    })
    expect(lateFrame.strokeOpacity).toBe(0)
  })
})

describe('液态弹出菜单与面板组件集成', () => {
  it('AnchoredMenu 展开绘制带锚点挖空遮罩的 SVG 层，静止隐藏并在关闭后完整卸载', async () => {
    stubReducedMotion(false)
    vi.spyOn(window.HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.tagName === 'BUTTON'
        ? createSyntheticRect(20, 12, 180, 28)
        : createSyntheticRect(20, 47, 220, 140)
    })

    render(<MorphMenuFixture zIndex="120" />)
    fireEvent.click(screen.getByRole('button', { name: '专注项目' }))

    const menu = screen.getByRole('menu', { name: '专注项目' })
    expect(menu.dataset.menuMorph).toBe('active')

    const svgLayer = document.querySelector<SVGSVGElement>('.anchored-menu-morph-svg')!
    const svgPath = svgLayer.querySelector<SVGPathElement>('path')!
    const anchorMask = svgLayer.querySelector<SVGMaskElement>(
      'mask[data-morph-anchor-mask="true"]',
    )!
    const maskBackdrop = anchorMask.querySelector<SVGRectElement>(
      'rect[data-morph-mask-backdrop="true"]',
    )!
    const maskCutout = anchorMask.querySelector<SVGRectElement>(
      'rect[data-morph-mask-cutout="true"]',
    )!

    expect(svgPath.getAttribute('d')).toContain('M ')
    expect(svgLayer.style.zIndex).toBe('120')
    expect(anchorMask.getAttribute('maskUnits')).toBe('userSpaceOnUse')
    expect(svgPath.getAttribute('mask')).toBe(`url(#${anchorMask.id})`)
    expect(Number(maskBackdrop.getAttribute('x'))).toBeLessThan(0)
    expect(Number(maskBackdrop.getAttribute('y'))).toBeLessThan(-35)
    expect(maskCutout.getAttribute('x')).toBe('0')
    expect(maskCutout.getAttribute('y')).toBe('-35')
    expect(maskCutout.getAttribute('width')).toBe('180')
    expect(maskCutout.getAttribute('height')).toBe('28')
    expect(maskCutout.getAttribute('rx')).toBe('8')
    expect(maskCutout.getAttribute('ry')).toBe('8')

    await waitFramesUntil(() => menu.dataset.menuMorph === 'settled', 45)
    expect(menu.dataset.menuMorph).toBe('settled')
    expect(svgLayer.style.display).toBe('none')
    expect(svgPath.getAttribute('mask')).toBeNull()
    expect(maskCutout.getAttribute('width')).toBeNull()

    fireEvent.click(screen.getByRole('menuitemradio', { name: '测试项目' }))
    expect(menu.hasAttribute('inert')).toBe(true)
    expect(menu.dataset.menuMotion).toBe('closing')
    expect(svgPath.getAttribute('mask')).toBe(`url(#${anchorMask.id})`)
    expect(maskCutout.getAttribute('width')).toBe('180')

    await waitFramesUntil(() => document.querySelector('.project-focus-menu') === null, 60)
    expect(document.querySelector('.project-focus-menu')).toBeNull()
    expect(document.querySelector('.anchored-menu-morph-svg')).toBeNull()
  })

  it('开启减少动态时形变菜单直接落位，关闭后立即卸载', async () => {
    stubReducedMotion(true)
    render(<MorphMenuFixture />)

    fireEvent.click(screen.getByRole('button', { name: '专注项目' }))
    expect(screen.getByRole('menu', { name: '专注项目' }).dataset.menuMorph).toBe('settled')

    fireEvent.click(screen.getByRole('menuitemradio', { name: '测试项目' }))
    await waitNextAnimationFrame()
    expect(screen.queryByRole('menu', { name: '专注项目' })).toBeNull()
  })

  it('新建标签菜单悬停不展开、点击不夺走输入焦点、双击触发主项且键盘支持 Escape 收起', async () => {
    vi.useFakeTimers()
    const onSelect = vi.fn()
    const buttonRef = { current: null as HTMLButtonElement | null }

    const renderMenu = (sessionDisabled: boolean) => (
      <>
        <input aria-label="输入框" />
        <NewTabMenu
          visible
          buttonRef={buttonRef}
          primaryKey="session"
          onSelect={onSelect}
          items={buildNewTabMenuItems(sessionDisabled)}
        />
      </>
    )

    const view = render(renderMenu(false))
    const input = screen.getByLabelText('输入框')
    input.focus()
    const trigger = screen.getByRole('button', { name: '新建工作标签' })

    fireEvent.pointerEnter(trigger)
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(screen.queryByRole('menu', { name: '新建工作标签' })).toBeNull()

    fireEvent.click(trigger, { detail: 1 })
    expect(screen.getByRole('menu', { name: '新建工作标签' })).toBeTruthy()
    expect(document.activeElement).toBe(input)

    fireEvent.click(screen.getByRole('menuitem', { name: '新终端' }))
    expect(onSelect).toHaveBeenCalledWith('terminal')

    fireEvent.click(trigger, { detail: 1 })
    expect(screen.getByRole('menu', { name: '新建工作标签' })).toBeTruthy()
    fireEvent.click(trigger, { detail: 2 })
    expect(onSelect).toHaveBeenCalledWith('session')
    expect(onSelect).toHaveBeenCalledTimes(2)
    expect(trigger.getAttribute('aria-expanded')).toBe('false')

    // 主项禁用时连点仅关闭菜单而不触发回调。
    view.rerender(renderMenu(true))
    fireEvent.click(trigger, { detail: 1 })
    expect(screen.getByRole('menu', { name: '新建工作标签' })).toBeTruthy()
    fireEvent.click(trigger, { detail: 2 })
    expect(onSelect).toHaveBeenCalledTimes(2)
    expect(trigger.getAttribute('aria-expanded')).toBe('false')

    vi.useRealTimers()
    view.rerender(renderMenu(false))
    fireEvent.click(trigger, { detail: 0 })
    const menu = screen.getByRole('menu', { name: '新建工作标签' })
    await waitFor(() => {
      expect(menu.contains(document.activeElement)).toBe(true)
    })
    fireEvent.keyDown(menu, { key: 'Escape' })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(onSelect).toHaveBeenCalledTimes(2)
  })

  it('CommandPalette 绑定按钮锚点时渲染融合 SVG，关闭收回完毕后触发 onExited 并卸载', async () => {
    stubReducedMotion(false)
    vi.spyOn(window.HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.tagName === 'BUTTON') return createSyntheticRect(110, 660, 26, 26)
      if (this.dataset.composerPalette === 'true') return createSyntheticRect(40, 320, 420, 300)
      return createSyntheticRect(40, 628, 420, 72)
    })

    render(
      <MorphCommandPaletteFixture
        items={[{ id: 'category:skill', label: 'Skill', description: '选择技能', group: '类型' }]}
      />,
    )
    const trigger = screen.getByRole('button', { name: '命令按钮' })
    fireEvent.click(trigger)

    const palette = screen.getByRole('dialog', { name: '命令与 Skill' })
    expect(palette.dataset.menuMorph).toBe('active')
    expect(document.querySelector('.anchored-menu-morph-svg path')?.getAttribute('d')).toContain(
      'M ',
    )

    await waitFramesUntil(() => palette.dataset.menuMorph === 'settled', 45)
    expect(palette.dataset.menuMorph).toBe('settled')

    fireEvent.click(trigger)
    expect(palette.dataset.menuMotion).toBe('closing')
    expect(palette.hasAttribute('inert')).toBe(true)
    await waitFramesUntil(() => screen.getByTestId('palette-exited').textContent === 'true', 60)
    expect(document.querySelector('[data-composer-palette="true"]')).toBeNull()
  })

  it('AnchoredPanel 同步背景填充色、忽略可见下拉框内的点击与 Escape，并在收回期保留内容与焦点归还', async () => {
    stubReducedMotion(false)
    vi.spyOn(window.HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.tagName === 'BUTTON'
        ? createSyntheticRect(300, 720, 60, 24)
        : createSyntheticRect(160, 560, 200, 153)
    })

    render(<MorphAnchoredPanelFixture />)
    const trigger = screen.getByRole('button', { name: '读数面板按钮' })
    fireEvent.click(trigger)

    const panel = screen.getByRole('dialog', { name: '上下文占用' })
    expect(panel.dataset.menuMorph).toBe('active')
    const svgLayer = document.querySelector<SVGSVGElement>('.anchored-menu-morph-svg')!
    expect(svgLayer.style.zIndex).toBe('120')
    expect(svgLayer.style.getPropertyValue('--morph-fill')).toBe('rgb(32, 33, 38)')

    await waitFramesUntil(() => panel.dataset.menuMorph === 'settled', 45)
    const selectDropdown = document.querySelector('.ant-select-dropdown')!
    fireEvent.pointerDown(screen.getByRole('option', { name: 'ChatGPT' }))
    expect(screen.getByRole('dialog', { name: '上下文占用' })).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByRole('dialog', { name: '上下文占用' })).toBeTruthy()

    selectDropdown.classList.add('ant-select-dropdown-hidden')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(panel.dataset.menuMotion).toBe('closing')
    expect(panel.hasAttribute('inert')).toBe(true)
    expect(panel.textContent).toContain('上下文已用 1%')
    expect(document.activeElement).toBe(trigger)

    await waitFramesUntil(() => screen.getByTestId('panel-exited').textContent === 'true', 60)
    expect(document.querySelector('.panel-morph-sample')).toBeNull()
  })

  it('锚点位移后二次打开会重算 SVG 坐标，命令面板切至无按钮触发时清理形变内联样式', async () => {
    stubReducedMotion(false)
    let anchorLeft = 20
    vi.spyOn(window.HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.tagName === 'BUTTON'
        ? createSyntheticRect(anchorLeft, 12, 120, 28)
        : createSyntheticRect(anchorLeft, 47, 200, 140)
    })

    render(<MorphMenuFixture zIndex="120" />)
    const trigger = screen.getByRole('button', { name: '专注项目' })
    fireEvent.click(trigger)
    await waitFramesUntil(
      () =>
        document.querySelector<HTMLElement>('.project-focus-menu')?.dataset.menuMorph === 'settled',
      45,
    )
    fireEvent.click(screen.getByRole('menuitemradio', { name: '全部项目' }))
    await waitFramesUntil(() => document.querySelector('.project-focus-menu') === null, 60)

    anchorLeft = 260
    fireEvent.click(trigger)
    const reopenedSvg = document.querySelector<SVGSVGElement>('.anchored-menu-morph-svg')!
    expect(reopenedSvg.style.left).toBe('260px')

    cleanup()
    const anchorHost = document.createElement('div')
    const buttonHost = document.createElement('button')
    document.body.append(anchorHost, buttonHost)
    const sampleItems: CommandPaletteItem[] = [
      { id: 'category:skill', label: 'Skill', description: '选择技能', group: '类型' },
    ]
    const paletteView = render(
      <CommandPalette
        open
        morphAnchor={buttonHost}
        anchor={anchorHost}
        items={sampleItems}
        query=""
        activeIndex={0}
        onSelect={vi.fn()}
        onActiveIndexChange={vi.fn()}
        onDismiss={vi.fn()}
      />,
    )
    paletteView.rerender(
      <CommandPalette
        open={false}
        morphAnchor={buttonHost}
        anchor={anchorHost}
        items={sampleItems}
        query=""
        activeIndex={0}
        onSelect={vi.fn()}
        onActiveIndexChange={vi.fn()}
        onDismiss={vi.fn()}
      />,
    )
    await waitNextAnimationFrame()
    paletteView.rerender(
      <CommandPalette
        open
        morphAnchor={null}
        anchor={anchorHost}
        items={sampleItems}
        query="/"
        activeIndex={0}
        onSelect={vi.fn()}
        onActiveIndexChange={vi.fn()}
        onDismiss={vi.fn()}
      />,
    )
    const paletteNode = document.querySelector<HTMLElement>('[data-composer-palette="true"]')!
    expect(paletteNode.style.clipPath).toBe('')
    expect(paletteNode.style.filter).toBe('')
    expect(paletteNode.dataset.menuMorph).toBeUndefined()
    anchorHost.remove()
    buttonHost.remove()
  })

  it('展开进行中菜单内容异步撑高上移时，下一帧同步更新 SVG 表面与挖空遮罩位置', async () => {
    stubReducedMotion(false)
    let menuTop = 580
    let menuHeight = 48
    vi.spyOn(window.HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.tagName === 'BUTTON'
        ? createSyntheticRect(200, 635, 120, 28)
        : createSyntheticRect(100, menuTop, 220, menuHeight)
    })

    render(<MorphMenuFixture zIndex="120" />)
    fireEvent.click(screen.getByRole('button', { name: '专注项目' }))

    const menu = screen.getByRole('menu', { name: '专注项目' })
    const svgLayer = document.querySelector<SVGSVGElement>('.anchored-menu-morph-svg')!
    const maskCutout = svgLayer.querySelector<SVGRectElement>(
      'rect[data-morph-mask-cutout="true"]',
    )!

    expect(menu.dataset.menuMorph).toBe('active')
    expect(svgLayer.style.top).toBe('580px')
    expect(svgLayer.style.height).toBe('48px')
    expect(maskCutout.getAttribute('y')).toBe('55')

    menuTop = 388
    menuHeight = 240
    await waitNextAnimationFrame()
    expect(svgLayer.style.top).toBe('388px')
    expect(svgLayer.style.height).toBe('240px')
    expect(maskCutout.getAttribute('y')).toBe('247')

    await waitFramesUntil(() => menu.dataset.menuMorph === 'settled', 45)
    expect(menu.dataset.menuMorph).toBe('settled')
  })
})
