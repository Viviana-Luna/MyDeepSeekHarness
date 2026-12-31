/**
 * 主进程顶部标签溢出与滚动交互验收器：在隔离工作区批量打开多条真实会话标签，
 * 验证 1280/1800 明暗主题下的等宽通栏与渐隐边缘、Windows 滚轮横向滚动、滚轮单位/缩放手势、
 * 减少动态下的按钮翻页、Home/End 键盘聚焦与高对比度遮罩清理。
 * 退出时关闭全部新增测试标签并恢复原选中标签、窗口尺寸和媒体仿真。
 */
import type { BrowserWindow } from 'electron'
import { clickTrustedElement, emulateVerificationMedia } from './desktop-verifier.ts'
import { pollRenderer, waitForMediaFeature, waitForViewportSettled } from './verification-wait.ts'

const OVERFLOW_TAB_COUNT = 16

const OVERFLOW_VIEWPORTS = [
  { width: 1280, height: 800, scheme: 'dark' as const },
  { width: 1280, height: 800, scheme: 'light' as const },
  { width: 1800, height: 1000, scheme: 'dark' as const },
  { width: 1800, height: 1000, scheme: 'light' as const },
] as const

async function createAndOpenOverflowSessions(
  win: BrowserWindow,
  originalSessionId: string,
  addedSessionIds: string[],
): Promise<void> {
  /* oxlint-disable no-await-in-loop -- 依次创建并经由真实搜索弹窗打开每个标签，保证标签序确定。 */
  for (let index = 0; index < OVERFLOW_TAB_COUNT; index += 1) {
    const beforeCount = (await win.webContents.executeJavaScript(
      `document.querySelectorAll('.session-tab').length`,
    )) as number
    const title =
      index < 8 ? `标签 ${String(index + 1)}` : `连续打开的工作标签 ${String(index + 1)}`
    // 新建入口会复用空白会话，因此通过公开契约创建独立会话后再走真实搜索入口打开。
    const sessionId = (await win.webContents.executeJavaScript(`(async () => {
      const { items: workspaces } = await window.dshDesktop.host.call('listWorkspaces', {})
      const project = workspaces.find(item => item.sessionIds.includes(${JSON.stringify(originalSessionId)}))
      const { items: sessions } = await window.dshDesktop.host.call('listSessions', {})
      const current = sessions.find(item => item.sessionId === ${JSON.stringify(originalSessionId)})
      const created = project
        ? await window.dshDesktop.host.call('createSessionForWorkspace', { workspaceId: project.workspaceId })
        : await window.dshDesktop.host.call('createSession', { ...(current?.cwd ? { cwd: current.cwd } : {}) })
      await window.dshDesktop.host.call('renameSession', { sessionId: created.sessionId, title: ${JSON.stringify(title)} })
      return created.sessionId
    })()`)) as string
    addedSessionIds.push(sessionId)
    await clickTrustedElement(win, '.session-search-trigger')
    const found = await pollRenderer<boolean>(win, {
      probe: `(() => {
        const button = [...document.querySelectorAll('.session-search-result')]
          .find(node => node.querySelector('strong')?.textContent === ${JSON.stringify(title)})
        if (!button) return false
        button.id = 'verify-overflow-session'
        return true
      })()`,
      condition: 'state === true',
      timeoutMs: 3_000,
    })
    if (!found.ok) {
      throw new Error('多标签验收会话未出现在搜索结果中')
    }
    await clickTrustedElement(win, '#verify-overflow-session')
    const opened = await pollRenderer<boolean>(win, {
      probe: `document.querySelectorAll('.session-tab').length === ${String(beforeCount + 1)}
        && document.querySelector('.session-tab[aria-selected="true"]')?.dataset.sessionTab === ${JSON.stringify(sessionId)}`,
      condition: 'state === true',
      timeoutMs: 3_000,
    })
    if (!opened.ok) {
      throw new Error('多标签验收会话未打开')
    }
  }
  /* oxlint-enable no-await-in-loop */
}

