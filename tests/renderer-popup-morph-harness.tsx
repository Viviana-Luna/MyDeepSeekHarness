/**
 * 液态弹出层形变测试辅助夹具（供 Vitest jsdom 用例复用）：
 * 提供动画帧步进、合成 DOMRect 构造以及 AnchoredMenu、CommandPalette 与 AnchoredPanel 的测试挂载壳。
 * 仅用于单元测试渲染，不持有全局状态或跨用例资源。
 */
import { useRef, useState } from 'react'
import { vi } from 'vitest'
import {
  CommandPalette,
  type CommandPaletteItem,
} from '../src/renderer/src/features/composer/CommandPalette.tsx'
import { AnchoredMenu } from '../src/renderer/src/shared/ui/AnchoredMenu.tsx'
import { AnchoredPanel } from '../src/renderer/src/shared/ui/AnchoredPanel.tsx'

/** 等待浏览器下一帧 `requestAnimationFrame` 回调完成。 */
export function waitNextAnimationFrame(): Promise<void> {
  return new Promise(resolve => {
    window.requestAnimationFrame(() => resolve(undefined))
  })
}

/** 在指定帧数预算内等待，直到条件谓词成立或预算耗尽。 */
export async function waitFramesUntil(predicate: () => boolean, maxFrames = 60): Promise<void> {
  if (predicate() || maxFrames <= 0) return
  await waitNextAnimationFrame()
  await waitFramesUntil(predicate, maxFrames - 1)
}

/** 根据左上角与宽高构造 jsdom 可用的合成 `DOMRect` 对象。 */
export function createSyntheticRect(
  left: number,
  top: number,
  width: number,
  height: number,
): DOMRect {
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

/** 封装 `CommandPalette` 的按钮形变开关与退出态观测。 */
export function MorphCommandPaletteFixture({
  items,
}: {
  readonly items: readonly CommandPaletteItem[]
}) {
  const [open, setOpen] = useState(false)
  const [exited, setExited] = useState(false)
  const anchorRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)

  return (
    <div ref={anchorRef}>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => {
          setExited(false)
          setOpen(previous => !previous)
        }}
      >
        命令按钮
      </button>
      <CommandPalette
        open={open}
        morphAnchor={triggerRef.current}
        anchor={anchorRef.current}
        items={items}
        query=""
        activeIndex={0}
        onSelect={() => setOpen(false)}
        onActiveIndexChange={vi.fn()}
        onDismiss={() => setOpen(false)}
        onExited={() => setExited(true)}
      />
      <span data-testid="palette-exited">{String(exited)}</span>
    </div>
  )
}

/** 封装 `AnchoredPanel` 的形变开关、模拟外部 AntD 下拉弹层及退出态观测。 */
export function MorphAnchoredPanelFixture() {
  const [open, setOpen] = useState(false)
  const [exited, setExited] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)

  return (
    <div>
      <style>{`.panel-morph-sample { z-index: 120; background: rgb(32, 33, 38); border-radius: 12px; }`}</style>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => {
          setExited(false)
          setOpen(previous => !previous)
        }}
      >
        读数面板按钮
      </button>
      <AnchoredPanel
        open={open}
        anchor={open ? triggerRef.current : null}
        side="top"
        align="end"
        motion="morph"
        focusOnOpen
        className="panel-morph-sample"
        label="上下文占用"
        onDismiss={() => setOpen(false)}
        onExited={() => setExited(true)}
      >
        {open ? <span>上下文已用 1%</span> : null}
      </AnchoredPanel>
      <div className="ant-select-dropdown">
        <div role="option">ChatGPT</div>
      </div>
      <span data-testid="panel-exited">{String(exited)}</span>
    </div>
  )
}

/** 封装 `AnchoredMenu` 的形变菜单测试壳，可选注入层级样式与圆角参数。 */
export function MorphMenuFixture({ zIndex }: { readonly zIndex?: string }) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuClassName =
    zIndex !== undefined ? 'project-focus-menu z-layered-menu' : 'project-focus-menu'

  return (
    <div>
      {zIndex !== undefined && (
        <style>{`.z-layered-menu { z-index: ${zIndex}; border-radius: 15px; } .morph-anchor-btn { border-radius: 8px; }`}</style>
      )}
      <button
        ref={triggerRef}
        type="button"
        className="morph-anchor-btn"
        onClick={() => setOpen(previous => !previous)}
      >
        专注项目
      </button>
      <AnchoredMenu
        open={open}
        anchorRef={triggerRef}
        side="bottom"
        motion="morph"
        className={menuClassName}
        label="专注项目"
        onDismiss={() => setOpen(false)}
      >
        <button
          type="button"
          role="menuitemradio"
          aria-checked="true"
          onClick={() => setOpen(false)}
        >
          全部项目
        </button>
        <button
          type="button"
          role="menuitemradio"
          aria-checked="false"
          onClick={() => setOpen(false)}
        >
          测试项目
        </button>
      </AnchoredMenu>
    </div>
  )
}
