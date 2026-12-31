/**
 * 二级受控 CLI 桥接与三预设离线/在线 Harness 评测测试（运行在 Vitest Node 进程）：
 * 覆盖 CLI 参数与帮助渲染、Windows 命名管道 SDDL 安全描述符、常量时间租约校验、
 * 三套预设独立工具暴露面与 Schema 体积缩减，以及 live 评测宿主装配验证。
 * 测试进程通过子进程执行独立评测脚本并在结束后自动回收临时目录。
 */
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import {
  materializeToolArguments,
  parseCliArgv,
} from '../packages/cli/cli-bridge/src/argv-parser.ts'
import {
  CLI_DOMAINS,
  renderActionHelp,
  renderDomainHelp,
  renderRootHelp,
} from '../packages/cli/cli-bridge/src/catalog.ts'
import { CliLeaseStore } from '../packages/cli/cli-bridge/src/lease-store.ts'
import { buildWindowsPipeSddl } from '../packages/cli/cli-bridge/src/windows-pipe-acl.ts'
import type { OfflineHarnessEvalReport } from '../scripts/harness-eval/offline-eval.mjs'

const execFileAsync = promisify(execFile)

const DATABASE_QUERY_SCHEMA = {
  name: 'database_query',
  description: '执行只读 SQL 查询',
  parameters: {
    type: 'object',
    properties: {
      connection_id: { type: 'string', description: '连接 ID' },
      limit: { type: 'integer' },
      explain: { type: 'boolean' },
      sql: { type: 'string' },
    },
    required: ['connection_id', 'sql'],
  },
}

describe('MyDSH 二级 CLI 语法解析、管道权限与租约机制', () => {
  it('解析帮助路由、kebab-case 选项、布尔取反与 --<field>-stdin 载荷，并正确渲染帮助', () => {
    expect(parseCliArgv([])).toEqual({ kind: 'help' })
    expect(parseCliArgv(['db', '--help'])).toEqual({ kind: 'help', domain: 'db' })
    expect(parseCliArgv(['help', 'db', 'query'])).toEqual({
      kind: 'help',
      domain: 'db',
      action: 'query',
      toolName: 'database_query',
    })
    expect(parseCliArgv(['help', 'call', 'database_query'])).toEqual({
      kind: 'help',
      toolName: 'database_query',
    })

    expect(renderRootHelp()).toContain('mydsh <domain> <action>')
    expect(renderDomainHelp('browser')).toContain('diagnostics')
    expect(renderDomainHelp('browser')).not.toContain('evaluate')
    expect(renderDomainHelp('computer')).not.toContain('move')
    expect(
      CLI_DOMAINS.find(domain => domain.domain === 'browser')?.actions.some(
        action => action.toolName === 'browser_diagnostics',
      ),
    ).toBe(true)

    const parsed = parseCliArgv([
      'db',
      'query',
      '--connection-id',
      'prod-pg',
      '--limit=25',
      '--no-explain',
      '--sql-stdin',
    ])
    expect(parsed.kind).toBe('invoke')
    if (parsed.kind !== 'invoke') return

    expect(parsed.toolName).toBe('database_query')
    const args = materializeToolArguments(parsed, DATABASE_QUERY_SCHEMA, "SELECT 'ok' AS status;")
    expect(args).toEqual({
      connection_id: 'prod-pg',
      limit: 25,
      explain: false,
      sql: "SELECT 'ok' AS status;",
    })

    const actionHelp = renderActionHelp('mydsh db query', {
      name: 'database_query',
      description: '执行只读 SQL 查询',
      parameters: {
        type: 'object',
        properties: { connection_id: { type: 'string', description: '连接 ID' } },
        required: ['connection_id'],
      },
    })
    expect(actionHelp).toContain('--connection-id <string> [必填]')
  })

  it('拦截空白数值参数与重复声明的 stdin 来源', () => {
    const emptyNumeric = parseCliArgv(['db', 'query', '--connection-id', 'prod', '--limit='])
    expect(emptyNumeric.kind).toBe('invoke')
    if (emptyNumeric.kind === 'invoke') {
      expect(() =>
        materializeToolArguments(
          emptyNumeric,
          {
            name: 'database_query',
            description: '',
            parameters: {
              type: 'object',
              properties: {
                connection_id: { type: 'string' },
                limit: { type: 'integer' },
              },
            },
          },
          '',
        ),
      ).toThrow('不能为空')
    }

    expect(() => parseCliArgv(['db', 'query', '--json-stdin', '--sql-stdin'])).toThrow(
      '只能指定一个标准输入来源',
    )
  })

  it('构造最小权限 Windows 管道 SDDL 并拒绝伪造或注入的 SID', () => {
    const descriptor = buildWindowsPipeSddl('S-1-5-21-100-200-300-1001', 'S-1-5-5-0-4242')
    expect(descriptor).toBe(
      'D:P(A;;GA;;;SY)(A;;GA;;;S-1-5-21-100-200-300-1001)(A;;GRGW;;;S-1-5-5-0-4242)S:(ML;;NW;;;LW)',
    )
    expect(() => buildWindowsPipeSddl('S-1-5-21-1)(A;;GA;;;WD')).toThrow('无效的 Windows 用户 SID')
    expect(() => buildWindowsPipeSddl('S-1-5-21-1', 'bad-sid')).toThrow(
      '无效的 Windows 登录会话 SID',
    )
  })

  it('租约令牌验证拒绝篡改与无效值，并支持按 Agent 吊销', () => {
    const leaseStore = new CliLeaseStore(5_000)
    const ownerAgent = { id: 'agent-1' } as never
    const token = leaseStore.issue(ownerAgent)

    expect(leaseStore.verify(token)?.agent).toBe(ownerAgent)
    expect(leaseStore.verify(`${token}x`)).toBeNull()
    expect(leaseStore.verify('invalid')).toBeNull()

    leaseStore.revokeForAgent(ownerAgent)
    expect(leaseStore.verify(token)).toBeNull()
  })
})

