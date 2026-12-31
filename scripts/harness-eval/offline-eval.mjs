/**
 * Agent 调度评测离线套件：度量三套预设的一级工具 Schema 体积降幅与目录一致性，
 * 并在真实沙箱 Shell 中端到端验收 `mydsh` 二级 CLI、截图读取、审批拦截与安全边界。
 * 运行在 Node / Vitest 进程；所有临时目录与上下文均在 finally 中自动回收。
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bootRealRosterForEval } from './eval-runtime-boot.mjs'
import { resolveWorkspaceModuleUrl } from './workspace-resolver.mjs'

export { bootRealRosterForEval } from './eval-runtime-boot.mjs'

const LEGACY_APP_PERIPHERAL_PREFIX = /^(?:database_|ssh_|browser_|computer_)/u
const SHIPPED_PRESETS = ['standard', 'minimal', 'gpt-coding']

function estimateTokensFromBytes(bytes) {
  // 按 JSON 工具定义约 3.6 UTF-8 字节折合 1 BPE Token 的统一口径横向估算。
  return Math.ceil(bytes / 3.6)
}

async function measurePresetMetrics(ctx, presetId, legacyAppPeripheralBytes) {
  const handle = await ctx.agents.create({
    sessionId: `eval-measure-${presetId}`,
    agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
    meta: { cwd: process.env.MYDSH_HOME, agentPreset: presetId },
    setup: async agentCtx => {
      await ctx.agentPresets.mount(agentCtx, presetId)
    },
  })
  try {
    const prompt = await ctx.systemPrompt.assemble({
      scope: handle.agent,
      agent: handle.agent,
    })
    const schemas = prompt.tools
    const schemaBytes = Buffer.byteLength(JSON.stringify(schemas), 'utf8')
    const legacyBytes =
      presetId === 'minimal' ? schemaBytes : schemaBytes + legacyAppPeripheralBytes
    const reduction = legacyBytes > schemaBytes ? (legacyBytes - schemaBytes) / legacyBytes : 0
    return {
      presetId,
      toolCount: schemas.length,
      toolNames: schemas.map(item => item.name).toSorted(),
      schemaBytes,
      estimatedSchemaTokens: estimateTokensFromBytes(schemaBytes),
      legacySchemaBytesWithPeripherals: legacyBytes,
      schemaReductionRatio: Number(reduction.toFixed(4)),
    }
  } finally {
    await handle.dispose()
  }
}

async function assertCatalogParity(hiddenSchemas) {
  const { CLI_DOMAINS } = await import('../../packages/cli/cli-bridge/lib/catalog.js')
  // 离线评测仅挂载 roster.json 核心域，排除运行时由桌面扩展动态注册的域。
  const catalogNames = new Set(
    CLI_DOMAINS.filter(domain => !domain.dynamicDesktopService).flatMap(domain =>
      domain.actions.map(action => action.toolName),
    ),
  )
  const registeredNames = new Set(hiddenSchemas.map(item => item.name))
  const ghosts = [...catalogNames].filter(name => !registeredNames.has(name))
  const unmapped = [...registeredNames].filter(name => !catalogNames.has(name))
  if (ghosts.length > 0 || unmapped.length > 0) {
    throw new Error(
      `二级 CLI 目录与隔离工具注册表不一致：幽灵命令=[${ghosts.join(',')}]，未映射工具=[${unmapped.join(',')}]`,
    )
  }
}

async function assertPresetRosterAndAliases(ctx) {
  const roster = await ctx.agentPresets.list()
  const shippedIds = roster.map(item => item.id).toSorted()
  if (shippedIds.join(',') !== 'gpt-coding,minimal,standard') {
    throw new Error(`内置预设清单不符合三预设预期：${shippedIds.join(',')}`)
  }
  for (const preset of roster) {
    if (preset.broken !== undefined) {
      throw new Error(`预设 ${preset.id} 健康检查失败：${preset.broken}`)
    }
  }
  const [efficiency, cordis, ptc, codingFocused] = await Promise.all([
    ctx.agentPresets.resolve('efficiency'),
    ctx.agentPresets.resolve('cordis'),
    ctx.agentPresets.resolve('ptc'),
    ctx.agentPresets.resolve('coding-focused'),
  ])
  const matches =
    efficiency.id === 'minimal' &&
    cordis.id === 'standard' &&
    ptc.id === 'standard' &&
    codingFocused.id === 'standard'
  if (!matches) throw new Error('已下线预设 ID 未正确映射到现行三预设')
  return true
}

async function registerEvalVisionAdapter(ctx) {
  const { LlmAdapter } = await import(
    /* @vite-ignore */ resolveWorkspaceModuleUrl('@deepseek-ai/dsh-llm')
  )
  class EvalVisionAdapter extends LlmAdapter {
    async resolveModel(provider, model) {
      return { provider, id: model, name: model, inputModalities: ['text', 'image'] }
    }
    async *stream() {
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.llm.registerAdapter(['eval-vision'], new EvalVisionAdapter())
}

async function verifyScreenshotOutputs(ctx, runShell, handle) {
  const shotRun = await runShell('mydsh browser screenshot')
  if (shotRun.exitCode !== 0) {
    throw new Error(`mydsh browser screenshot 执行失败：${JSON.stringify(shotRun)}`)
  }
  const shotPayload = JSON.parse(shotRun.stdout.text)
  if (!shotPayload.image_path || 'image' in shotPayload) {
    throw new Error(`浏览器截图输出未正确走渲染裁剪或缺少 image_path：${shotRun.stdout.text}`)
  }
  const readBatch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: 'eval-read-screenshot',
        name: 'read',
        arguments: JSON.stringify({ path: shotPayload.image_path }),
      },
    ],
    agent: handle.agent,
    signal: AbortSignal.timeout(10_000),
  })
  const readResult = readBatch.results[0].result
  if (readResult.isError || readResult.value?.kind !== 'image') {
    throw new Error(`Agent 通过 read 工具读取截图路径失败：${JSON.stringify(readResult)}`)
  }

  const cuShot = await runShell('mydsh computer screenshot')
  const validDesktopOutput =
    cuShot.exitCode === 0 &&
    cuShot.stdout.text.includes('<<<UNTRUSTED_DESKTOP_UI>>>') &&
    cuShot.stdout.text.includes('coordinate_hint') &&
    cuShot.stdout.text.includes('image_path') &&
    !cuShot.stdout.text.includes('attachmentId')
  if (!validDesktopOutput) {
    throw new Error(`桌面截图输出丢失防注入边界或坐标提示：${JSON.stringify(cuShot)}`)
  }
}

