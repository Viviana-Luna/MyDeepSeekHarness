/**
 * 应用内液态玻璃通知栈（基于 my-liquid-glass-ui GlassToaster）真实 Electron 验收器：
 * 运行在 Electron 主进程验收模式；覆盖通用设置停靠方位切换与实时预览、顶部安全避让、
 * 列表样式重置与角落关闭圆钮底色、多条堆叠展开（「收起 / 清空」）、待提权审批卡片、
 * 明暗与系统浅色模式玻璃色调一致性，以及减少透明/强制色彩无障碍降级。
 */
import { writeFileSync } from 'node:fs'
import { nativeTheme, type BrowserWindow } from 'electron'
import {
  captureVerifiedPage,
  clickTrustedElement,
  emulateVerificationMedia,
} from '../desktop-verifier.ts'
import { waitForNativeTheme } from '../host-verify-context.ts'
import { waitForSettingsDialogClosed } from './settings-pages-verifier.ts'
import type { LocalVerifyState } from './state.ts'

const BG_APPROVAL_SESSION_ID = 'verify-bg-approval-session'
const BG_APPROVAL_ID = 'verify-approval-1'
const BG_APPROVAL_KEY = 'approval:verify-approval-1'
const BG_QUESTION_SESSION_ID = 'verify-bg-question-session'
const BG_QUESTION_KEY = 'question:verify-question-1'

interface ToastDomMetrics {
  readonly position: string | null
  readonly listed: boolean
  readonly top: number
  readonly rightGap: number
  readonly left: number
  readonly count: number
  readonly listPaddingLeft: string | null
  readonly listStyleType: string | null
  readonly closeBg: string | null
  readonly toastTone: string | null
  readonly hasAllowBtn: boolean
  readonly hasRejectBtn: boolean
  readonly hasViewBtn: boolean
  readonly hasLessBtn: boolean
  readonly hasClearBtn: boolean
}

const READ_TOAST_METRICS_SCRIPT = `(() => {
  const region = document.querySelector('[data-slot="toast-region"]')
  if (!region) return null
  const rect = region.getBoundingClientRect()
  const list = region.querySelector('ol[data-slot="toast-list"]')
  const toasts = [...region.querySelectorAll('[data-glass-toast]')]
  const front = region.querySelector('[data-glass-toast][data-front]') ?? toasts[0] ?? null
  const closeBtn = front?.querySelector('button[data-slot="toast-close"]') ?? null
  const listStyle = list ? getComputedStyle(list) : null
  const closeStyle = closeBtn ? getComputedStyle(closeBtn) : null
  const btnText = btn => (btn.textContent || '').trim()
  const allButtons = [...region.querySelectorAll('button')]
  return {
    position: region.getAttribute('data-position'),
    listed: region.hasAttribute('data-listed'),
    top: Math.round(rect.top),
    rightGap: Math.round(window.innerWidth - rect.right),
    left: Math.round(rect.left),
    count: toasts.length,
    listPaddingLeft: listStyle?.paddingLeft ?? null,
    listStyleType: listStyle?.listStyleType ?? null,
    closeBg: closeStyle?.backgroundColor ?? null,
    toastTone: front?.getAttribute('data-glass-tone') ?? null,
    hasAllowBtn: allButtons.some(btn => btnText(btn) === '允许本次'),
    hasRejectBtn: allButtons.some(btn => btnText(btn) === '拒绝'),
    hasViewBtn: allButtons.some(btn => btnText(btn) === '前往查看'),
    hasLessBtn: Boolean(region.querySelector('[data-toast-head] button[aria-label="收起"]')),
    hasClearBtn: Boolean(region.querySelector('[data-toast-head] button[aria-label="清空"]')),
  }
})()`

async function sleep(ms: number): Promise<void> {
  await new Promise(resolve => {
    setTimeout(resolve, ms)
  })
}

async function readToastMetrics(win: BrowserWindow): Promise<ToastDomMetrics | null> {
  return (await win.webContents.executeJavaScript(
    READ_TOAST_METRICS_SCRIPT,
  )) as ToastDomMetrics | null
}

async function waitForToastCondition(
  win: BrowserWindow,
  predicate: (metrics: ToastDomMetrics) => boolean,
  description: string,
): Promise<ToastDomMetrics> {
  const deadline = Date.now() + 5_000
  let last: ToastDomMetrics | null = null
  /* oxlint-disable no-await-in-loop -- 串行轮询真实 DOM 状态并受 5 秒上限约束。 */
  while (Date.now() < deadline) {
    last = await readToastMetrics(win)
    if (last !== null && predicate(last)) return last
    await sleep(80)
  }
  /* oxlint-enable no-await-in-loop */
  throw new Error(`应用内通知验收超时（${description}）：${JSON.stringify(last)}`)
}

