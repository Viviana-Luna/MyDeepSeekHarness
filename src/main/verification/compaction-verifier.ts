/**
 * 主进程上下文占用与压缩读数验收器：向隔离会话注入超窗占用、原生压缩等待、
 * 压缩恢复与压缩失败事件，在多尺寸、明暗主题与无障碍降级下验证仪表盘圆环、弹窗布局与错误横幅。
 * 退出时关闭弹窗、重置媒体仿真、恢复窗口尺寸并复原基线投影，不写入真实用户会话。
 */
import type { BrowserWindow } from 'electron'
import type { PluginProjectionSnapshot } from '../../shared/plugin-projections.ts'
import type { DesktopSessionFrame } from '../../shared/session-live.ts'
import { clickTrustedElement, emulateVerificationMedia } from './desktop-verifier.ts'
import { readVerificationProjection } from './session-projection-fixture.ts'
import { pollRenderer, waitForMediaFeature, waitForViewportSettled } from './verification-wait.ts'

interface CompactionViewportSample {
  readonly width: number
  readonly height: number
  readonly scheme: 'light' | 'dark'
}

interface CompactionContext {
  readonly win: BrowserWindow
  readonly sessionId: string
  readonly baseline: PluginProjectionSnapshot
  readonly emit: (frame: DesktopSessionFrame) => void
  readonly appearance: (scheme: 'light' | 'dark') => void
  readonly capture: (name: string) => Promise<void>
}

const CONTEXT_PANEL_SELECTOR = '[role="dialog"][aria-label="上下文占用"]'

const COMPACTION_SAMPLES: readonly CompactionViewportSample[] = [
  { width: 1280, height: 800, scheme: 'light' },
  { width: 1280, height: 800, scheme: 'dark' },
  { width: 1800, height: 1000, scheme: 'light' },
  { width: 1800, height: 1000, scheme: 'dark' },
]

const ACCESSIBLE_FALLBACK_MODES = [
  {
    name: 'accessible',
    query: '(forced-colors: active)',
    features: [
      { name: 'forced-colors', value: 'active' },
      { name: 'prefers-reduced-motion', value: 'reduce' },
    ],
  },
  {
    name: 'solid',
    query: '(prefers-reduced-transparency: reduce)',
    features: [{ name: 'prefers-reduced-transparency', value: 'reduce' }],
  },
] as const

function emitContextPressure(
  context: CompactionContext,
  pressure: Record<string, number | boolean>,
): void {
  context.emit({
    type: 'session/plugin-projections',
    sessionId: context.sessionId,
    change: {
      ...context.baseline,
      kind: 'snapshot',
      values: {
        ...context.baseline.values,
        contextPressure: pressure,
        contextBreakdown: { systemTokens: 700, toolsTokens: 800, messageTokens: 395_000 },
      },
      omitted: 0,
    },
  })
}

async function verifyOverflowReading(
  context: CompactionContext,
  sample: CompactionViewportSample,
): Promise<void> {
  await clickTrustedElement(
    context.win,
    '[data-composer-readings] button[aria-label="上下文占用 145%"]',
  )
  const overflowPolled = await pollRenderer<{
    percent: boolean
    warning: boolean
    arc: number[] | null
    length: number | null
  }>(context.win, {
    probe: `(() => {
      const panel = document.querySelector(${JSON.stringify(CONTEXT_PANEL_SELECTOR)})
      const ring = document.querySelector('[data-composer-readings] button[aria-label="上下文占用 145%"] circle[stroke-dasharray]')
      const arc = ring?.getAttribute('stroke-dasharray')?.split(' ').map(Number)
      return {
        percent: panel?.textContent.includes('上下文已用 145%') === true,
        warning: panel?.textContent.includes('超过标称窗口') === true,
        // 按 SVG 真实圆周核对封顶圆环，避免将路径估算长度误判为整圈。
        arc: arc ?? null,
        length: ring instanceof SVGCircleElement ? 2 * Math.PI * ring.r.baseVal.value : null,
      }
    })()`,
    condition:
      'state.percent && state.warning && state.arc?.length === 2 && state.arc[0] === state.arc[1] && state.length !== null && Math.abs(state.arc[0] - state.length) < 0.1',
  })
  console.log('desktop-shell-verify-local: compaction-overflow', overflowPolled.value)
  if (!overflowPolled.ok) {
    throw new Error(`超窗读数未显示 145% 或图形未封顶：${JSON.stringify(overflowPolled)}`)
  }
  await context.capture(`verify-compaction-overflow-${String(sample.width)}-${sample.scheme}.png`)
}