async function verifyPluginApprovalFlow(ctx, runShell, handle, installedIds) {
  // 在真实打开的 turn 内验证：缺参数预校验先于审批、拒绝审批阻断安装、同意审批放行安装。
  let approvalMode = 'rejected'
  let approvalCalls = 0
  const stopApproval = ctx.on(
    'approval/request',
    (request, next) => {
      if (request.toolName !== 'converter_install') return next()
      approvalCalls += 1
      return approvalMode
    },
    { prepend: true },
  )
  handle.agent.session.append('turn/start', { turn: 1 })
  try {
    const missingArgRun = await runShell('mydsh plugin install')
    if (missingArgRun.exitCode === 0 || approvalCalls !== 0) {
      throw new Error('缺必填参数调用未在审批前被 Schema 预校验拦截')
    }
    const deniedRun = await runShell('mydsh plugin install --id demo-denied')
    if (deniedRun.exitCode === 0 || approvalCalls !== 1 || installedIds.length !== 0) {
      throw new Error(`拒绝审批后仍执行了安装：${JSON.stringify(deniedRun)}`)
    }
    approvalMode = 'allowed-once'
    const allowedRun = await runShell('mydsh plugin install --id demo-ok')
    if (allowedRun.exitCode !== 0 || approvalCalls !== 2 || installedIds[0] !== 'demo-ok') {
      throw new Error(`批准审批后未完成插件安装：${JSON.stringify(allowedRun)}`)
    }
  } finally {
    handle.agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    stopApproval()
  }
}

async function verifyLeaseAndSubagentBoundaries(ctx, runShell, tempHome) {
  const forgedCmd =
    process.platform === 'win32'
      ? "$env:DSH_MYDSH_LEASE='deadbeef.forged'; mydsh db list"
      : 'DSH_MYDSH_LEASE=deadbeef.forged mydsh db list'
  const forgedRun = await runShell(forgedCmd)
  if (forgedRun.exitCode === 0) throw new Error('伪造二级 CLI 租约未被拦截')

  const subHandle = await ctx.agents.create({
    sessionId: 'eval-subagent-session',
    agentOptions: { provider: 'eval-vision', model: 'vision-probe' },
    meta: { cwd: tempHome, agentPreset: 'standard', origin: 'subagent' },
    setup: async agentCtx => {
      await ctx.agentPresets.mount(agentCtx, 'standard')
    },
  })
  try {
    const subRun = await runShell('mydsh db list', subHandle.agent)
    if (subRun.exitCode === 0) {
      throw new Error(`子 Agent 外围工具调用未被拦截：${JSON.stringify(subRun)}`)
    }
  } finally {
    await subHandle.dispose()
  }
}