async function verifyOverflowGeometryAcrossViewports(
  win: BrowserWindow,
  appearance: (scheme: 'light' | 'dark') => void,
  capture: (name: string) => Promise<void>,
): Promise<void> {
  /* oxlint-disable no-await-in-loop -- 同一窗口按尺寸与主题顺序采样几何布局并截图。 */
  for (const sample of OVERFLOW_VIEWPORTS) {
    win.setSize(sample.width, sample.height)
    appearance(sample.scheme)
    await waitForViewportSettled(win, { scheme: sample.scheme })
    await win.webContents.executeJavaScript(
      `document.querySelector('.session-tabs')?.scrollTo({ left: 0, behavior: 'instant' })`,
    )
    const polled = await pollRenderer<Record<string, boolean>>(win, {
      probe: `(() => {
        const frame = document.querySelector('.session-tabs-frame')
        const strip = frame?.querySelector('.session-tabs')
        const left = frame?.querySelector('.session-tab-scroll--left')
        const right = frame?.querySelector('.session-tab-scroll--right')
        if (!frame || !strip || !left || !right) return { mounted: false }
        const frameBox = frame.getBoundingClientRect()
        const stripBox = strip.getBoundingClientRect()
        const leftBox = left.getBoundingClientRect()
        const rightBox = right.getBoundingClientRect()
        const shells = [...strip.querySelectorAll('.session-tab-shell')]
        const stripStyle = getComputedStyle(strip)
        const available = strip.clientWidth - Number.parseFloat(stripStyle.paddingLeft) - Number.parseFloat(stripStyle.paddingRight)
        const expectedWidth = Math.max(96, available / shells.length)
        return {
          many: shells.length >= 18,
          overflow: strip.scrollWidth > strip.clientWidth,
          adaptive: shells.every(tab => Math.abs(tab.getBoundingClientRect().width - expectedWidth) < 1),
          density: shells.filter(tab => {
            const box = tab.getBoundingClientRect()
            return box.left >= stripBox.left && box.right <= stripBox.right
          }).length >= 6,
          rounded: Number.parseFloat(getComputedStyle(frame).borderRadius) === 16 && frameBox.height === 32,
          noCutLine: stripStyle.borderLeftWidth === '0px' && stripStyle.borderRightWidth === '0px',
          controls:
            leftBox.width === 28 &&
            rightBox.width === 28 &&
            leftBox.right <= stripBox.left &&
            rightBox.left >= stripBox.right &&
            leftBox.top >= frameBox.top &&
            rightBox.bottom <= frameBox.bottom,
          start: left.disabled && !right.disabled,
          fade: stripStyle.maskImage !== 'none',
          contained: frameBox.left >= 0 && frameBox.right <= innerWidth && document.documentElement.scrollWidth === innerWidth,
        }
      })()`,
      condition: 'Object.values(state).every(value => value === true)',
    })
    console.log('desktop-shell-verify-local: tab-overflow', {
      width: sample.width,
      scheme: sample.scheme,
      ...polled.value,
    })
    if (!polled.ok) {
      throw new Error(`多标签外框与滚动入口验收失败：${JSON.stringify(polled)}`)
    }
    await capture(`verify-tab-overflow-${String(sample.width)}-${sample.scheme}.png`)
  }
  /* oxlint-enable no-await-in-loop */
}