async function verifyWaitingAccessibleFallbacks(context: CompactionContext): Promise<void> {
  /* oxlint-disable no-await-in-loop -- 同一窗口按顺序切换强制色彩与减少透明度降级并截图。 */
  for (const mode of ACCESSIBLE_FALLBACK_MODES) {
    await emulateVerificationMedia(context.win, [...mode.features])
    await waitForMediaFeature(context.win, mode.query)
    const visible = await pollRenderer<{ visible: boolean; hasText: boolean }>(context.win, {
      probe: `(() => {
        const node = document.querySelector(${JSON.stringify(CONTEXT_PANEL_SELECTOR)})
        return {
          visible: node?.checkVisibility() === true,
          hasText: node?.textContent.includes('等待更新') === true,
        }
      })()`,
      condition: 'state.visible && state.hasText',
      timeoutMs: 1_500,
    })
    if (!visible.ok) {
      throw new Error(`压缩读数在无障碍降级下不可见：${JSON.stringify(visible)}`)
    }
    await context.capture(`verify-compaction-${mode.name}.png`)
  }
  /* oxlint-enable no-await-in-loop */
  await emulateVerificationMedia(context.win)
}

async function verifyRecoveredReading(context: CompactionContext): Promise<void> {
  emitContextPressure(context, {
    projectedTokens: 2_000,
    contextWindow: 272_000,
    nativeCompaction: true,
  })
  const recovered = await pollRenderer<{ ok: boolean; text: string }>(context.win, {
    probe: `(() => {
      const text = document.querySelector(${JSON.stringify(CONTEXT_PANEL_SELECTOR)})?.textContent ?? ''
      return {
        ok:
          text.includes('上下文已用 1%') &&
          !text.includes('等待更新') &&
          text.includes('~395K') &&
          text.includes('本地历史不会全部重发'),
        text: text.slice(0, 240),
      }
    })()`,
    condition: 'state.ok === true',
  })
  if (!recovered.ok) {
    throw new Error(`原生压缩后的有效占用未替换等待状态：${JSON.stringify(recovered)}`)
  }
  await clickTrustedElement(
    context.win,
    '[data-composer-readings] button[aria-label="上下文占用 1%"]',
  )
}

async function verifyWaitingAndRecoveredReadings(
  context: CompactionContext,
  sample: CompactionViewportSample,
): Promise<void> {
  emitContextPressure(context, {
    projectedTokens: 395_000,
    contextWindow: 272_000,
    nativeCompaction: true,
    awaitingUsage: true,
  })
  const waiting = await pollRenderer<Record<string, unknown>>(context.win, {
    probe: `(() => {
      const panel = document.querySelector(${JSON.stringify(CONTEXT_PANEL_SELECTOR)})
      if (!panel) return { ok: false, missing: true }
      const rect = panel.getBoundingClientRect()
      const style = getComputedStyle(panel)
      const text = panel.textContent ?? ''
      const hasButton = Boolean(document.querySelector('[data-composer-readings] button[aria-label="请求占用等待更新"]'))
      const ok =
        text.includes('请求占用：等待更新') &&
        !text.includes('145%') &&
        text.includes('本地保留历史与配置（估算，非请求占用）') &&
        text.includes('~395K') &&
        hasButton &&
        rect.top >= 0 &&
        rect.right <= innerWidth &&
        rect.bottom < innerHeight &&
        panel.scrollWidth <= panel.clientWidth + 1 &&
        Number.parseFloat(style.borderTopWidth) > 0 &&
        style.borderTopStyle !== 'none' &&
        style.backgroundColor !== 'rgba(0, 0, 0, 0)'
      return {
        ok,
        hasButton,
        rect: rect.toJSON(),
        innerWidth,
        innerHeight,
        scrollWidth: panel.scrollWidth,
        clientWidth: panel.clientWidth,
        borderTopWidth: style.borderTopWidth,
        borderTopStyle: style.borderTopStyle,
        backgroundColor: style.backgroundColor,
      }
    })()`,
    condition: 'state.ok === true',
  })
  if (!waiting.ok) {
    throw new Error(
      `原生压缩等待状态、历史区分、面板描边或布局验收失败：${JSON.stringify(waiting)}`,
    )
  }
  await context.capture(`verify-compaction-waiting-${String(sample.width)}-${sample.scheme}.png`)
  if (sample.width === 1280 && sample.scheme === 'dark') {
    await verifyWaitingAccessibleFallbacks(context)
  }
  await verifyRecoveredReading(context)
}

