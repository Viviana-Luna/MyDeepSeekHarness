/**
 * MyDSH 插件源码转换与生命周期管理集成测试（运行在 Vitest Node 进程）：
 * 使用真实随包 TypeScript/esbuild 工具链与子进程，验证本地源码构建、安装、停用、升级、回滚、
 * Remote Typert 严格校验与卸载、忙碌延迟停用、前端插件持久化字段净化，以及候选失败回退、
 * 篡改重验、exports 校验和保留标识拦截；全部临时目录、服务与 Cordis 上下文在 `finally` 中释放。
 */
import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { build } from 'esbuild'
import { describe, expect, it } from 'vitest'
import { createMydshPluginServices } from '../src/runtime/plugins/index.ts'

const execFileAsync = promisify(execFile)
const SYMLINK_DIR_TYPE = process.platform === 'win32' ? 'junction' : 'dir'

function serializeModuleUrl(filePath: string): string {
  return JSON.stringify(pathToFileURL(filePath).href)
}

async function createSamplePluginSource(
  sourceDir: string,
  version: string,
  shouldThrowOnApply = false,
): Promise<void> {
  await mkdir(sourceDir, { recursive: true })
  const applyBody = shouldThrowOnApply
    ? 'throw new Error("候选版本启动失败")'
    : "ctx.provide('convertedExample', config.label); ctx.provide('convertedHome', config.home)"

  await Promise.all([
    writeFile(
      path.join(sourceDir, 'package.json'),
      JSON.stringify({
        name: 'sample',
        version,
        type: 'module',
        mydshBuild: { backend: 'index.ts' },
      }),
    ),
    writeFile(
      path.join(sourceDir, 'mydsh.plugin.json'),
      JSON.stringify({
        id: 'sample',
        name: '验收插件',
        apiVersion: 1,
        version,
        backend: 'dist/backend.js',
        config: { label: version, home: '/invalid-manifest-home' },
      }),
    ),
    writeFile(
      path.join(sourceDir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          target: 'ES2022',
          strict: true,
          skipLibCheck: true,
          types: [],
        },
        include: ['index.ts'],
      }),
    ),
    writeFile(
      path.join(sourceDir, 'index.ts'),
      `import type { Context } from '@deepseek-ai/cordis';\nexport function apply(ctx: Context, config: { label: string; home: string }) { ${applyBody} }\n`,
    ),
  ])
}

async function createRemotePluginSource(sourceDir: string, exposeExports: boolean): Promise<void> {
  await mkdir(path.join(sourceDir, 'src'), { recursive: true })
  const exportsField = exposeExports
    ? {
        '.': { types: './lib/index.d.ts', default: './dist/backend.js' },
        './typert': { types: './lib/typert.host.d.ts', default: './lib/typert.host.js' },
        './remote': {
          types: './lib/typert.remote-client.d.ts',
          default: './lib/typert.remote-client.js',
        },
      }
    : undefined

  await Promise.all([
    writeFile(
      path.join(sourceDir, 'package.json'),
      JSON.stringify({
        name: 'sample-remote',
        version: '1.0.0',
        type: 'module',
        mydshBuild: { backend: 'src/index.ts' },
        exports: exportsField,
        files: [
          'lib/typert.host.js',
          'lib/typert.host.d.ts',
          'lib/typert.remote-client.js',
          'lib/typert.remote-client.d.ts',
          'lib/typert.remote-client.d.ts.map',
        ],
      }),
    ),
    writeFile(
      path.join(sourceDir, 'mydsh.plugin.json'),
      JSON.stringify({
        id: 'sample-remote',
        name: 'Remote 验收插件',
        apiVersion: 1,
        version: '1.0.0',
        backend: 'dist/backend.js',
      }),
    ),
    writeFile(
      path.join(sourceDir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          target: 'ES2022',
          strict: true,
          skipLibCheck: true,
          types: [],
        },
        include: ['src'],
      }),
    ),
    writeFile(
      path.join(sourceDir, 'src/index.ts'),
      [
        "import { Context, Remote, TypertRemoteService } from '@mydsh/sdk'",
        "declare module '@deepseek-ai/cordis' { interface Context { sampleRemote: SampleRemote } }",
        "export class SampleRemote extends TypertRemoteService { constructor(ctx: Context) { super(ctx, 'sampleRemote') } @Remote echo(value: string): string { return value } }",
        'export function apply(ctx: Context): void { new SampleRemote(ctx) }',
        '',
      ].join('\n'),
    ),
  ])
}

