/**
 * 主进程验收用会话投影夹具：读取隔离会话的真实投影游标，并以同游标快照补入底部读数样本。
 * 仅向调用方回调发射渲染帧，不修改底层会话日志，也不持有需释放的持久资源。
 */
import type { BrowserWindow } from 'electron'
import type { PluginProjectionSnapshot } from '../../shared/plugin-projections.ts'
import type { DesktopSessionFrame } from '../../shared/session-live.ts'
import { pollRenderer } from './verification-wait.ts'

const SAMPLE_COMPOSER_READINGS = Object.freeze({
  tokenUsage: {
    uncachedInputTokens: 1_200,
    cacheReadTokens: 9_000,
    cacheWriteTokens: 0,
    outputTokens: 800,
  },
  contextPressure: {
    projectedTokens: 12_000,
    contextWindow: 128_000,
  },
  sessionStats: {
    turns: 1,
    steps: 2,
    llmMs: 2_400,
    toolMs: 300,
    ttftSteps: 2,
    ttftMs: 600,
    decodeMs: 1_800,
    decodeTokens: 800,
  },
})

/**
 * 读取指定隔离会话当前的完整插件投影基线，供后续夹具沿用真实游标并保留未覆盖字段。
 * @throws 目标会话未出现在 `listSessions` 列表中或缺少投影对象时抛出。
 */
export async function readVerificationProjection(
  win: BrowserWindow,
  sessionId: string,
): Promise<PluginProjectionSnapshot> {
  const snapshot = (await win.webContents.executeJavaScript(`(async () => {
    const response = await window.dshDesktop.host.call('listSessions', {})
    const matched = response.items.find(item => item.sessionId === ${JSON.stringify(sessionId)})
    return matched?.projections ?? null
  })()`)) as PluginProjectionSnapshot | null
  if (snapshot === null) {
    throw new Error('读数验收缺少真实会话投影')
  }
  return snapshot
}

/**
 * 以当前会话真实游标注入输入区底部仪表盘读数，并轮询确认读数节点已可见渲染。
 * 使用相同游标发布样本可确保后续更晚的真实运行快照自然覆盖该夹具，且不破坏历史分页。
 * @throws 读取基线投影失败或限定时间内未渲染出可见读数区域时抛出。
 */
export async function seedComposerReadings(
  win: BrowserWindow,
  sessionId: string,
  emit: (frame: DesktopSessionFrame) => void,
): Promise<void> {
  const baseline = await readVerificationProjection(win, sessionId)
  emit({
    type: 'session/plugin-projections',
    sessionId,
    change: {
      ...baseline,
      kind: 'snapshot',
      values: {
        ...baseline.values,
        ...SAMPLE_COMPOSER_READINGS,
      },
    },
  })
  const rendered = await pollRenderer<boolean>(win, {
    probe: `[...document.querySelectorAll('[data-composer-readings]')].some(node => node.checkVisibility())`,
    condition: 'state === true',
    timeoutMs: 3_000,
    intervalMs: 25,
  })
  if (!rendered.ok) {
    throw new Error('真实会话游标上的读数快照没有显示')
  }
}
