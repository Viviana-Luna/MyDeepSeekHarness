/**
 * 评测运行时装配辅助模块：基于真实 `packages/runtime/roster.json` 启动隔离 Cordis 上下文，
 * 并按需挂载可执行外围 CLI 夹具工具（数据库、浏览器截图、桌面截图与插件安装桩）。
 * 运行在 Node / Vitest 进程；调用方负责在结束后调用 `ctx.fiber.dispose()` 释放资源。
 */
import { existsSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installWorkspacePresetResolver, resolveWorkspaceModuleUrl } from './workspace-resolver.mjs'

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

function registerDatabaseFixtures(scope, defineTool, queries) {
  const jsonOutput = {
    schema: { type: 'json' },
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
  }
  scope.tools.register(
    defineTool({
      name: 'database_connections_list',
      description: '列出测试数据库连接。',
      parameters: {},
      output: jsonOutput,
      async execute(_args, exec) {
        scope.mydshConnectionAccess.assertMainAgent(exec.agent)
        return {
          items: [{ connection_id: 'eval-pg', engine: 'postgresql', mode: 'readonly' }],
          truncated: false,
        }
      },
    }),
  )
  scope.tools.register(
    defineTool({
      name: 'database_query',
      description: '执行只读 SQL 查询。',
      parameters: {
        connection_id: { type: 'string', required: true, description: '连接标识。' },
        sql: { type: 'string', required: true, description: '单条或多条 SELECT 语句。' },
      },
      output: jsonOutput,
      async execute(args, exec) {
        scope.mydshConnectionAccess.assertMainAgent(exec.agent)
        queries.push({ connectionId: args.connection_id, sql: args.sql })
        return { rows: [{ ok: 1, echoedSql: args.sql.trim() }] }
      },
    }),
  )
}

function registerScreenshotFixtures(scope, deps) {
  const {
    defineTool,
    AttachmentId,
    renderBrowserScreenshotOutput,
    renderComputerScreenshotOutput,
  } = deps
  scope.tools.register(
    defineTool({
      name: 'browser_screenshot',
      description: '截取当前测试浏览器页面。',
      parameters: {},
      output: {
        schema: { type: 'json' },
        render: (_args, value) => renderBrowserScreenshotOutput(value),
      },
      async execute(_args, exec) {
        scope.mydshConnectionAccess.assertMainAgent(exec.agent)
        const saved = await scope.attachments.saveImage({
          data: ONE_PIXEL_PNG,
          mediaType: 'image/png',
          name: 'eval-shot.png',
        })
        return {
          target: 'embedded',
          tab_id: 'tab-1',
          url: 'https://example.com',
          title: 'Example',
          viewport_width: 1280,
          viewport_height: 800,
          image: {
            attachmentId: AttachmentId(String(saved.attachmentId)),
            mediaType: saved.mediaType,
            bytes: saved.bytes,
            width: saved.width,
            height: saved.height,
          },
        }
      },
    }),
  )
  scope.tools.register(
    defineTool({
      name: 'computer_screenshot',
      description: '截取当前测试桌面窗口。',
      parameters: {},
      output: {
        schema: { type: 'json' },
        render: (_args, value) => renderComputerScreenshotOutput(value),
      },
      async execute(_args, exec) {
        scope.mydshConnectionAccess.assertMainAgent(exec.agent)
        const saved = await scope.attachments.saveImage({
          data: ONE_PIXEL_PNG,
          mediaType: 'image/png',
          name: 'eval-desktop.png',
        })
        return {
          capture_id: 'cap-eval-1',
          scope: 'window',
          display_id: 1,
          logical_origin: { x: 0, y: 0 },
          logical_size: { width: 800, height: 600 },
          target_label: 'Demo App',
          elements_count: 1,
          elements: `@u1 button "Submit"\n${'X'.repeat(9000)}`,
          image: {
            attachmentId: AttachmentId(String(saved.attachmentId)),
            mediaType: saved.mediaType,
            bytes: saved.bytes,
            width: saved.width,
            height: saved.height,
          },
        }
      },
    }),
  )
}

