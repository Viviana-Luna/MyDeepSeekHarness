/**
 * 底部「后台命令」液态玻璃浮层真实 Electron 验收模块：运行在主进程验收模式。
 * 注入合成任务快照（不启动子进程、不写入用户会话），在明暗主题、多窗口尺寸及无障碍降级下
 * 校验弹层层级（压盖输入卡片且命中指针事件）、液态玻璃表面、排序与二次确认停止交互。
 */
import type { BrowserWindow } from 'electron'
import { DESKTOP_JOBS_CHANNELS, type DesktopJobSummary } from '../../shared/command-jobs.ts'
import { emulateVerificationMedia } from './desktop-verifier.ts'
import { pollRenderer, waitForMediaFeature, waitForViewportSettled } from './verification-wait.ts'

/** 后台命令弹层验收选项。 */
export interface BackgroundJobsPopupVerifyOptions {
  readonly win: BrowserWindow
  readonly appearance: (scheme: 'light' | 'dark') => void
  readonly capture: (name: string) => Promise<void>
}

interface BackgroundJobsAudit {
  readonly open: boolean
  readonly zIndexOk: boolean
  readonly glassReady: boolean
  readonly inViewport: boolean
  readonly aboveTrigger: boolean
  readonly overlapsComposer: boolean
  readonly hitTestTopmost: boolean
  readonly activeOnly: boolean
  readonly bounded: boolean
}

function buildSyntheticJobs(now: number): readonly DesktopJobSummary[] {
  return [
    {
      id: 'verify-job-killed',
      kind: 'pwsh',
      label: 'node .\\deepseek-safety-test\\chat-ui\\server.mjs',
      status: 'killed',
      startedAt: now - 26 * 60_000 - 7_000,
      finishedAt: now - 3_000,
      outputTotal: 128,
      outputEarliest: 0,
    },
    {
      id: 'verify-job-running',
      kind: 'pwsh',
      label: 'node .\\deepseek-safety-test\\chat-ui\\server.mjs',
      status: 'running',
      startedAt: now - 9 * 60_000 - 21_000,
      outputTotal: 512,
      outputEarliest: 0,
    },
  ]
}