async function verifyWheelAndKeyboardNavigation(
  win: BrowserWindow,
  lastSessionId: string | undefined,
  capture: (name: string) => Promise<void>,
): Promise<void> {
  const stripCenter = (await win.webContents.executeJavaScript(`(() => {
    const box = document.querySelector('.session-tabs').getBoundingClientRect()
    return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) }
  })()`)) as { x: number; y: number }
  win.webContents.sendInputEvent({ type: 'mouseWheel', ...stripCenter, deltaX: 0, deltaY: -120 })
  const wheel = await pollRenderer<{ scrollLeft: number; selected: string | null }>(win, {
    probe: `({
      scrollLeft: document.querySelector('.session-tabs')?.scrollLeft ?? 0,
      selected: document.querySelector('.session-tab[aria-selected="true"]')?.dataset.sessionTab ?? null,
    })`,
    condition: `state.scrollLeft > 1 && state.selected === ${JSON.stringify(lastSessionId)}`,
    timeoutMs: 2_000,
  })
  if (!wheel.ok) {
    throw new Error(`Windows 普通滚轮未横向滚动标签，或误切换当前标签：${JSON.stringify(wheel)}`)
  }
  await capture('verify-tab-overflow-middle.png')
  const variants = (await win.webContents.executeJavaScript(`(() => {
    const strip = document.querySelector('.session-tabs')
    const check = (init, expected) => {
      strip.scrollTo({ left: 0, behavior: 'instant' })
      const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, ...init })
      strip.dispatchEvent(event)
      return expected
        ? strip.scrollLeft > 0 && event.defaultPrevented
        : strip.scrollLeft === 0 && !event.defaultPrevented
    }
    return {
      horizontal: check({ deltaX: 60 }, true),
      lines: check({ deltaY: 3, deltaMode: 1 }, true),
      pages: check({ deltaY: 1, deltaMode: 2 }, true),
      zoom: check({ deltaY: 120, ctrlKey: true }, false),
    }
  })()`)) as Record<string, boolean>
  if (Object.values(variants).some(passed => !passed)) {
    throw new Error(`标签滚轮方向、单位或缩放手势验收失败：${JSON.stringify(variants)}`)
  }
  await verifyReducedMotionAndKeyboardEnd(win, lastSessionId, capture)
  await verifyForcedColorsMaskCleared(win, capture)
  console.log('desktop-shell-verify-local: tab-overflow-input', {
    wheel: wheel.ok,
    ...variants,
    keyboard: true,
    end: true,
    accessible: true,
  })
}

async function verifyReducedMotionAndKeyboardEnd(
  win: BrowserWindow,
  lastSessionId: string | undefined,
  capture: (name: string) => Promise<void>,
): Promise<void> {
  await emulateVerificationMedia(win, [{ name: 'prefers-reduced-motion', value: 'reduce' }])
  await waitForMediaFeature(win, '(prefers-reduced-motion: reduce)')
  await clickTrustedElement(win, '.session-tab-scroll--right')
  const scrolledRight = await pollRenderer<number>(win, {
    probe: `document.querySelector('.session-tabs')?.scrollLeft ?? 0`,
    condition: 'state > 0',
    timeoutMs: 1_500,
  })
  if (!scrolledRight.ok) {
    throw new Error(`减少动态模式下滚动按钮无效：${JSON.stringify(scrolledRight)}`)
  }
  await win.webContents.executeJavaScript(`(() => {
    const tab = document.querySelector('.session-tab-unit:last-child .session-tab-shell:last-child .session-tab')
    tab.focus()
    tab.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }))
  })()`)
  const homeState = await pollRenderer<{
    focused: boolean
    scrollLeft: number
    selected: string | null
  }>(win, {
    probe: `(() => {
      const strip = document.querySelector('.session-tabs')
      const first = document.querySelector('.session-tab-unit:first-child .session-tab-shell:first-child .session-tab')
      return {
        focused: document.activeElement === first,
        scrollLeft: strip?.scrollLeft ?? 999,
        selected: document.querySelector('.session-tab[aria-selected="true"]')?.dataset.sessionTab ?? null,
      }
    })()`,
    condition: `state.focused && state.scrollLeft <= 1 && state.selected === ${JSON.stringify(lastSessionId)}`,
    timeoutMs: 2_000,
  })
  if (!homeState.ok) {
    throw new Error(`键盘浏览没有显示完整标签，或提前切换了会话：${JSON.stringify(homeState)}`)
  }
  await win.webContents.executeJavaScript(
    `document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }))`,
  )
  const endState = await pollRenderer<Record<string, unknown>>(win, {
    probe: `(() => {
      const strip = document.querySelector('.session-tabs')
      const tabBox = document.activeElement?.getBoundingClientRect()
      const stripBox = strip?.getBoundingClientRect()
      const rightDisabled = document.querySelector('.session-tab-scroll--right')?.disabled === true
      return {
        ok: Boolean(tabBox && stripBox) && tabBox.left >= stripBox.left && tabBox.right <= stripBox.right + 1 && rightDisabled,
        rightDisabled,
        tab: tabBox?.toJSON() ?? null,
        strip: stripBox?.toJSON() ?? null,
      }
    })()`,
    condition: 'state.ok === true',
    timeoutMs: 2_000,
  })
  if (!endState.ok) {
    throw new Error(`末尾标签未完整显示或右侧边界状态错误：${JSON.stringify(endState)}`)
  }
  await capture('verify-tab-overflow-end.png')
}