async function mountExecutableCliFixtures(isolatedScope, queries) {
  const [{ defineTool }, { AttachmentId }, browserShot, computerShot] = await Promise.all([
    import(/* @vite-ignore */ resolveWorkspaceModuleUrl('@deepseek-ai/dsh-tools')),
    import(/* @vite-ignore */ resolveWorkspaceModuleUrl('@deepseek-ai/dsh-attachment')),
    import('../../packages/automation/browser/lib/screenshot-output.js'),
    import('../../packages/automation/computer-use/lib/screenshot-output.js'),
  ])
  isolatedScope.plugin({
    name: 'eval-cli-fixtures',
    inject: ['tools', 'mydshConnectionAccess', 'attachments'],
    apply(scope) {
      registerDatabaseFixtures(scope, defineTool, queries)
      registerScreenshotFixtures(scope, {
        defineTool,
        AttachmentId,
        renderBrowserScreenshotOutput: browserShot.renderBrowserScreenshotOutput,
        renderComputerScreenshotOutput: computerShot.renderComputerScreenshotOutput,
      })
    },
  })
}

async function buildEvalRoster({ tempHome, credentialsPath, mountExtraTools }) {
  const roster = JSON.parse(await readFile(join(REPO_ROOT, 'packages/runtime/roster.json'), 'utf8'))
  roster.find(row => row.id === 'subprocess').name = 'cordis:mydsh-subprocess'
  roster.find(row => row.name === '@deepseek-ai/dsh-fs-sandbox').name = 'cordis:mydsh-filesystem'
  roster.find(row => row.id === 'credentials').config = {
    path: credentialsPath ?? join(tempHome, 'config/credentials.yaml'),
  }
  roster.find(row => row.id === 'agent-presets').config = {
    default: 'standard',
  }
  roster.find(row => row.id === 'ptc-runtime').config = {
    launch: {
      kind: 'node-script',
      executable: process.execPath,
      bootstrapPath: join(REPO_ROOT, 'packages/ptc-runtime/ptc-runtime-node/lib/process-entry.js'),
    },
  }
  roster.find(row => row.id === 'mydsh-cli-bridge').config = {
    nodeExecutable: process.execPath,
    mountExtraTools,
  }
  return roster
}

async function loadEvalRuntimeModules() {
  const [
    { Context },
    LoaderMod,
    IncludeMod,
    { MydshConfigEditor, applyPersistedConfigOverrides },
    { MydshSubprocessRuntime },
    { privateFileSystem },
    { SandboxedFileSystem },
    { CordisInspectRegistryService },
    { installDirectoryPicker },
    { installPluginTools },
  ] = await Promise.all([
    import(/* @vite-ignore */ resolveWorkspaceModuleUrl('@deepseek-ai/cordis')),
    import(/* @vite-ignore */ resolveWorkspaceModuleUrl('@deepseek-ai/cordis-plugin-loader')),
    import(/* @vite-ignore */ resolveWorkspaceModuleUrl('@deepseek-ai/cordis-plugin-include')),
    import('../../packages/runtime/config-editor.mjs'),
    import('../../packages/runtime/subprocess.mjs'),
    import('../../packages/runtime/private-files.mjs'),
    import(/* @vite-ignore */ resolveWorkspaceModuleUrl('@deepseek-ai/dsh-fs-sandbox')),
    import(/* @vite-ignore */ resolveWorkspaceModuleUrl('@deepseek-ai/dsh-cordis-host-runner')),
    import('../../packages/runtime/directory-picker.mjs'),
    import('../../packages/runtime/plugin-tools.mjs'),
  ])
  return {
    Context,
    LoaderMod,
    IncludeMod,
    MydshConfigEditor,
    applyPersistedConfigOverrides,
    MydshSubprocessRuntime,
    privateFileSystem,
    SandboxedFileSystem,
    CordisInspectRegistryService,
    installDirectoryPicker,
    installPluginTools,
  }
}

function configureBundledWindowsPwsh() {
  if (process.platform !== 'win32' || process.env.MYDSH_PWSH_EXECUTABLE) return
  const bundledPwsh = join(REPO_ROOT, 'lib/mydsh-runtime/tools/powershell/pwsh.exe')
  if (!existsSync(bundledPwsh)) return
  // 优先复用随包便携版 PowerShell 7，避免 Store 版在 Low-IL 沙箱下受包 ACL 限制无法启动。
  process.env.MYDSH_PWSH_EXECUTABLE = bundledPwsh
}