async function verifySandboxCliAndSecurity(ctx, tempHome, queries, installedIds) {
  await registerEvalVisionAdapter(ctx)
  const handle = await ctx.agents.create({
    sessionId: 'eval-cli-roundtrip',
    agentOptions: { provider: 'eval-vision', model: 'vision-probe' },
    meta: { cwd: tempHome, agentPreset: 'standard' },
    setup: async agentCtx => {
      await ctx.agentPresets.mount(agentCtx, 'standard')
    },
  })
  try {
    const shellTool = process.platform === 'win32' ? 'powershell' : 'bash'
    const runShell = async (command, agentOverride = handle.agent) => {
      const batch = await ctx.tools.execute({
        calls: [
          {
            type: 'tool-call',
            id: `eval-call-${Math.random().toString(36).slice(2, 8)}`,
            name: shellTool,
            arguments: JSON.stringify({ command, timeout: 20 }),
          },
        ],
        agent: agentOverride,
        signal: AbortSignal.timeout(20_000),
      })
      const result = batch.results[0].result
      if (result.isError) throw new Error(`Shell 工具执行报错：${JSON.stringify(result)}`)
      return result.value
    }

    const helpRun = await runShell(
      'mydsh --help && mydsh help db query && mydsh browser diagnostics --help && mydsh plugin inspect',
    )
    if (
      helpRun.exitCode !== 0 ||
      !helpRun.stdout.text.includes('--connection-id') ||
      !helpRun.stdout.text.includes('browser_diagnostics')
    ) {
      throw new Error(`mydsh 帮助或自省执行失败：${JSON.stringify(helpRun)}`)
    }

    const sqlCmd =
      process.platform === 'win32'
        ? "'SELECT ''quote'', $1 FROM items;' | mydsh db query --connection-id eval-pg --sql-stdin"
        : `cat <<'SQL' | mydsh db query --connection-id eval-pg --sql-stdin\nSELECT 'quote', "$identifier", $1 FROM items;\nSQL`
    const queryRun = await runShell(sqlCmd)
    if (queryRun.exitCode !== 0 || queries.length !== 1 || !queries[0].sql.includes("'quote'")) {
      throw new Error(
        `mydsh --sql-stdin 多行查询失败：${JSON.stringify(queryRun)} | queries=${JSON.stringify(queries)}`,
      )
    }

    await verifyScreenshotOutputs(ctx, runShell, handle)
    await verifyPluginApprovalFlow(ctx, runShell, handle, installedIds)
    await verifyLeaseAndSubagentBoundaries(ctx, runShell, tempHome)
  } finally {
    await handle.dispose()
  }
}

/**
 * 运行完整离线 Agent 调度评测，返回三预设工具面指标、目录一致性及沙箱二级 CLI 闭环结论。
 * @returns {Promise<import('./offline-eval.mjs').OfflineHarnessEvalReport>}
 */
export async function runOfflineHarnessEvaluation() {
  const tempHome = await mkdtemp(join(tmpdir(), 'mydsh-eval-'))
  let runtimeCtx
  try {
    const { ctx, queries, installedIds } = await bootRealRosterForEval(tempHome)
    runtimeCtx = ctx
    const hiddenSchemas = ctx.mydshCliBridge.listHiddenSchemas()
    await assertCatalogParity(hiddenSchemas)

    const peripheralBytes = Buffer.byteLength(JSON.stringify(hiddenSchemas), 'utf8')
    const legacyAppSchemas = hiddenSchemas.filter(item =>
      LEGACY_APP_PERIPHERAL_PREFIX.test(item.name),
    )
    const legacyAppPeripheralBytes = Buffer.byteLength(JSON.stringify(legacyAppSchemas), 'utf8')
    const retiredAliasPassed = await assertPresetRosterAndAliases(ctx)

    const presets = []
    /* oxlint-disable no-await-in-loop -- 顺序装配各预设 Agent 以准确度量各自系统提示词工具集。 */
    for (const presetId of SHIPPED_PRESETS) {
      presets.push(await measurePresetMetrics(ctx, presetId, legacyAppPeripheralBytes))
    }
    /* oxlint-enable no-await-in-loop */

    await verifySandboxCliAndSecurity(ctx, tempHome, queries, installedIds)
    return {
      platform: process.platform,
      isolatedPeripheralCount: hiddenSchemas.length,
      isolatedPeripheralBytes: peripheralBytes,
      presets,
      cliRoundtripPassed: true,
      securityBoundariesPassed: true,
      retiredAliasPassed,
    }
  } finally {
    if (runtimeCtx) await Promise.resolve(runtimeCtx.fiber.dispose()).catch(() => undefined)
    await rm(tempHome, { recursive: true, force: true }).catch(() => undefined)
  }
}