async function prepareLocalToolchain(tempRoot: string): Promise<string> {
  const toolchainDir = path.join(tempRoot, 'toolchain')
  await mkdir(path.join(toolchainDir, 'node_modules/@mydsh'), { recursive: true })

  await Promise.all(
    ['typescript', 'esbuild', 'npm'].map(pkgName =>
      symlink(
        path.join(process.cwd(), 'node_modules', pkgName),
        path.join(toolchainDir, 'node_modules', pkgName),
        SYMLINK_DIR_TYPE,
      ),
    ),
  )

  const manifest = JSON.parse(await readFile('docs/upstream/dsh/manifest.json', 'utf8')) as {
    packages: Array<{ name: string; path: string }>
  }
  await Promise.all(
    manifest.packages.map(async entry => {
      const target = path.join(toolchainDir, 'node_modules', entry.name)
      await mkdir(path.dirname(target), { recursive: true })
      await symlink(path.resolve(entry.path), target, SYMLINK_DIR_TYPE)
    }),
  )

  // 与生产构建保持一致跳过嵌套 node_modules，避免复制工作区链接触发权限或循环链接失败。
  await cp('packages/plugin-sdk', path.join(toolchainDir, 'node_modules/@mydsh/sdk'), {
    recursive: true,
    filter: source => !source.split(path.sep).includes('node_modules'),
  })
  await symlink(
    path.join(process.cwd(), 'packages/plugin-sdk/node_modules'),
    path.join(toolchainDir, 'node_modules/@mydsh/sdk/node_modules'),
    SYMLINK_DIR_TYPE,
  )
  await Promise.all([
    cp('packages/runtime/plugin-typert.mjs', path.join(toolchainDir, 'plugin-typert.js')),
    cp('packages/runtime/canonical-path.mjs', path.join(toolchainDir, 'canonical-path.mjs')),
    writeFile(path.join(toolchainDir, 'package.json'), '{"type":"module"}'),
  ])

  return toolchainDir
}

async function verifyRemotePluginInChildNode(options: {
  readonly tempRoot: string
  readonly toolchainDir: string
  readonly artifactPath: string
}): Promise<string> {
  const bundledServices = path.join(options.tempRoot, 'plugin-services.mjs')
  await build({
    entryPoints: ['src/runtime/plugins/index.ts'],
    outfile: bundledServices,
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
  })

  const toolchainRequire = createRequire(path.join(options.toolchainDir, 'package.json'))
  // Vitest 模块加载器不执行 Node `registerHooks`，须拉起真实 Node 进程核验模块解析钩子与 Typert 严格契约。
  const inlineScript = `
    import assert from 'node:assert/strict';
    import { mkdir } from 'node:fs/promises';
    import { Context } from ${serializeModuleUrl(toolchainRequire.resolve('@deepseek-ai/cordis'))};
    import { TypertRegistry } from ${serializeModuleUrl(toolchainRequire.resolve('@deepseek-ai/dsh-typert-registry'))};
    import { createMydshPluginServices } from ${serializeModuleUrl(bundledServices)};
    import { installPluginResolution } from ${serializeModuleUrl(path.join(process.cwd(), 'packages/runtime/plugin-resolution.mjs'))};
    const home = ${JSON.stringify(path.join(options.tempRoot, 'remote-home'))};
    const toolchain = ${JSON.stringify(options.toolchainDir)};
    await mkdir(home, { recursive: true });
    const hooks = installPluginResolution(toolchain, home);
    const ctx = new Context();
    const services = createMydshPluginServices(ctx, { home, nodeExecutable: process.execPath, toolchainDirectory: toolchain });
    try {
      await ctx.plugin(TypertRegistry);
      await services.initialize();
      await services.manager.install(${JSON.stringify(options.artifactPath)});
      const descriptor = ctx.typert.local.get('sampleRemote/echo');
      const paramCodec = descriptor?.parameters[0]?.codec;
      assert.equal(paramCodec?.mode, 'strict');
      assert.equal(descriptor?.result.mode, 'strict');
      assert.equal(paramCodec.create().parse('内容'), '内容');
      assert.throws(() => paramCodec.create().parse(123));
      assert.throws(() => descriptor.result.create().parse(123));
      await services.manager.disable('sample-remote');
      assert.equal(ctx.typert.local.get('sampleRemote/echo'), undefined);
      console.log('Remote 严格校验与卸载通过');
    } finally {
      await services.dispose();
      await ctx.fiber.dispose();
      hooks.deregister();
    }
  `

  const { stdout } = await execFileAsync(process.execPath, [
    '--input-type=module',
    '-e',
    inlineScript,
  ])
  return stdout
}