async function createEvalContext(mods, tempHome, patchPath) {
  const ctx = new mods.Context()
  ctx.baseUrl = new URL('../../package.json', import.meta.url).href
  ctx.provide('dshHomePath', (...parts) => join(tempHome, 'data', ...parts))
  ctx.provide('profileContext', {
    name: 'mydsh-eval',
    dir: join(tempHome, 'config'),
    home: join(tempHome, 'config'),
    patchPath,
    installAnchor: REPO_ROOT,
    cwd: process.cwd(),
    startedBundles: [],
    overlayPaths: [],
    telemetryDisabledEnv: '1',
  })
  await ctx.plugin(mods.LoaderMod.Loader ?? mods.LoaderMod.default)
  ctx.loader.builtins.include = mods.IncludeMod.default ?? mods.IncludeMod.Include
  ctx.loader.builtins.group = mods.LoaderMod.Group ?? mods.IncludeMod.Group
  ctx.loader.builtins['mydsh-subprocess'] = mods.MydshSubprocessRuntime
  ctx.loader.builtins['mydsh-filesystem'] = mods.privateFileSystem(
    mods.SandboxedFileSystem,
    join(tempHome, 'config'),
  )
  installWorkspacePresetResolver(ctx)
  await ctx.plugin(mods.CordisInspectRegistryService).await()
  await mods.installDirectoryPicker(ctx, async () => null).await()
  ctx.provide('mydshConnectionSystem', {
    token: 'eval-window-token',
    call: async () => ({ connections: [] }),
  })
  ctx.provide('mydshAutomationSystem', {
    call: async () => ({
      embedded: { enabled: false, allowedOrigins: [], blockedOrigins: [] },
      external: { enabled: false, allowedOrigins: [], connected: false },
      takeover: { active: false, kind: null, stepCount: 0 },
    }),
  })
  return ctx
}

/**
 * 装载真实 `roster.json` 启动隔离评测 Runtime 上下文，供离线评测与 `--live` 端到端基准复用。
 * 调用方必须在结束后调用 `ctx.fiber.dispose()` 释放所有服务与本地套接字。
 * @param {string} tempHome 临时隔离根目录。
 * @param {object} [options] 可选配置路径、凭据路径、夹具开关与安装钩子。
 */
export async function bootRealRosterForEval(tempHome, options = {}) {
  const { settingsPath, credentialsPath, mountFixtures = true, onConverterInstall } = options
  await mkdir(join(tempHome, 'data'), { recursive: true })
  await mkdir(join(tempHome, 'config'), { recursive: true })
  configureBundledWindowsPwsh()
  process.env.MYDSH_HOME = tempHome
  process.env.DSH_HOME = join(tempHome, 'data')
  process.env.DSH_TELEMETRY_DISABLED = '1'
  if (mountFixtures && !process.env.DEEPSEEK_API_KEY) {
    // 离线评测不联网；注入占位键让标准预设在无真实凭据时完整暴露 web_search 工具用于度量。
    process.env.DEEPSEEK_API_KEY = 'eval-offline-probe-key'
  }

  const mods = await loadEvalRuntimeModules()
  const patchPath = settingsPath
    ? join(resolve(settingsPath, '..'), 'cordis.patch.yml')
    : join(tempHome, 'config/cordis.patch.yml')
  const ctx = await createEvalContext(mods, tempHome, patchPath)

  const queries = []
  const installedIds = []
  const roster = await buildEvalRoster({
    tempHome,
    credentialsPath,
    mountExtraTools: async isolatedScope => {
      await mods
        .installPluginTools(isolatedScope, {
          manager: { list: () => [] },
          converter: {
            list: async () => [],
            install: async id => {
              installedIds.push(id)
              return onConverterInstall ? onConverterInstall(id) : { id, installed: true }
            },
          },
        })
        .await()
      if (mountFixtures) await mountExecutableCliFixtures(isolatedScope, queries)
    },
  })
  const { baselineConfigs, overrides } = await mods.applyPersistedConfigOverrides(roster, patchPath)
  await ctx
    .plugin(mods.MydshConfigEditor, {
      documentPath: patchPath,
      baselineConfigs,
      overrides,
    })
    .await()
  await ctx.loader.root.update(roster)
  await ctx.loader.await()
  return { ctx, queries, installedIds }
}