async function verifyForcedColorsMaskCleared(
  win: BrowserWindow,
  capture: (name: string) => Promise<void>,
): Promise<void> {
  await emulateVerificationMedia(win, [
    { name: 'forced-colors', value: 'active' },
    { name: 'prefers-reduced-motion', value: 'reduce' },
  ])
  await waitForMediaFeature(win, '(forced-colors: active)')
  const maskCleared = await pollRenderer<string>(win, {
    probe: `getComputedStyle(document.querySelector('.session-tabs')).maskImage`,
    condition: `state === 'none'`,
    timeoutMs: 1_500,
  })
  if (!maskCleared.ok) {
    throw new Error(`高对比度模式不应淡出标签文字：${JSON.stringify(maskCleared)}`)
  }
  await capture('verify-tab-overflow-accessible.png')
}

async function restoreOverflowTabs(
  win: BrowserWindow,
  addedSessionIds: readonly string[],
  originalSessionId: string,
  originalBounds: Electron.Rectangle,
): Promise<void> {
  await emulateVerificationMedia(win)
  await win.webContents.executeJavaScript(`(() => {
    for (const id of ${JSON.stringify(addedSessionIds.toReversed())}) {
      document.querySelector('.session-tab[data-session-tab=' + JSON.stringify(id) + ']')
        ?.parentElement?.querySelector('.session-tab-close')?.click()
    }
  })()`)
  await pollRenderer<boolean>(win, {
    probe: `${JSON.stringify(addedSessionIds)}.every(id => !document.querySelector('.session-tab[data-session-tab=' + JSON.stringify(id) + ']'))`,
    condition: 'state === true',
    timeoutMs: 2_500,
  })
  await win.webContents.executeJavaScript(
    `document.querySelector('.session-tab[data-session-tab=' + JSON.stringify(${JSON.stringify(originalSessionId)}) + ']')?.click()`,
  )
  win.setBounds(originalBounds)
  await waitForViewportSettled(win)
}

/**
 * 批量打开真实隔离会话标签并验收顶部标签溢出、滚动按钮、滚轮方向/缩放手势、键盘导航与无障碍降级。
 * 退出时清理全部新增标签并恢复原窗口位置尺寸与选中会话。
 */
export async function verifyTabOverflow(
  win: BrowserWindow,
  appearance: (scheme: 'light' | 'dark') => void,
  capture: (name: string) => Promise<void>,
): Promise<void> {
  const originalBounds = win.getBounds()
  const originalSessionId = (await win.webContents.executeJavaScript(
    `document.querySelector('.session-tab[aria-selected="true"]').dataset.sessionTab`,
  )) as string
  const addedSessionIds: string[] = []
  try {
    win.setSize(1280, 800)
    await waitForViewportSettled(win)
    await createAndOpenOverflowSessions(win, originalSessionId, addedSessionIds)
    await verifyOverflowGeometryAcrossViewports(win, appearance, capture)
    await verifyWheelAndKeyboardNavigation(win, addedSessionIds.at(-1), capture)
  } finally {
    await restoreOverflowTabs(win, addedSessionIds, originalSessionId, originalBounds)
  }
}