describe('MyDSH 插件源码转换与管理服务', () => {
  it('完成本地构建、安装、停用、升级、回滚、Remote 严格契约、忙碌延迟及前端插件托管', async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'mydsh-plugin-'))
    const ctx = new Context()
    await ctx.plugin(LocalSubprocessRuntime).await()

    let isCurrentlyBusy = false
    const toolchainDir = await prepareLocalToolchain(tempRoot)
    const services = createMydshPluginServices(ctx, {
      subprocess: ctx.subprocess,
      home: path.join(tempRoot, 'home'),
      nodeExecutable: process.execPath,
      toolchainDirectory: toolchainDir,
      isBusy: () => (isCurrentlyBusy ? '当前任务仍在使用插件。' : undefined),
    })

    try {
      const sourceDir = path.join(tempRoot, 'source')
      await createSamplePluginSource(sourceDir, '1.0.0')
      const originalSourceText = await readFile(path.join(sourceDir, 'index.ts'), 'utf8')
      await services.initialize()

      const v1Job = await services.converter.prepare({ kind: 'local', path: sourceDir })
      await services.converter.validate(v1Job.id)
      await services.converter.install(v1Job.id)

      expect(ctx.get('convertedExample')).toBe('1.0.0')
      expect(ctx.get('convertedHome')).toBe(path.join(tempRoot, 'home/data/plugins/sample'))
      expect(services.manager.list()[0]?.running).toBe(true)

      await services.manager.disable('sample')
      expect(ctx.get('convertedExample')).toBeUndefined()
      expect(services.manager.list()[0]?.running).toBe(false)

      await services.manager.enable('sample')
      await createSamplePluginSource(sourceDir, '2.0.0')
      const v2Job = await services.converter.prepare({ kind: 'local', path: sourceDir })
      await services.converter.validate(v2Job.id)
      await services.converter.install(v2Job.id)
      expect(ctx.get('convertedExample')).toBe('2.0.0')

      await services.manager.rollback('sample')
      expect(ctx.get('convertedExample')).toBe('1.0.0')

      const remoteSourceDir = path.join(tempRoot, 'remote-source')
      await createRemotePluginSource(remoteSourceDir, true)
      const remoteJob = await services.converter.prepare({ kind: 'local', path: remoteSourceDir })
      const validatedRemote = await services.converter.validate(remoteJob.id)
      if (!validatedRemote.artifact) {
        throw new Error('Remote 插件校验未产出产物路径')
      }
      const childStdout = await verifyRemotePluginInChildNode({
        tempRoot,
        toolchainDir,
        artifactPath: validatedRemote.artifact,
      })
      expect(childStdout).toContain('Remote 严格校验与卸载通过')

      isCurrentlyBusy = true
      expect((await services.manager.disable('sample')).status).toBe('pending')
      expect(services.manager.list()[0]?.running).toBe(true)
      expect(ctx.get('convertedExample')).toBe('1.0.0')

      isCurrentlyBusy = false
      await services.manager.disable('sample')
      expect(services.manager.list()[0]?.running).toBe(false)

      const frontendDir = path.join(tempRoot, 'frontend')
      await mkdir(frontendDir)
      await writeFile(
        path.join(frontendDir, 'mydsh.plugin.json'),
        JSON.stringify({
          id: 'sample-ui',
          name: '前端插件',
          version: '1.0.0',
          apiVersion: 1,
          frontend: 'client.js',
        }),
      )
      await writeFile(
        path.join(frontendDir, 'client.js'),
        'globalThis.__MYDSH_PLUGINS__.define("sample-ui", function() {})\n',
      )

      expect((await services.manager.install(frontendDir)).running).toBe(true)
      isCurrentlyBusy = true
      expect((await services.manager.disable('sample-ui')).running).toBe(true)
      isCurrentlyBusy = false
      expect((await services.manager.disable('sample-ui')).running).toBe(false)

      const persistedConfig = await readFile(
        path.join(tempRoot, 'home/config/plugins.json'),
        'utf8',
      )
      expect(persistedConfig).not.toContain('"running"')
      expect(await readFile(path.join(v1Job.directory, 'index.ts'), 'utf8')).toBe(
        originalSourceText,
      )
    } finally {
      await services.dispose()
      await ctx.fiber.dispose()
      await rm(tempRoot, { recursive: true, force: true })
    }
  }, 30_000)

  it('候选版本启动失败自动回退旧版，拦截篡改产物、缺失 exports 与核心保留标识', async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'mydsh-plugin-failure-'))
    const ctx = new Context()
    await ctx.plugin(LocalSubprocessRuntime).await()
    const toolchainDir = await prepareLocalToolchain(tempRoot)
    const services = createMydshPluginServices(ctx, {
      subprocess: ctx.subprocess,
      home: path.join(tempRoot, 'home'),
      nodeExecutable: process.execPath,
      toolchainDirectory: toolchainDir,
    })

    try {
      await services.initialize()
      const sourceDir = path.join(tempRoot, 'source')
      await createSamplePluginSource(sourceDir, '1.0.0')
      const stableJob = await services.converter.prepare({ kind: 'local', path: sourceDir })
      await services.converter.validate(stableJob.id)
      await services.converter.install(stableJob.id)

      await createSamplePluginSource(sourceDir, '2.0.0', true)
      const brokenJob = await services.converter.prepare({ kind: 'local', path: sourceDir })
      await services.converter.validate(brokenJob.id)
      await expect(services.converter.install(brokenJob.id)).rejects.toThrow('已保留原版本')
      expect(ctx.get('convertedExample')).toBe('1.0.0')
      expect(services.manager.list()[0]?.version).toBe('1.0.0')

      await writeFile(path.join(brokenJob.directory, 'index.ts'), '源码已经修改\n')
      await expect(services.converter.install(brokenJob.id)).rejects.toThrow('重新验证')

      const incompleteRemoteDir = path.join(tempRoot, 'remote-source')
      await createRemotePluginSource(incompleteRemoteDir, false)
      const incompleteRemoteJob = await services.converter.prepare({
        kind: 'local',
        path: incompleteRemoteDir,
      })
      await expect(services.converter.validate(incompleteRemoteJob.id)).rejects.toThrow(
        '必须公开 ./typert、./remote',
      )

      const reservedPluginDir = path.join(tempRoot, 'reserved')
      await cp(services.manager.list()[0]!.directory, reservedPluginDir, { recursive: true })
      const manifestPath = path.join(reservedPluginDir, 'mydsh.plugin.json')
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>
      await writeFile(manifestPath, JSON.stringify({ ...manifest, id: 'mydsh.reserved' }))
      await expect(services.manager.install(reservedPluginDir)).rejects.toThrow('保留标识')
    } finally {
      await services.dispose()
      await ctx.fiber.dispose()
      await rm(tempRoot, { recursive: true, force: true })
    }
  }, 30_000)
})