describe('三预设工具隔离与沙箱二级 CLI 闭环评测', () => {
  it('校验离线评测报告：三套预设边界清晰、Schema 缩减过半且沙箱 CLI 往返通过', async () => {
    const evalScript = fileURLToPath(new URL('../scripts/eval-harness.mjs', import.meta.url))
    const { stdout } = await execFileAsync(process.execPath, [evalScript, '--json'], {
      timeout: 90_000,
    })

    const { offline: report } = JSON.parse(stdout) as { offline: OfflineHarnessEvalReport }
    expect(report.cliRoundtripPassed).toBe(true)
    expect(report.securityBoundariesPassed).toBe(true)
    expect(report.retiredAliasPassed).toBe(true)
    expect(report.isolatedPeripheralCount).toBeGreaterThanOrEqual(25)

    const presets = new Map(report.presets.map(entry => [entry.presetId, entry]))
    const minimal = presets.get('minimal')!
    const standard = presets.get('standard')!
    const gptCoding = presets.get('gpt-coding')!

    const expectedMinimalTools =
      process.platform === 'win32'
        ? ['edit', 'glob', 'grep', 'powershell', 'read', 'write']
        : ['bash', 'edit', 'read', 'write']
    expect(minimal.toolNames).toEqual(expectedMinimalTools)

    for (const required of [
      'read',
      'write',
      'edit',
      'update_plan',
      'web_search',
      'ask_user_question',
    ]) {
      expect(standard.toolNames).toContain(required)
    }
    expect(standard.toolNames).not.toContain('apply_patch')
    for (const peripheralPrefix of ['database_', 'browser_', 'computer_', 'ssh_']) {
      expect(standard.toolNames.some(name => name.startsWith(peripheralPrefix))).toBe(false)
    }
    expect(standard.schemaReductionRatio).toBeGreaterThan(0.5)

    for (const required of ['exec_command', 'apply_patch', 'update_plan']) {
      expect(gptCoding.toolNames).toContain(required)
    }
    expect(gptCoding.toolNames).not.toContain('write')
    expect(gptCoding.toolNames).not.toContain('edit')
    expect(gptCoding.toolNames.some(name => name.startsWith('database_'))).toBe(false)
    expect(gptCoding.toolNames.some(name => name.startsWith('browser_'))).toBe(false)
    expect(gptCoding.schemaReductionRatio).toBeGreaterThan(0.5)
  }, 95_000)

  it('live 基准评测宿主可完整挂载 standard、minimal 与 gpt-coding 三套预设', async () => {
    const inlineRunner = [
      "import './scripts/harness-eval/workspace-resolver.mjs'",
      "import { mkdtemp, rm } from 'node:fs/promises'",
      "import { tmpdir } from 'node:os'",
      "import { join } from 'node:path'",
      "import { createLiveEvalHost } from './scripts/harness-eval/live-benchmark.mjs'",
      "const dir = await mkdtemp(join(tmpdir(), 'mydsh-live-mount-'))",
      'let ctx',
      'try {',
      '  ctx = await createLiveEvalHost(dir, dir)',
      '  const counts = {}',
      "  for (const presetId of ['standard', 'minimal', 'gpt-coding']) {",
      "    const handle = await ctx.agents.create({ sessionId: 'live-' + presetId, agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' }, meta: { cwd: dir, agentPreset: presetId }, setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, presetId) } })",
      '    const prompt = await ctx.systemPrompt.assemble({ scope: handle.agent, agent: handle.agent })',
      '    counts[presetId] = prompt.tools.length',
      '    await handle.dispose()',
      '  }',
      '  console.log(JSON.stringify(counts))',
      '} finally {',
      '  if (ctx) await Promise.resolve(ctx.fiber.dispose()).catch(() => undefined)',
      '  await rm(dir, { recursive: true, force: true }).catch(() => undefined)',
      '}',
    ].join('\n')

    const { stdout } = await execFileAsync(
      process.execPath,
      ['--input-type=module', '-e', inlineRunner],
      {
        timeout: 60_000,
      },
    )
    const toolCounts = JSON.parse(stdout) as Record<string, number>
    expect(toolCounts.minimal).toBeGreaterThanOrEqual(4)
    expect(toolCounts.standard).toBeGreaterThanOrEqual(15)
    expect(toolCounts['gpt-coding']).toBeGreaterThanOrEqual(10)
  }, 65_000)
})
