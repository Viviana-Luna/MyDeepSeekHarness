/**
 * 排队消息取消与续跑回归测试（运行在 Vitest Node 进程）：
 * 通过工作区本地模块解析器驱动 `verifyQueuedCancellation`，
 * 校验中止当前流式回复后的清理时序、排队消息接续与取消信号隔离；不持有持久外部资源。
 */
import { describe, expect, it } from 'vitest'
import { verifyQueuedCancellation } from '../scripts/verify-queued-cancellation.mjs'

const WORKSPACE_MODULE_ENTRIES = {
  cordis: '../vendor/cordis/lib/index.js',
  'dsh-llm': '../packages/llm/llm/lib/index.js',
  'dsh-session': '../packages/core/session/lib/index.js',
  'dsh-session-store': '../packages/core/session-store/lib/index.js',
  'dsh-session-data-persisted': '../packages/session/session-data-persisted/lib/index.js',
  'dsh-session-projection': '../packages/session/session-projection/lib/index.js',
  'dsh-system-prompt': '../packages/core/system-prompt/lib/index.js',
  'dsh-tools': '../packages/core/tools/lib/index.js',
  'dsh-tool-registry-native': '../packages/core/tool-registry-native/lib/index.js',
  'dsh-agent': '../packages/core/agent/lib/index.js',
  'dsh-agent-loop': '../packages/core/agent-loop/lib/index.js',
  'dsh-api-session-controller': '../packages/api/session-controller/lib/index.js',
}

function importWorkspacePackage(packageName, subpath) {
  const entry = WORKSPACE_MODULE_ENTRIES[packageName]
  const resolvedRelative = subpath === undefined ? entry : entry.replace('index.js', subpath)
  return import(new URL(resolvedRelative, import.meta.url).href)
}

describe('停止当前回复后接续排队消息', () => {
  it('等待旧回复清理、按序接续排队消息、隔离取消信号并完成退出清理', async () => {
    const executedScenarios = await verifyQueuedCancellation(importWorkspacePackage)
    expect(executedScenarios).toHaveLength(6)
  })
})
