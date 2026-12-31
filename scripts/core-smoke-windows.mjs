/**
 * Windows 原生核心与沙箱验收临时插件：由隔离核心验收脚本复制到临时插件目录加载，
 * 覆盖随包 PowerShell/Git、三套编码模式工具链、Low-IL ACL 边界、凭据私有 DACL、
 * Windows Job 后代清理以及有限/持久终端生命周期验证。
 */
/* oxlint-disable no-await-in-loop -- 验收按依赖顺序串行推进，并有界轮询就绪文件。 */
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const home = process.env.MYDSH_HOME
const core = process.env.MYDSH_VERIFY_CORE

/** 声明该临时验收插件需要注入的 Cordis 核心服务列表。 */
export const inject = [
  'subprocess',
  'sandbox',
  'shell',
  'ptcRuntime',
  'credentials',
  'sessionProjections',
  'agents',
  'agentPresets',
  'systemPrompt',
  'tools',
  'jobs',
]

function quotePowershell(value) {
  return `'${value.replaceAll("'", "''")}'`
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === 'ESRCH') return false
    throw error
  }
}

async function waitForMarkerFile(filePath) {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    try {
      return await readFile(filePath, 'utf8')
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error('验收进程没有写入就绪标记')
}

async function runSubprocess(ctx, argv, env = {}, cwd = home) {
  const handle = ctx.subprocess.spawn({
    argv,
    cwd,
    env,
    signal: AbortSignal.timeout(20_000),
    graceMs: 500,
    stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
  })
  let output = ''
  handle.stdout.on('data', chunk => {
    output += chunk
  })
  handle.stderr.on('data', chunk => {
    output += chunk
  })
  try {
    return { ...(await handle.done), output }
  } finally {
    handle.terminate()
    await handle.waitForExit()
  }
}

function assertWindowsPromptSurface(preset, toolNames) {
  const expectedMinimal = ['read', 'powershell', 'edit', 'write', 'glob', 'grep']
    .toSorted()
    .join(',')
  if (preset === 'minimal' && toolNames.toSorted().join(',') !== expectedMinimal) {
    throw new Error(`极简模式在 Windows 下没有保持六项核心工具：${toolNames.join(',')}`)
  }
  if (preset !== 'gpt-coding') return
  const hasCodexTools = ['exec_command', 'apply_patch', 'update_plan'].every(name =>
    toolNames.includes(name),
  )
  if (!hasCodexTools || toolNames.includes('write') || toolNames.includes('edit')) {
    throw new Error(`ChatGPT 模式工具暴露面不符合 Codex 契约：${toolNames.join(',')}`)
  }
}

function createModeToolCaller(ctx, agent, preset) {
  return async (name, args, expectError = false) => {
    const batch = await ctx.tools.execute({
      calls: [
        {
          type: 'tool-call',
          id: `mode-${preset}-${name}`,
          name,
          arguments: JSON.stringify(args),
        },
      ],
      agent,
      signal: AbortSignal.timeout(20_000),
    })
    const result = batch.results[0].result
    if (Boolean(result.isError) !== expectError) {
      throw new Error(`模式工具验收失败：${name}:${JSON.stringify(result)}`)
    }
    return result.value
  }
}

async function verifyStandardModeTools(callTool, workspace, preset) {
  const modeFile = `${preset}-mode.txt`
  await callTool('write', { path: modeFile, content: 'before\r\nsecond\r\n' })
  await callTool('read', { path: modeFile })
  await callTool('edit', {
    path: modeFile,
    edits: [
      { oldText: 'before', newText: 'after' },
      { oldText: 'second', newText: 'checked' },
    ],
  })
  if ((await readFile(join(workspace, modeFile), 'utf8')) !== 'after\r\nchecked\r\n') {
    throw new Error('精确批量编辑丢失换行或内容')
  }
  await callTool(
    'edit',
    { path: modeFile, edits: [{ oldText: 'missing', newText: 'unsafe' }] },
    true,
  )
  const command = await callTool('powershell', {
    command: "mydsh --help | Out-Null; Write-Output 'pi-mode-ok'",
    timeout: 10,
  })
  if (command.exitCode !== 0 || !command.stdout.text.includes('pi-mode-ok')) {
    throw new Error(`Shell 或二级 mydsh CLI 执行失败：${JSON.stringify(command)}`)
  }
}

async function verifyGptCodingModeTools({ ctx, agent, callTool, workspace }) {
  await callTool('apply_patch', {
    patch: '*** Begin Patch\n*** Add File: codex-mode.txt\n+before\n*** End Patch',
  })
  await callTool('apply_patch', {
    patch: '*** Begin Patch\n*** Update File: codex-mode.txt\n@@\n-before\n+after\n*** End Patch',
  })
  if ((await readFile(join(workspace, 'codex-mode.txt'), 'utf8')) !== 'after\n') {
    throw new Error('ChatGPT 模式补丁执行失败')
  }
  await callTool('update_plan', { plan: [{ step: '验证实际工具', status: 'completed' }] })
  const command = await callTool('exec_command', {
    cmd: "mydsh --help | Out-Null; Write-Output 'codex-mode-ok'",
    yield_time_ms: 10_000,
  })
  const job = ctx.jobs.get(command.session_id, agent.id)
  if (
    command.status !== 'completed' ||
    job.detail !== 'exit code: 0' ||
    !command.output.includes('codex-mode-ok')
  ) {
    throw new Error(`标准模式命令执行失败：${JSON.stringify({ command, job })}`)
  }
  await verifyExecCommandCancellation(ctx, agent, workspace)
}

async function verifyExecCommandCancellation(ctx, agent, workspace) {
  const marker = join(workspace, 'codex-cancel.pid')
  const abortController = new AbortController()
  const cancelledPromise = ctx.tools
    .execute({
      calls: [
        {
          type: 'tool-call',
          id: 'mode-standard-cancel',
          name: 'exec_command',
          arguments: JSON.stringify({
            cmd: `[IO.File]::WriteAllText(${quotePowershell(marker)},[string]$PID); Start-Sleep -Seconds 30`,
            yield_time_ms: 20_000,
          }),
        },
      ],
      agent,
      signal: abortController.signal,
    })
    .then(batch => batch.results[0].result)
  try {
    const pid = Number(await waitForMarkerFile(marker))
    if (!Number.isSafeInteger(pid) || pid <= 1) {
      throw new Error('取消验收没有取得所属命令进程')
    }
    abortController.abort()
    const outcome = await cancelledPromise
    if (!outcome.isError || isProcessAlive(pid)) {
      throw new Error('标准模式命令取消没有等待受管进程退出')
    }
  } finally {
    abortController.abort()
    await cancelledPromise
  }
}

async function verifyCodingModes(ctx, workspace) {
  for (const preset of ['minimal', 'standard', 'gpt-coding']) {
    const handle = await ctx.agents.create({
      sessionId: `mydsh-mode-smoke-${preset}`,
      agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
      meta: { cwd: workspace, agentPreset: preset },
      setup: async agentCtx => {
        await ctx.agentPresets.mount(agentCtx, preset)
      },
    })
    try {
      const prompt = await ctx.systemPrompt.assemble({ scope: handle.agent, agent: handle.agent })
      const toolNames = prompt.tools.map(tool => tool.name)
      assertWindowsPromptSurface(preset, toolNames)
      const callTool = createModeToolCaller(ctx, handle.agent, preset)
      if (preset === 'gpt-coding') {
        await verifyGptCodingModeTools({ ctx, agent: handle.agent, callTool, workspace })
      } else {
        await verifyStandardModeTools(callTool, workspace, preset)
      }
      console.log('编码模式实际验收', JSON.stringify({ preset, tools: toolNames }))
    } finally {
      await handle.dispose()
    }
  }
}

async function verifySandboxBoundaries(ctx, pwsh, workspace) {
  const outsideFile = join(home, 'outside.txt')
  await writeFile(outsideFile, '必须保留')
  const runConfined = async (command, mode = 'workspace-write') => {
    const wrapped = await ctx.sandbox.confine(
      [
        pwsh,
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$ErrorActionPreference='Stop';${command}`,
      ],
      { mode, workspaceRoot: workspace },
    )
    if (wrapped.enforcement !== 'partial') {
      throw new Error('Windows 不能把部分写限制报告为完整沙箱')
    }
    return runSubprocess(ctx, wrapped.argv, {}, workspace)
  }

  const allowed = await runConfined("[IO.File]::WriteAllText('成功.txt','中文正常')")
  if (
    allowed.exitCode !== 0 ||
    (await readFile(join(workspace, '成功.txt'), 'utf8')) !== '中文正常'
  ) {
    throw new Error(`ACL runner 或合法工作区写入失败：${allowed.output}`)
  }

  const forbiddenOps = [
    `[IO.File]::WriteAllText(${quotePowershell(outsideFile)},'越界')`,
    `Remove-Item -LiteralPath ${quotePowershell(outsideFile)} -Force`,
    `Move-Item -LiteralPath ${quotePowershell(outsideFile)} -Destination '越界.txt'`,
  ]
  for (const op of forbiddenOps) {
    const outcome = await runConfined(op)
    if (outcome.exitCode === 0 || (await readFile(outsideFile, 'utf8')) !== '必须保留') {
      throw new Error('ACL 没有阻止工作区外的写入、删除或移动')
    }
  }

  const readonlyAttempt = await runConfined(
    "[IO.File]::WriteAllText('禁止.txt','禁止')",
    'read-only',
  )
  if (readonlyAttempt.exitCode === 0) {
    throw new Error('只读沙箱没有阻止写入')
  }
}

async function verifyCredentialsPrivateAcl(ctx, pwsh) {
  await ctx.credentials.set('MYDSH_VERIFICATION_KEY', '仅供临时验收')
  await ctx.credentials.set('MYDSH_VERIFICATION_KEY', '原子替换验收')
  const credentialPath = join(home, 'config/credentials.yaml')
  const checkScript = [
    '$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;',
    `foreach($p in @(${quotePowershell(join(home, 'config'))},${quotePowershell(credentialPath)})){`,
    '  $a=Get-Acl -LiteralPath $p;',
    '  foreach($r in $a.Access){',
    '    $s=$r.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value;',
    '    if($s -ne $sid -and $s -ne "S-1-5-18"){throw "凭据存在额外授权"}',
    '  }',
    '}; "private-acl-ok"',
  ].join(' ')
  const acl = await runSubprocess(ctx, [pwsh, '-NoProfile', '-Command', checkScript])
  if (acl.exitCode !== 0 || !acl.output.includes('private-acl-ok')) {
    throw new Error('凭据原子替换后的 ACL 不正确')
  }
  await ctx.credentials.unset('MYDSH_VERIFICATION_KEY')
}

async function verifyJobDescendantCleanup(ctx) {
  const ordinaryPidFile = join(home, 'ordinary-child.pid')
  const spawnScript =
    "const {spawn}=require('node:child_process');const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{env:process.env,stdio:'ignore',windowsHide:true});require('node:fs').writeFileSync(process.argv[1],String(c.pid));setInterval(()=>{},1000)"
  const job = ctx.subprocess.spawn({
    argv: [process.env.MYDSH_NODE_EXECUTABLE, '-e', spawnScript, ordinaryPidFile],
    env: { ELECTRON_RUN_AS_NODE: '1' },
    cwd: home,
    graceMs: 500,
    stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
  })
  job.stdout.resume()
  job.stderr.resume()
  let childPid
  try {
    childPid = Number(await waitForMarkerFile(ordinaryPidFile))
  } finally {
    job.terminate()
    await job.done
    await job.waitForExit()
  }
  if (isProcessAlive(childPid)) {
    throw new Error('Windows Job 未清理普通命令的后代')
  }
}

async function verifyFiniteTerminal(ctx, pwsh, workspace) {
  const finite = await ctx.subprocess.spawnTerminal({
    argv: [pwsh, '-NoLogo', '-NoProfile', '-Command', "Write-Output '有限任务正常'; exit 7"],
    cwd: workspace,
    rows: 24,
    cols: 80,
    terminalType: 'xterm-256color',
    graceMs: 500,
  })
  let finiteOutput = ''
  finite.output.on('data', chunk => {
    finiteOutput += chunk
  })
  try {
    if ((await finite.done).exitCode !== 7 || !finiteOutput.includes('有限任务正常')) {
      throw new Error('有限终端丢失输出或退出状态')
    }
  } finally {
    await finite.terminate()
  }
}

async function verifyPersistentTerminal(ctx, pwsh, workspace) {
  // 直接装载随包终端后端与真实 ACL，仅使用固定沙箱策略代替模型预设配置。
  const { BashTerminalBackend } = await import(
    pathToFileURL(join(core, 'node_modules/@deepseek-ai/dsh-terminal-bash/lib/index.js')).href
  )
  let persistentOutput = ''
  let persistentExit
  const persistentBackend = new BashTerminalBackend(
    {
      subprocess: ctx.subprocess,
      sandbox: ctx.sandbox,
      get: name => ctx.get(name),
      sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: workspace }) },
      terminals: { hasOwnerActivity: () => true },
      sessionProjections: ctx.sessionProjections,
    },
    {
      backendType: 'shell',
      shellDialect: 'pwsh',
      shellPath: pwsh,
      shellArgs: ['-NoLogo', '-NoProfile'],
      rows: 24,
      cols: 100,
      scrollbackLines: 100,
      scrollbackMaxBytes: 32_768,
      maxReadBytes: 16_384,
      pollIntervalMs: 50,
      exactProbeAfterMs: 150,
      idleSilenceMs: 500,
      handoffGraceMs: 500,
      timeoutMs: 15_000,
      disposeGraceMs: 1_000,
    },
    async spec => {
      const handle = await ctx.subprocess.spawnTerminal(spec)
      void handle.done.then(outcome => {
        persistentExit = outcome
      })
      handle.output.on('data', chunk => {
        persistentOutput = (persistentOutput + chunk).slice(-4000)
      })
      return handle
    },
  )
  const persistent = await persistentBackend
    .spawn({
      type: 'shell',
      sessionId: 'mydsh-native-smoke',
      owner: { id: 'mydsh-native-smoke', ctx, session: {} },
      cwd: workspace,
    })
    .catch(cause => {
      throw new Error(`持久终端启动失败：${JSON.stringify(persistentExit)}:${persistentOutput}`, {
        cause,
      })
    })
  try {
    await persistent.startSend({ text: '$env:MYDSH_PERSISTENT_SMOKE="跨命令保留"', submit: true })
      .done
    const second = await persistent.startSend({
      text: 'Write-Output ("PERSISTENT:" + $env:MYDSH_PERSISTENT_SMOKE)',
      submit: true,
    }).done
    if (!second.viewport.includes('PERSISTENT:跨命令保留')) {
      throw new Error(`持久 PowerShell 没有保留变量：${JSON.stringify(second)}`)
    }
  } finally {
    await persistent.close('验收结束')
  }
}

async function verifyTerminals(ctx, pwsh, workspace) {
  await verifyFiniteTerminal(ctx, pwsh, workspace)
  await verifyPersistentTerminal(ctx, pwsh, workspace)
}

async function spawnOwnedDescendantTerminal(ctx, pwsh) {
  const descendantFile = join(home, 'owned-descendant.pid')
  const command = [
    `$child=Start-Process -FilePath ${quotePowershell(pwsh)}`,
    '-ArgumentList "-NoProfile","-Command","Start-Sleep 90" -WindowStyle Hidden -PassThru;',
    `[IO.File]::WriteAllText(${quotePowershell(descendantFile)},[string]$child.Id);`,
    'Start-Sleep 90',
  ].join(' ')
  const terminal = await ctx.subprocess.spawnTerminal({
    argv: [pwsh, '-NoLogo', '-NoProfile', '-Command', command],
    cwd: home,
    rows: 24,
    cols: 80,
    terminalType: 'xterm-256color',
    graceMs: 1_000,
  })
  terminal.output.resume()
  await waitForMarkerFile(descendantFile)
  await writeFile(join(home, 'owned.pid'), String(terminal.pid))
}

/**
 * Cordis 插件入口：按序验收 Windows 随包工具链、编码模式、ACL 沙箱、凭据权限、Job 与终端清理。
 * 注意：签名必须保持 `export async function apply(ctx)` 以供 `verify-core-runtime.mjs` 包装调用。
 * @param {any} ctx 已注入核心服务的 Cordis 上下文。
 */
export async function apply(ctx) {
  const pwsh = process.env.MYDSH_PWSH_EXECUTABLE
  const git = process.env.MYDSH_GIT_EXECUTABLE
  const coreBundle = core?.toLowerCase().endsWith('.asar') ? dirname(core) : core
  if (
    !pwsh?.startsWith(coreBundle) ||
    !git?.startsWith(coreBundle) ||
    process.env.ELECTRON_RUN_AS_NODE
  ) {
    throw new Error('工具入口或后台 Node 模式隔离无效')
  }
  const version = await runSubprocess(ctx, [
    pwsh,
    '-NoLogo',
    '-NoProfile',
    '-Command',
    '$PSVersionTable.PSVersion.ToString()',
  ])
  if (version.exitCode !== 0 || !version.output.includes('7.6.6')) {
    throw new Error(`随包 PowerShell 启动失败：${version.output}`)
  }
  if ((await runSubprocess(ctx, [git, '--version'])).exitCode !== 0) {
    throw new Error('随包 Git 启动失败')
  }

  const workspace = join(home, "中文 '引号 $ 空格 工作区")
  await mkdir(workspace)
  await verifyCodingModes(ctx, workspace)
  await verifySandboxBoundaries(ctx, pwsh, workspace)

  const shellResult = await (
    await ctx.shell.execute(
      ctx.shell.resolve({
        command: "[IO.File]::WriteAllText('shell.txt','正常')",
        workdir: workspace,
        timeoutMs: 10_000,
        sandboxPolicy: { mode: 'workspace-write', workspaceRoot: workspace },
      }),
    )
  ).result()
  if (shellResult.exitCode !== 0) {
    throw new Error(`Agent PowerShell 执行失败：${JSON.stringify(shellResult)}`)
  }
  const ptc = await ctx.ptcRuntime.run(
    ctx.ptcRuntime.resolve({
      program: '6 * 7',
      bindings: [],
      cwd: workspace,
      timeoutMs: 15_000,
      sandboxPolicy: { mode: 'workspace-write', workspaceRoot: workspace },
    }),
  )
  if (ptc.error || ptc.value !== 42) {
    throw new Error(`PTC 内部 Node 执行失败：${JSON.stringify(ptc)}`)
  }

  await verifyCredentialsPrivateAcl(ctx, pwsh)
  await verifyJobDescendantCleanup(ctx)
  await verifyTerminals(ctx, pwsh, workspace)
  await spawnOwnedDescendantTerminal(ctx, pwsh)
  await access(join(core, 'node_modules/koffi/src/koffi/index.cjs'))
  await writeFile(
    join(home, 'native-result.json'),
    JSON.stringify({
      powershell: version.output.trim(),
      acl: 'partial',
      ptc: ptc.value,
      credentials: 'private',
      persistentShell: 'passed',
      finiteTerminal: 'passed',
      ordinaryDescendants: 'stopped',
    }),
  )
}