async function setComposerSampleText(win: BrowserWindow, text: string): Promise<void> {
  await win.webContents.executeJavaScript(`(() => {
    const textarea = document.querySelector('#composer')
    if (!(textarea instanceof HTMLTextAreaElement)) return
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
    setter?.call(textarea, ${JSON.stringify(text)})
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
}

async function openBackgroundJobsDialog(win: BrowserWindow): Promise<void> {
  const triggerReady = await pollRenderer<boolean>(win, {
    probe: `document.querySelector('[data-composer-readings="true"] button[aria-label="后台命令 · 1 运行中"]') instanceof HTMLButtonElement`,
    condition: 'state === true',
    timeoutMs: 3_000,
  })
  if (!triggerReady.ok) {
    throw new Error('后台命令入口胶囊未按任务快照显示。')
  }
  await win.webContents.executeJavaScript(`(() => {
    const dialog = document.querySelector('[role="dialog"][aria-label="后台命令列表"]')
    if (dialog !== null) return
    const button = document.querySelector('[data-composer-readings="true"] button[aria-label="后台命令 · 1 运行中"]')
    if (button instanceof HTMLButtonElement) button.click()
  })()`)
}

async function auditDialogLayoutAndHitTest(win: BrowserWindow): Promise<BackgroundJobsAudit> {
  const polled = await pollRenderer<BackgroundJobsAudit>(win, {
    probe: `(() => {
      const dialog = document.querySelector('[role="dialog"][aria-label="后台命令列表"]')
      const trigger = document.querySelector('[data-composer-readings="true"] button[aria-label="后台命令 · 1 运行中"]')
      const card = document.querySelector('.main-island .composer-card')
      if (!(dialog instanceof HTMLElement) || !(trigger instanceof HTMLElement) || !(card instanceof HTMLElement)) {
        return { open: false, zIndexOk: false, glassReady: false, inViewport: false, aboveTrigger: false, overlapsComposer: false, hitTestTopmost: false, activeOnly: false, bounded: false }
      }
      const style = getComputedStyle(dialog)
      const rect = dialog.getBoundingClientRect()
      const triggerRect = trigger.getBoundingClientRect()
      const cardRect = card.getBoundingClientRect()
      const overlapTop = Math.max(rect.top, cardRect.top)
      const overlapBottom = Math.min(rect.bottom, cardRect.bottom)
      const overlapLeft = Math.max(rect.left, cardRect.left)
      const overlapRight = Math.min(rect.right, cardRect.right)
      const overlapsComposer = overlapBottom - overlapTop > 12 && overlapRight - overlapLeft > 12
      const hitX = (overlapLeft + overlapRight) / 2
      const hitY = (overlapTop + overlapBottom) / 2
      const hitEl = overlapsComposer ? document.elementFromPoint(hitX, hitY) : null
      const items = [...dialog.querySelectorAll('li')]
      const backdrop = style.backdropFilter || style.webkitBackdropFilter || ''
      const morphSettled = dialog.dataset.menuMorph !== 'active'
      return {
        open: style.visibility === 'visible' && morphSettled,
        zIndexOk: Number(style.zIndex) >= 120,
        glassReady: backdrop.includes('blur(') && style.backgroundImage.includes('gradient('),
        inViewport: rect.top >= 7 && rect.left >= 7 && rect.right <= innerWidth - 7 && rect.bottom <= innerHeight - 7,
        aboveTrigger: rect.bottom <= triggerRect.top + 1,
        overlapsComposer,
        hitTestTopmost: hitEl !== null && dialog.contains(hitEl),
        activeOnly: items.length === 1 && Boolean(items[0]?.textContent?.includes('运行中')) && !dialog.textContent?.includes('已终止'),
        bounded: dialog.scrollHeight <= dialog.clientHeight + 1,
      }
    })()`,
    condition: 'Object.values(state).every(value => value === true)',
    timeoutMs: 3_000,
  })
  if (!polled.ok) {
    throw new Error(`后台命令浮层渲染与层级验收失败：${JSON.stringify(polled.value)}`)
  }
  return polled.value
}

async function verifyStopConfirmationAndAccessibility(
  win: BrowserWindow,
  capture: (name: string) => Promise<void>,
): Promise<void> {
  await win.webContents.executeJavaScript(`(() => {
    const stopBtn = document.querySelector('[role="dialog"][aria-label="后台命令列表"] button[aria-label^="停止后台命令"]')
    if (stopBtn instanceof HTMLButtonElement) stopBtn.click()
  })()`)
  const confirmReady = await pollRenderer<boolean>(win, {
    probe: `(() => {
      const dialog = document.querySelector('[role="dialog"][aria-label="后台命令列表"]')
      const confirm = dialog?.querySelector('[role="alertdialog"][aria-label="确认停止后台命令"]')
      if (!(dialog instanceof HTMLElement) || !(confirm instanceof HTMLElement)) return false
      const confirmRect = confirm.getBoundingClientRect()
      return confirmRect.height >= 28 && dialog.scrollHeight <= dialog.clientHeight + 1
    })()`,
    condition: 'state === true',
    timeoutMs: 2_000,
  })
  if (!confirmReady.ok) throw new Error('后台命令二次确认停止条未正常展开或发生内容裁切。')
  await win.webContents.executeJavaScript(
    'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))',
  )
  await capture('verify-background-jobs-confirm.png')

  await emulateVerificationMedia(win, [
    { name: 'prefers-reduced-transparency', value: 'reduce' },
    { name: 'prefers-reduced-motion', value: 'reduce' },
    { name: 'forced-colors', value: 'active' },
  ])
  await waitForMediaFeature(win, '(forced-colors: active)')
  const accessible = await pollRenderer<{ ok: boolean; backdrop: string; transition: string }>(
    win,
    {
      probe: `(() => {
      const dialog = document.querySelector('[role="dialog"][aria-label="后台命令列表"]')
      const stopBtn = dialog?.querySelector('button[aria-label^="停止后台命令"]')
      if (!(dialog instanceof HTMLElement) || !(stopBtn instanceof HTMLElement)) {
        return { ok: false, backdrop: '', transition: '' }
      }
      const backdrop = getComputedStyle(dialog).backdropFilter || 'none'
      const transition = getComputedStyle(stopBtn).transitionDuration
      return { ok: backdrop === 'none' && transition === '0s', backdrop, transition }
    })()`,
      condition: 'state.ok === true',
      timeoutMs: 2_000,
    },
  )
  if (!accessible.ok) {
    throw new Error(`后台命令浮层无障碍降级未生效：${JSON.stringify(accessible.value)}`)
  }
}

/** 验收输入区底部「后台命令」入口与液态玻璃浮层的层级、排版、明暗主题与无障碍降级。 */
export async function verifyBackgroundJobsPopup(
  options: BackgroundJobsPopupVerifyOptions,
): Promise<void> {
  const { win, appearance, capture } = options
  const originalBounds = win.getBounds()
  win.webContents.send(DESKTOP_JOBS_CHANNELS.event, {
    type: 'snapshot',
    jobs: buildSyntheticJobs(Date.now()),
  })
  try {
    await setComposerSampleText(win, '验证后台命令液态玻璃浮层稳稳覆盖在输入框上方，文字不穿透')
    await openBackgroundJobsDialog(win)
    /* oxlint-disable no-await-in-loop -- 同一窗口按尺寸与主题串行采样验证。 */
    for (const width of [1280, 1800]) {
      for (const scheme of ['dark', 'light'] as const) {
        win.setSize(width, width === 1280 ? 800 : 1000)
        appearance(scheme)
        await waitForViewportSettled(win, { scheme })
        await openBackgroundJobsDialog(win)
        const audit = await auditDialogLayoutAndHitTest(win)
        console.log('desktop-shell-verify-local: background-jobs-popup', {
          width,
          scheme,
          ...audit,
        })
        await capture(`verify-background-jobs-${width}-${scheme}.png`)
      }
    }
    /* oxlint-enable no-await-in-loop */
    await verifyStopConfirmationAndAccessibility(win, capture)
  } finally {
    await emulateVerificationMedia(win)
    await win.webContents.executeJavaScript(`(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })()`)
    win.webContents.send(DESKTOP_JOBS_CHANNELS.event, { type: 'snapshot', jobs: [] })
    await setComposerSampleText(win, '')
    win.setBounds(originalBounds)
    await waitForViewportSettled(win)
  }
}
