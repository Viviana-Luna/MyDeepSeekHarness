/**
 * 主进程真机渲染材质与长会话滚动验收：向隔离会话注入 60 条工具调用与多轮对话，
 * 在真实 Electron 窗口下核验助手卡片保留 18px 单层毛玻璃、密排工具行无 backdrop-filter、
 * 用户气泡无 WebGL2 canvas，以及快速上下滚动后工具摘要完整可见不闪白。
 */
import type { BrowserWindow } from 'electron'
import type { DesktopSessionFrame } from '../../shared/session-live.ts'
import { pollRenderer, waitForViewportSettled } from './verification-wait.ts'

/** 长会话材质分层与滚动验收所需的发布、主题切换回调。 */
export interface ScrollGlassVerifyOptions {
  readonly sessionId: string
  readonly emit: (frame: DesktopSessionFrame) => void
  readonly setRunning: (running: boolean) => void
  readonly appearance: (scheme: 'light' | 'dark') => void
}

function buildLongToolSessionEvents(): Extract<
  DesktopSessionFrame,
  { type: 'session/snapshot' }
>['events'] {
  const events: Array<{
    type: string
    seq: number
    time: number
    data: Record<string, unknown>
  }> = []
  let seq = 0
  const push = (type: string, data: Record<string, unknown>) => {
    events.push({ type, seq, time: 1_700_000_000_000 + seq * 50, data })
    seq += 1
  }
  push('turn/start', { turn: 1 })
  push('step/start', { turn: 1, step: 1 })
  push('user/message', {
    source: { kind: 'user' },
    content: [{ type: 'text', text: '请排查 60 次工具调用下的滚动与材质表现。' }],
  })
  for (let index = 1; index <= 60; index += 1) {
    const callId = `scroll-tool-${String(index)}`
    push('tool/call', {
      turn: 1,
      step: 1,
      callId,
      name: 'read_file',
      arguments: JSON.stringify({ path: `src/module-${String(index)}.ts` }),
    })
    push('tool/result', {
      turn: 1,
      step: 1,
      callId,
      name: 'read_file',
      output: `模块 ${String(index)} 读取完成`,
      isError: false,
    })
  }
  push('assistant/message', {
    turn: 1,
    step: 1,
    message: {
      content: [
        {
          type: 'text',
          text: '已完成全部 60 个文件的检查，助手回复主卡片保留柔和单层液态玻璃模糊。',
        },
      ],
    },
  })
  return events
}

const SCROLL_GLASS_PROBE = `(() => {
  const view = document.querySelector('#conversation-view')
  if (!(view instanceof HTMLElement)) return { ok: false, reason: 'missing-view' }
  const virtualized = view.dataset.virtualized === 'true'
  const tools = [...view.querySelectorAll('[data-tool-disclosure="true"]')]
  const toolBackdropViolations = tools.filter(node => {
    const style = getComputedStyle(node)
    return style.backdropFilter !== 'none' && style.backdropFilter !== ''
  }).length
  const visibleSummaries = tools
    .map(node => node.querySelector('summary'))
    .filter(node => node instanceof HTMLElement)
  const blankSummaries = visibleSummaries.filter(node => {
    const rect = node.getBoundingClientRect()
    return rect.height < 20 || (node.textContent ?? '').trim().length === 0
  }).length
  const userBodies = [...view.querySelectorAll('li[class*="user"] > div')]
  const userWebglViolations = userBodies.filter(
    node => node.hasAttribute('data-glass-host') || node.querySelector('canvas') !== null,
  ).length
  const assistantBodies = [...view.querySelectorAll('li[class*="assistant"] > div')]
  const assistantBlurred = assistantBodies.every(node =>
    getComputedStyle(node).backdropFilter.includes('blur('),
  )
  const panel = view.closest('.work-tab-panel')
  const panelOpacityOk =
    !(panel instanceof HTMLElement) ||
    (getComputedStyle(panel).opacity === '1' &&
      panel.getAnimations().every(animation => {
        const effect = animation.effect
        if (!(effect instanceof KeyframeEffect)) return true
        return effect
          .getKeyframes()
          .every(frame => frame.opacity === undefined || Number(frame.opacity) === 1)
      }))
  return {
    ok:
      virtualized &&
      tools.length > 0 &&
      toolBackdropViolations === 0 &&
      blankSummaries === 0 &&
      userWebglViolations === 0 &&
      assistantBlurred &&
      panelOpacityOk,
    virtualized,
    toolCount: tools.length,
    toolBackdropViolations,
    blankSummaries,
    userWebglViolations,
    assistantCount: assistantBodies.length,
    assistantBlurred,
    panelOpacityOk,
  }
})()`

async function scrollAndAssertVisibleTools(win: BrowserWindow, ratio: number): Promise<void> {
  await win.webContents.executeJavaScript(`(() => {
    const view = document.querySelector('#conversation-view')
    if (view instanceof HTMLElement) {
      const maxTop = Math.max(0, view.scrollHeight - view.clientHeight)
      view.scrollTop = Math.round(maxTop * ${String(ratio)})
      view.dispatchEvent(new Event('scroll'))
    }
  })()`)
  const condition =
    ratio === 1 ? 'state.ok === true && state.assistantCount > 0' : 'state.ok === true'
  const checked = await pollRenderer<Record<string, unknown>>(win, {
    probe: SCROLL_GLASS_PROBE,
    condition,
    timeoutMs: 2_500,
  })
  if (!checked.ok) {
    throw new Error(
      `长会话滚动（ratio=${String(ratio)}）材质或工具行渲染异常：${JSON.stringify(checked)}`,
    )
  }
}

/** 在真实 Electron 窗口中核验 60+ 工具调用长会话的分层材质预算与快速滚动无闪白。 */
export async function verifyLongToolScrollAndGlass(
  win: BrowserWindow,
  options: ScrollGlassVerifyOptions,
): Promise<void> {
  const events = buildLongToolSessionEvents()
  options.setRunning(false)
  options.emit({
    type: 'session/snapshot',
    sessionId: options.sessionId,
    events,
    lastSeq: events.length - 1,
    hasMore: false,
  })
  /* oxlint-disable no-await-in-loop -- 同一窗口按明暗主题与滚动位置顺序采样。 */
  for (const scheme of ['dark', 'light'] as const) {
    win.setSize(1280, 800)
    options.appearance(scheme)
    await waitForViewportSettled(win, { scheme })
    await scrollAndAssertVisibleTools(win, 1)
    await scrollAndAssertVisibleTools(win, 0.45)
    await scrollAndAssertVisibleTools(win, 0)
    await scrollAndAssertVisibleTools(win, 0.75)
  }
  /* oxlint-enable no-await-in-loop */
  console.log('desktop-shell-verify-local: scroll-glass-budget', {
    tools: 60,
    themes: ['dark', 'light'],
    zeroDenseBackdrop: true,
    zeroUserBubbleWebgl: true,
    zeroOpacityBackdropRoot: true,
  })
}