async function captureToastArtifact(state: LocalVerifyState, fileName: string): Promise<void> {
  await sleep(320)
  writeFileSync(
    state.bridge.artifactPath(fileName),
    (await captureVerifiedPage(state.bridge.win)).toPNG(),
  )
}

function sendSyntheticInteractions(state: LocalVerifyState, active: boolean): void {
  const { win, hostChannels } = state.bridge
  if (active) {
    win.webContents.send(hostChannels.sessionFrame, {
      type: 'session/interaction-requested',
      sessionId: BG_QUESTION_SESSION_ID,
      interaction: {
        kind: 'question',
        key: BG_QUESTION_KEY,
        questions: [
          {
            question: '是否继续执行部署前检查？',
            header: '确认',
            options: [
              { label: '继续', description: '立即执行检查' },
              { label: '取消', description: '暂不执行' },
            ],
            multiSelect: false,
          },
        ],
      },
    })
    win.webContents.send(hostChannels.sessionFrame, {
      type: 'session/interaction-requested',
      sessionId: BG_APPROVAL_SESSION_ID,
      interaction: {
        kind: 'approval',
        key: BG_APPROVAL_KEY,
        approvalId: BG_APPROVAL_ID,
        toolName: 'bash',
        reason: '执行构建前校验脚本',
        callId: 'verify-call-1',
      },
    })
    return
  }
  win.webContents.send(hostChannels.sessionFrame, {
    type: 'session/interaction-resolved',
    sessionId: BG_APPROVAL_SESSION_ID,
    resolution: {
      kind: 'approval',
      approvalId: BG_APPROVAL_ID,
      outcome: 'allowed-once',
    },
  })
  win.webContents.send(hostChannels.sessionFrame, {
    type: 'session/interaction-resolved',
    sessionId: BG_QUESTION_SESSION_ID,
    resolution: {
      kind: 'question',
      key: BG_QUESTION_KEY,
      outcome: 'cancelled',
    },
  })
}

async function verifyToastAccessibilityFallback(win: BrowserWindow): Promise<void> {
  if (!win.webContents.debugger.isAttached()) {
    win.webContents.debugger.attach('1.3')
  }
  const readFallback = `(() => {
    const toast = document.querySelector('[data-glass-toast][data-front]')
    if (!toast) return null
    const canvas = toast.querySelector(':scope > canvas')
    const toastStyle = getComputedStyle(toast)
    return {
      canvasDisplay: canvas ? getComputedStyle(canvas).display : 'none',
      backdropFilter: toastStyle.backdropFilter,
      bg: toastStyle.backgroundColor,
    }
  })()`
  try {
    await emulateVerificationMedia(win, [{ name: 'prefers-reduced-transparency', value: 'reduce' }])
    await sleep(120)
    const reduced = (await win.webContents.executeJavaScript(readFallback)) as {
      canvasDisplay: string
      backdropFilter: string
      bg: string
    } | null
    if (reduced === null || reduced.canvasDisplay !== 'none' || reduced.backdropFilter !== 'none') {
      throw new Error(`应用内通知减少透明降级异常：${JSON.stringify(reduced)}`)
    }
    await emulateVerificationMedia(win, [{ name: 'forced-colors', value: 'active' }])
    await sleep(120)
    const forced = (await win.webContents.executeJavaScript(readFallback)) as {
      canvasDisplay: string
      backdropFilter: string
      bg: string
    } | null
    if (forced === null || forced.canvasDisplay !== 'none') {
      throw new Error(`应用内通知强制色彩降级异常：${JSON.stringify(forced)}`)
    }
  } finally {
    await emulateVerificationMedia(win)
  }
}