async function verifyCompactionFailureMessage(context: CompactionContext): Promise<void> {
  context.emit({
    type: 'session/event',
    sessionId: context.sessionId,
    event: {
      type: 'compaction/end',
      seq: 800_001,
      time: Date.now(),
      data: {
        turn: 1,
        error: '隔离验收：摘要参数不支持',
        failure: { code: 'UNSUPPORTED_OPTION', message: '摘要参数不支持' },
      },
    },
  })
  context.emit({
    type: 'session/event',
    sessionId: context.sessionId,
    event: {
      type: 'turn/end',
      seq: 800_002,
      time: Date.now(),
      data: {
        turn: 1,
        reason: {
          kind: 'error',
          error: {
            code: 'COMPACTION_BLOCKED',
            message: '已停止本轮请求。会话和工具结果已保留，请修正压缩配置后继续。',
          },
        },
      },
    },
  })
  const failure = await pollRenderer<{ ok: boolean; snippet: string }>(context.win, {
    probe: `(() => {
      const text = document.querySelector('#conversation-view')?.textContent ?? ''
      return {
        ok: text.includes('上下文压缩失败：隔离验收：摘要参数不支持') && text.includes('会话和工具结果已保留'),
        snippet: text.slice(-240),
      }
    })()`,
    condition: 'state.ok === true',
  })
  if (!failure.ok) {
    throw new Error(`压缩失败及恢复方式未进入真实对话视图：${JSON.stringify(failure)}`)
  }
  await context.capture('verify-compaction-failure.png')
}

async function restoreCompactionState(
  context: CompactionContext,
  originalSize: readonly number[],
): Promise<void> {
  await context.win.webContents.executeJavaScript(
    `document.querySelector(${JSON.stringify(CONTEXT_PANEL_SELECTOR)}) && document.querySelector('[data-composer-readings] button[aria-expanded="true"]')?.click()`,
  )
  await emulateVerificationMedia(context.win)
  context.win.setSize(originalSize[0] ?? 1280, originalSize[1] ?? 800)
  context.emit({
    type: 'session/plugin-projections',
    sessionId: context.sessionId,
    change: {
      ...context.baseline,
      kind: 'snapshot',
      values: {
        ...context.baseline.values,
        contextPressure: { projectedTokens: 3_900, contextWindow: 128_000 },
        contextBreakdown: { systemTokens: 700, toolsTokens: 800, messageTokens: 2_100 },
      },
      omitted: 0,
    },
  })
  await waitForViewportSettled(context.win)
}

/**
 * 仅向隔离验收会话注入上下文压力投影与压缩失败事件，核对超窗圆环封顶、等待更新、恢复与错误提示。
 * 参数采用具名元组保留既有 5 参数调用契约；结束时自动恢复窗口尺寸、媒体仿真与基线投影。
 */
export async function verifyCompactionReadings(
  ...args: [
    win: BrowserWindow,
    sessionId: string,
    emit: (frame: DesktopSessionFrame) => void,
    appearance: (scheme: 'light' | 'dark') => void,
    capture: (name: string) => Promise<void>,
  ]
): Promise<void> {
  const [win, sessionId, emit, appearance, capture] = args
  const originalSize = win.getSize()
  const baseline = await readVerificationProjection(win, sessionId)
  const context: CompactionContext = { win, sessionId, baseline, emit, appearance, capture }
  try {
    /* oxlint-disable no-await-in-loop -- 同一窗口按尺寸、明暗主题和状态阶段顺序验收。 */
    for (const sample of COMPACTION_SAMPLES) {
      win.setSize(sample.width, sample.height)
      appearance(sample.scheme)
      emitContextPressure(context, { projectedTokens: 395_000, contextWindow: 272_000 })
      await waitForViewportSettled(win, { scheme: sample.scheme })
      await verifyOverflowReading(context, sample)
      await verifyWaitingAndRecoveredReadings(context, sample)
    }
    /* oxlint-enable no-await-in-loop */
    await verifyCompactionFailureMessage(context)
    console.log('desktop-shell-verify-local: compaction-readings', {
      overflow: true,
      waiting: true,
      fresh: true,
      failure: true,
    })
  } finally {
    await restoreCompactionState(context, originalSize)
  }
}
