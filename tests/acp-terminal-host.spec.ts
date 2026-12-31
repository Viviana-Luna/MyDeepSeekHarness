/**
 * ACP 托管终端宿主、时间轴流式输出归并与主进程终端参数校验单测（运行在 Vitest Node 进程）：
 * - 验证 `AcpTerminalHost` 实现全部 5 个标准 ACP 终端 RPC（create/output/wait_for_exit/kill/release），
 *   实时按偏移提供 stdout/stderr 中途输出、精准终止长驻子进程并在 release 后保留只读快照；
 * - 验证 `normalizeSessionUpdate` 提取 `terminalId`/结构化输出与 `AcpTimelineStore` 增量累积中途输出；
 * - 验证主进程 `checkAcpArguments` 对 `readTerminalOutput` 与 `killTerminal` 的白名单与边界校验。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { ACP_TERMINAL_METHODS, AcpTerminalHost } from '../packages/acp/client/src/terminal-host.ts'
import { AcpTimelineStore } from '../packages/acp/client/src/timeline-store.ts'
import { normalizeSessionUpdate } from '../packages/acp/client/src/update-normalizer.ts'
import type { AcpTerminalSummary } from '../packages/acp/client/types.d.ts'
import { checkAcpArguments } from '../src/main/runtime/acp-arguments.ts'

const activeHosts: AcpTerminalHost[] = []

afterEach(() => {
  while (activeHosts.length > 0) {
    activeHosts.pop()?.dispose()
  }
})

function createHost() {
  const states: AcpTerminalSummary[] = []
  const outputEvents: Array<{ terminalId: string; total: number }> = []
  const host = new AcpTerminalHost({
    getDefaultCwd: () => process.cwd(),
    onStateChanged: summary => states.push(summary),
    onOutputChanged: (terminalId, total) => outputEvents.push({ terminalId, total }),
  })
  activeHosts.push(host)
  return { host, states, outputEvents }
}

describe('AcpTerminalHost 标准 ACP 托管终端协议与实时流式输出', () => {
  it('暴露 5 个标准 ACP 终端 RPC 方法，并支持分段 stdout/stderr 实时读取与 release 后只读保留', async () => {
    expect([...ACP_TERMINAL_METHODS].toSorted()).toEqual([
      'terminal/create',
      'terminal/kill',
      'terminal/output',
      'terminal/release',
      'terminal/wait_for_exit',
    ])

    const { host, states, outputEvents } = createHost()
    const signal = new AbortController().signal
    const created = (await host.handleRequest(
      'terminal/create',
      {
        command: process.execPath,
        args: [
          '-e',
          'console.log("stage-1"); setTimeout(() => { console.error("warn-2"); console.log("stage-3"); }, 60);',
        ],
      },
      signal,
    )) as { terminalId: string }
    expect(created.terminalId).toBeTruthy()

    const waited = (await host.handleRequest(
      'terminal/wait_for_exit',
      {
        terminalId: created.terminalId,
      },
      signal,
    )) as { exitCode: number | null; signal: string | null }
    expect(waited.exitCode).toBe(0)

    const protoOut = (await host.handleRequest(
      'terminal/output',
      {
        terminalId: created.terminalId,
      },
      signal,
    )) as { output: string; truncated: boolean; exitStatus?: { exitCode: number | null } }
    expect(protoOut.output).toContain('stage-1')
    expect(protoOut.output).toContain('warn-2')
    expect(protoOut.output).toContain('stage-3')
    expect(protoOut.exitStatus?.exitCode).toBe(0)

    // 桌面端非消费按偏移增量读取
    const firstRead = host.readOutput(created.terminalId, 0)
    expect(firstRead.chunks.map(chunk => chunk.text).join('')).toContain('stage-1')
    expect(firstRead.chunks.some(chunk => chunk.channel === 'stderr')).toBe(true)
    const emptyTail = host.readOutput(created.terminalId, firstRead.next)
    expect(emptyTail.chunks).toEqual([])
    expect(outputEvents.length).toBeGreaterThan(0)
    expect(states.at(-1)?.status).toBe('completed')

    // 协议侧 release 后桌面端依然可以回看只读输出快照
    await host.handleRequest('terminal/release', { terminalId: created.terminalId }, signal)
    const afterRelease = host.readOutput(created.terminalId, 0)
    expect(afterRelease.chunks.map(chunk => chunk.text).join('')).toContain('stage-3')
  })

  it('支持从桌面端精准终止长驻托管终端子进程并标记为 killed', async () => {
    const { host, states } = createHost()
    const signal = new AbortController().signal
    const created = (await host.handleRequest(
      'terminal/create',
      {
        command: process.execPath,
        args: ['-e', 'console.log("alive"); setInterval(() => console.log("tick"), 100);'],
      },
      signal,
    )) as { terminalId: string }

    // 等待首行输出出现确认进程已启动
    await new Promise<void>(resolve => {
      const check = () => {
        if (host.readOutput(created.terminalId, 0).next > 0) {
          resolve()
          return
        }
        setTimeout(check, 20)
      }
      check()
    })

    expect(host.killFromUser(created.terminalId)).toBe(true)

    await host.handleRequest('terminal/wait_for_exit', { terminalId: created.terminalId }, signal)
    expect(states.at(-1)?.status).toBe('killed')
    expect(host.killFromUser(created.terminalId)).toBe(false)
  })
})

describe('ACP 工具更新归一化与时间轴中途输出累积', () => {
  it('提取 terminalId 与结构化 stdout/stderr，并在连续 tool_call_update 中累积中途输出', () => {
    const store = new AcpTimelineStore(() => undefined)

    const startUpdate = normalizeSessionUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'call-term-1',
      title: 'pnpm test',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { command: 'pnpm test' },
      content: [{ type: 'terminal', terminalId: 'term-abc' }],
    })
    expect(startUpdate.kind).toBe('tool')
    if (startUpdate.kind === 'tool') {
      expect(startUpdate.terminalId).toBe('term-abc')
      store.upsertToolCall(startUpdate)
    }

    const chunk1 = normalizeSessionUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-term-1',
      status: 'in_progress',
      rawOutput: { delta: 'running suite 1...\n' },
    })
    if (chunk1.kind === 'tool') store.upsertToolCall(chunk1)

    const chunk2 = normalizeSessionUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-term-1',
      status: 'completed',
      rawOutput: { stdout: 'all 12 passed', exitCode: 0, durationMs: 1_240 },
    })
    if (chunk2.kind === 'tool') store.upsertToolCall(chunk2)

    const snapshot = store.snapshot()
    expect(snapshot).toHaveLength(1)
    const tool = snapshot[0]
    expect(tool?.kind).toBe('tool')
    if (tool?.kind === 'tool') {
      expect(tool.terminalId).toBe('term-abc')
      expect(tool.durationMs).toBe(1_240)
      expect(tool.outputText).toContain('running suite 1...')
      expect(tool.outputText).toContain('all 12 passed')
    }
  })
})

describe('主进程 ACP 终端 Remote 参数白名单校验', () => {
  const validSessionId = '11111111-2222-4333-8444-555555555555'

  it('放行合法的 readTerminalOutput 与 killTerminal 请求，拒绝非法偏移与越权标识', () => {
    expect(() =>
      checkAcpArguments('readTerminalOutput', {
        request: { sessionId: validSessionId, terminalId: 'term-1', from: 0 },
      }),
    ).not.toThrow()

    expect(() =>
      checkAcpArguments('killTerminal', {
        request: { sessionId: validSessionId, terminalId: 'term-1' },
      }),
    ).not.toThrow()

    expect(() =>
      checkAcpArguments('readTerminalOutput', {
        request: { sessionId: validSessionId, terminalId: '../evil', from: 0 },
      }),
    ).toThrow(/终端标识无效/u)

    expect(() =>
      checkAcpArguments('readTerminalOutput', {
        request: { sessionId: validSessionId, terminalId: 'term-1', from: -5 },
      }),
    ).toThrow(/偏移无效/u)
  })
})