async function verifyDarkModePileAndApproval(state: LocalVerifyState): Promise<void> {
  const { win, settingsController, settingsStore } = state.bridge
  nativeTheme.themeSource = 'dark'
  await waitForNativeTheme(win, 'dark')
  settingsController.publish(
    settingsStore.update({ colorScheme: 'dark', toastPosition: 'top-right' }),
  )
  await clickTrustedElement(win, '#open-settings')
  await clickTrustedElement(win, '.settings-nav__items > [role="menuitem"]:nth-child(1)')
  await win.webContents.executeJavaScript(
    `document.querySelector('[role="radiogroup"][aria-label="应用内通知位置"]')?.scrollIntoView({ block: 'center' })`,
  )
  await sleep(180)
  await clickTrustedElement(
    win,
    '[role="radiogroup"][aria-label="应用内通知位置"] [role="radio"]:nth-of-type(2)',
  )
  const centerMetrics = await waitForToastCondition(
    win,
    m => m.position === 'top-center' && m.count >= 1,
    '暗色设置页顶部居中预览',
  )
  if (
    centerMetrics.top < 44 ||
    centerMetrics.listPaddingLeft !== '0px' ||
    centerMetrics.listStyleType !== 'none' ||
    centerMetrics.closeBg === 'rgba(0, 0, 0, 0)' ||
    centerMetrics.closeBg === 'transparent'
  ) {
    throw new Error(`顶部居中通知样式或安全边距异常：${JSON.stringify(centerMetrics)}`)
  }
  await captureToastArtifact(state, 'verify-toast-dark-settings-center.png')

  await clickTrustedElement(
    win,
    '[role="radiogroup"][aria-label="应用内通知位置"] [role="radio"]:nth-of-type(1)',
  )
  await sleep(180)
  await clickTrustedElement(
    win,
    '[role="radiogroup"][aria-label="应用内通知位置"] [role="radio"]:nth-of-type(3)',
  )
  await sleep(160)
  // 此时顶部右侧通知浮于顶层，直接向当前聚焦在设置弹窗内的窗口发送 Escape 关闭设置，同时保留通知堆叠。
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
  await waitForSettingsDialogClosed(state)

  sendSyntheticInteractions(state, true)
  const pileMetrics = await waitForToastCondition(
    win,
    m => m.position === 'top-right' && m.count >= 2 && m.hasAllowBtn && m.hasRejectBtn,
    '暗色右上角多条堆叠与审批卡片',
  )
  if (pileMetrics.top < 44 || pileMetrics.rightGap < 12) {
    throw new Error(`右上角通知停靠位置异常：${JSON.stringify(pileMetrics)}`)
  }
  await captureToastArtifact(state, 'verify-toast-dark-pile.png')

  await win.webContents.executeJavaScript(`(() => {
    const front = document.querySelector('[data-glass-toast][data-front]')
    if (!front) return
    const rect = front.getBoundingClientRect()
    const x = rect.left + 32
    const y = rect.top + 20
    front.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: x, clientY: y }))
    front.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: x, clientY: y }))
  })()`)
  await waitForToastCondition(
    win,
    m => m.listed && m.hasLessBtn && m.hasClearBtn,
    '暗色点击展开列表并展示收起与清空按钮',
  )
  await captureToastArtifact(state, 'verify-toast-dark-expanded.png')
}

async function verifyLightModeAndCleanup(state: LocalVerifyState): Promise<void> {
  const { win, settingsController, settingsStore } = state.bridge
  nativeTheme.themeSource = 'light'
  await waitForNativeTheme(win, 'light')
  settingsController.publish(settingsStore.update({ colorScheme: 'light' }))
  await sleep(360)
  const lightMetrics = await waitForToastCondition(
    win,
    m => m.listed && (m.toastTone === null || m.toastTone === 'light'),
    '浅色主题玻璃色调同步',
  )
  await captureToastArtifact(state, 'verify-toast-light-expanded.png')

  // 验证系统配色在浅色 OS 下不会因 color-scheme: dark light 被误判为暗色玻璃。
  settingsController.publish(
    settingsStore.update({ colorScheme: 'system', toastPosition: 'top-left' }),
  )
  await sleep(360)
  const systemLightMetrics = await waitForToastCondition(
    win,
    m => m.position === 'top-left' && (m.toastTone === null || m.toastTone === 'light'),
    '系统浅色模式左上角停靠与浅色玻璃色调',
  )
  if (systemLightMetrics.left < 12) {
    throw new Error(`左上角通知停靠异常：${JSON.stringify(systemLightMetrics)}`)
  }
  await captureToastArtifact(state, 'verify-toast-light-top-left.png')
  await verifyToastAccessibilityFallback(win)

  sendSyntheticInteractions(state, false)
  await waitForToastCondition(win, m => !m.hasAllowBtn, '审批处理后自动回收对应审批通知')
  await win.webContents.executeJavaScript(
    `document.querySelector('[data-toast-head] button[aria-label="清空"]')?.click()`,
  )
  await sleep(260)
  console.log('desktop-shell-verify-local: in-app-notifications', {
    lightTone: lightMetrics.toastTone,
    systemLightTone: systemLightMetrics.toastTone,
    topLeftLeft: systemLightMetrics.left,
    inAppNotificationsReady: true,
  })
}

/** 运行基于 GlassToaster 的应用内通知真机验收，并在结束后恢复默认主题与停靠方位。 */
export async function verifyInAppNotificationToaster(state: LocalVerifyState): Promise<void> {
  const { settingsController, settingsStore } = state.bridge
  const previousTheme = nativeTheme.themeSource
  try {
    await verifyDarkModePileAndApproval(state)
    await verifyLightModeAndCleanup(state)
  } finally {
    sendSyntheticInteractions(state, false)
    settingsController.publish(
      settingsStore.update({ colorScheme: 'system', toastPosition: 'top-right' }),
    )
    nativeTheme.themeSource = previousTheme
  }
}
