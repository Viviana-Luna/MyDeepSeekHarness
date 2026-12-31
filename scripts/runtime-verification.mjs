/**
 * 真实 Electron 运行时隔离验收驱动：在临时目录内构造自包含的用户目录与 Git 夹具仓库，
 * 按需校验随包核心归档与工具链，并在退出、超时或取消时强制回收子进程与临时目录。
 * 运行在 Node 验收父进程；拥有临时目录与受管验收子进程，均在 finally 中释放。
 */
import { extractFile } from '@electron/asar'
import { execFile, execFileSync, spawn } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

// 预留宽于主进程 480s 超时的 30s 收尾缓冲，确保超时前优先输出结构化验收报告并完成清理。
const DEFAULT_TIMEOUT_MS = 510_000
// 缓存目录避免以 mydsh-verify- 开头，防止干扰临时目录泄漏断言，同时与验收目录保持同卷。
const VERIFY_CACHE_ROOT = join(tmpdir(), 'mydsh-cache-v1')
const PROJECT_TEMPLATE_VERSION = 'project-template-v2'
const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO5+kL8AAAAASUVORK5CYII=',
  'base64',
)
const DEEP_CLASS_NAME =
  'DeepWorkspaceControllerWithAnIntentionallyLongNameForHorizontalTreeVerification'

const STRIPPED_ENV_KEYS = new Set([
  'DSH_HOME',
  'DSH_CLI',
  'MYDSH_DSH_CLI',
  'DSH_DESKTOP_DSH_COMMAND',
  'ELECTRON_RUN_AS_NODE',
  'NODE_PATH',
  'NODE_OPTIONS',
  'PATH',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'DSH_AGENTS_HOME',
  'MYDSH_HOME',
  'MYDSH_VERIFY_HOME',
  'MYDSH_VERIFY_PROJECT',
  'DEEPSEEK_API_KEY',
  'DEEPSEEK_BASE_URL',
])

function assertHostGitAvailable() {
  const pathValue = process.env.PATH ?? process.env.Path ?? ''
  const binaries = process.platform === 'win32' ? ['git.exe', 'git.cmd', 'git'] : ['git']
  const segments = pathValue
    .split(delimiter)
    .map(segment => segment.trim())
    .filter(Boolean)
  const found = segments.some(segment => binaries.some(bin => existsSync(join(segment, bin))))
  if (!found) {
    throw new Error('当前环境 PATH 中未找到 git 可执行文件，无法准备验收项目。')
  }
}

function writeSkillFixtures(targetRoot) {
  for (let index = 1; index <= 24; index += 1) {
    const id = `verification-skill-${String(index).padStart(2, '0')}`
    const skillDir = join(targetRoot, 'agents/skills', id)
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      [
        '---',
        `name: ${id}`,
        'description: 隔离验收技能，用于验证命令面板搜索和滚动。',
        '---',
        '',
        '仅用于 MyDSH 界面验收，不执行外部操作。',
        '',
      ].join('\n'),
    )
  }
}

function writeDeepSourceTree(projectDir) {
  const segments = [
    'src',
    ...Array.from({ length: 39 }, (_, index) => `level-${String(index + 1).padStart(2, '0')}`),
  ]
  let current = projectDir
  for (const segment of segments) {
    current = join(current, segment)
    mkdirSync(current, { recursive: true, mode: 0o700 })
  }
  const fields = Array.from(
    { length: 50_000 },
    (_, index) => `  private int value${String(index + 1).padStart(5, '0')};`,
  )
  const deepSource = [
    'package verification;',
    '',
    '// 中文注释用于验证语义高亮',
    `public final class ${DEEP_CLASS_NAME} {`,
    '  private final String state = "ready";',
    ...fields,
    '}',
    '',
  ].join('\n')
  writeFileSync(join(current, `${DEEP_CLASS_NAME}.java`), deepSource, { mode: 0o600 })
  writeFileSync(
    join(current, 'ApplicationSecurityConfiguration.java'),
    'package verification;\npublic final class ApplicationSecurityConfiguration {}\n',
    { mode: 0o600 },
  )
  writeFileSync(join(current, 'index.ts'), 'export const ready = true\n', { mode: 0o600 })
}

function initializeVerificationGitRepo(projectDir) {
  const runGit = (...args) => {
    execFileSync('git', args, { cwd: projectDir, stdio: 'ignore', windowsHide: true })
  }
  runGit('init')
  runGit('config', 'core.longpaths', 'true')
  runGit('config', 'user.name', 'MyDSH Verifier')
  runGit('config', 'user.email', 'verifier@mydsh.invalid')
  runGit('add', '--', 'README.md', 'package.json', 'large-preview.png', 'src')
  runGit('commit', '-m', '初始化验收项目')
  // 构造超出单屏高度的提交历史，以便验收右侧提交列表滚动到最早记录。
  for (let index = 1; index <= 18; index += 1) {
    runGit('commit', '--allow-empty', '-m', `检查长提交列表的滚动与显示 ${String(index)}`)
  }
  runGit('branch', '-M', 'dev')
  writeFileSync(join(projectDir, 'scratch.md'), 'Source Control 写路径验收\n', { mode: 0o600 })
}

function populateProjectTemplate(targetRoot) {
  writeSkillFixtures(targetRoot)
  const projectDir = join(targetRoot, 'project')
  mkdirSync(projectDir, { recursive: true, mode: 0o700 })
  writeFileSync(join(projectDir, 'README.md'), '# MyDSH 验收项目\n', { mode: 0o600 })
  const manifest = {
    name: 'mydsh-verification-project',
    private: true,
    scripts: { dev: 'vite --host 127.0.0.1' },
  }
  writeFileSync(join(projectDir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`, {
    mode: 0o600,
  })
  writeFileSync(
    join(projectDir, 'large-preview.png'),
    Buffer.concat([ONE_PIXEL_PNG, Buffer.alloc(2 * 1024 * 1024)]),
    { mode: 0o600 },
  )
  writeDeepSourceTree(projectDir)
  initializeVerificationGitRepo(projectDir)
}

function ensureCachedProjectTemplate() {
  assertHostGitAvailable()
  const templateDir = join(VERIFY_CACHE_ROOT, PROJECT_TEMPLATE_VERSION)
  const readyMarker = join(templateDir, '.ready')
  if (existsSync(readyMarker)) return templateDir
  mkdirSync(VERIFY_CACHE_ROOT, { recursive: true })
  const stagingDir = mkdtempSync(join(VERIFY_CACHE_ROOT, 'staging-project-'))
  try {
    populateProjectTemplate(stagingDir)
    writeFileSync(join(stagingDir, '.ready'), '1\n')
    try {
      renameSync(stagingDir, templateDir)
    } catch {
      if (!existsSync(readyMarker)) {
        rmSync(templateDir, { recursive: true, force: true })
        renameSync(stagingDir, templateDir)
      }
    }
  } finally {
    rmSync(stagingDir, { recursive: true, force: true })
  }
  return templateDir
}

function createVerificationProject(verifyHome) {
  const templateDir = ensureCachedProjectTemplate()
  cpSync(join(templateDir, 'agents'), join(verifyHome, 'agents'), { recursive: true })
  const projectDir = join(verifyHome, 'project')
  cpSync(join(templateDir, 'project'), projectDir, { recursive: true })
  return projectDir
}

function resolveSystemPath() {
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot ?? 'C:\\Windows'
    return [join(systemRoot, 'System32'), systemRoot].join(';')
  }
  return '/usr/bin:/bin:/usr/sbin:/sbin'
}

function buildIsolatedEnvironment({ verifyHome, mydshHome, verifyProject, useSystemKeychain }) {
  // 剥离外部 Host、Node 覆盖与用户路径，保证独立运行时验收不依赖宿主机工具链。
  const baseEnv = { ...process.env }
  for (const key of Object.keys(baseEnv)) {
    const lookupKey = process.platform === 'win32' ? key.toUpperCase() : key
    if (STRIPPED_ENV_KEYS.has(lookupKey)) delete baseEnv[key]
  }
  const systemPath = resolveSystemPath()
  const childEnv = {
    ...baseEnv,
    PATH: systemPath,
    HOME: useSystemKeychain ? homedir() : verifyHome,
    USERPROFILE: verifyHome,
    APPDATA: join(verifyHome, 'AppData/Roaming'),
    LOCALAPPDATA: join(verifyHome, 'AppData/Local'),
    DSH_AGENTS_HOME: join(verifyHome, 'agents'),
    MYDSH_HOME: mydshHome,
    MYDSH_VERIFY_HOME: verifyHome,
    MYDSH_VERIFY_PROJECT: verifyProject,
    // 注入离线占位凭据与不可达端点，在离线状态下开放模型目录并阻断真实外网请求。
    DEEPSEEK_API_KEY: 'sk-mydsh-verify-offline-only',
    DEEPSEEK_BASE_URL: 'https://api.deepseek.invalid/anthropic',
  }
  return { baseEnv, childEnv, systemPath }
}

function processTargetExists(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error?.code === 'ESRCH') return false
    throw error
  }
}

async function waitUntilProcessExits(pid, maxAttempts) {
  /* oxlint-disable no-await-in-loop -- 进程存活探测必须按固定周期串行轮询。 */
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    await new Promise(done => {
      setTimeout(done, 100)
    })
    if (!processTargetExists(pid)) return true
  }
  /* oxlint-enable no-await-in-loop */
  return false
}

function sendSignalSafely(pid, signalName) {
  try {
    process.kill(pid, signalName)
    return true
  } catch (error) {
    if (error?.code === 'ESRCH') return false
    throw error
  }
}

async function stopRecordedRuntime(verifyHome) {
  const pidPath = join(verifyHome, 'runtime.pid')
  if (!existsSync(pidPath)) return
  const pid = Number(readFileSync(pidPath, 'utf8').trim())
  if (!Number.isSafeInteger(pid) || pid <= 1) {
    throw new Error('验收 Runtime PID 记录无效，拒绝执行清理。')
  }
  if (!processTargetExists(pid)) return
  if (!sendSignalSafely(pid, 'SIGTERM')) return
  if (await waitUntilProcessExits(pid, 20)) return
  if (!sendSignalSafely(pid, 'SIGKILL')) return
  if (await waitUntilProcessExits(pid, 10)) return
  throw new Error('无法清理验收创建的 MyDSH Runtime 进程。')
}

function resolveBundledRuntimeRoot(command, args, cwd) {
  if (args?.[0] === '.') return join(cwd, 'lib/mydsh-runtime')
  return process.platform === 'win32'
    ? join(dirname(command), 'resources/mydsh-runtime')
    : resolve(dirname(command), '../Resources/mydsh-runtime')
}

function assertIsolatedHomeLayout(mydshHome) {
  for (const sub of ['plugins', 'data', 'config', 'conversions', 'cache']) {
    if (!existsSync(join(mydshHome, sub))) {
      throw new Error(`应用没有在隔离 MYDSH_HOME 中初始化 ${sub} 目录。`)
    }
  }
  if (!existsSync(join(mydshHome, 'data/format.json'))) {
    throw new Error('应用没有在隔离 MYDSH_HOME 中写入数据格式门禁 format.json。')
  }
  if (existsSync(join(mydshHome, 'runtime'))) {
    throw new Error('就地运行核心不应向用户目录复制 ~/.mydsh/runtime 文件树。')
  }
}

function readBundledPackageVersion(asarPath, unpackedRoot, packageName) {
  const unpackedManifest = join(unpackedRoot, 'node_modules', packageName, 'package.json')
  if (existsSync(unpackedManifest)) {
    return JSON.parse(readFileSync(unpackedManifest, 'utf8')).version
  }
  const archived = extractFile(asarPath, join('node_modules', packageName, 'package.json'))
  return JSON.parse(archived.toString('utf8')).version
}

async function verifyBundledRuntimeTools(options) {
  const { command, args, cwd, verifyHome, mydshHome, baseEnv, systemPath } = options
  assertIsolatedHomeLayout(mydshHome)
  const bundleRoot = resolveBundledRuntimeRoot(command, args, cwd)
  const asarPath = join(bundleRoot, 'runtime.asar')
  const unpackedRoot = join(bundleRoot, 'runtime.asar.unpacked')
  if (!existsSync(asarPath) || !existsSync(unpackedRoot)) {
    throw new Error(`随包核心归档或解包目录缺失：${bundleRoot}`)
  }
  const toolEnv = {
    ...baseEnv,
    PATH: systemPath,
    MYDSH_HOME: mydshHome,
    ELECTRON_RUN_AS_NODE: '1',
    NPM_CONFIG_USERCONFIG: join(verifyHome, 'empty.npmrc'),
    NPM_CONFIG_CACHE: join(verifyHome, 'npm-cache'),
  }
  writeFileSync(toolEnv.NPM_CONFIG_USERCONFIG, '', { mode: 0o600 })

  const verifyCliVersion = async (packageName, rootPath, entry) => {
    const expected = readBundledPackageVersion(asarPath, unpackedRoot, packageName)
    const entryPath = join(rootPath, 'node_modules', packageName, entry)
    const { stdout } = await execFileAsync(command, [entryPath, '--version'], {
      env: toolEnv,
      encoding: 'utf8',
      timeout: 10_000,
    })
    if (!stdout.includes(expected)) {
      throw new Error(`随包 ${packageName} 没有通过应用自带 Node 的执行验收。`)
    }
  }

  const verifyEsbuildApi = async () => {
    const expected = readBundledPackageVersion(asarPath, unpackedRoot, 'esbuild')
    const probe =
      "const esbuild = require(process.argv[1]); const result = esbuild.transformSync('const answer: number = 42', { loader: 'ts' }); if (!result.code.includes('42')) throw new Error('esbuild 编译结果无效'); console.log(esbuild.version)"
    const mainEntry = join(unpackedRoot, 'node_modules/esbuild/lib/main.js')
    const { stdout } = await execFileAsync(command, ['-e', probe, mainEntry], {
      env: toolEnv,
      encoding: 'utf8',
      timeout: 10_000,
    })
    if (stdout.trim() !== expected) {
      throw new Error('随包 esbuild 未通过 API 版本与原生编译验收。')
    }
  }

  await Promise.all([
    verifyCliVersion('typescript', unpackedRoot, 'bin/tsc'),
    verifyCliVersion('npm', asarPath, 'bin/npm-cli.js'),
    verifyEsbuildApi(),
  ])
}

async function runManagedProcess({ command, args, cwd, env, timeoutMs, signal, onChild }) {
  let stdout = ''
  let stderr = ''
  let timedOut = false
  const outcome = await new Promise((resolveExit, rejectExit) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    onChild(child)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      stdout += chunk
      process.stdout.write(chunk)
    })
    child.stderr.on('data', chunk => {
      stderr += chunk
      process.stderr.write(chunk)
    })
    let forcedKillTimer
    const terminateChild = () => {
      child.kill('SIGTERM')
      forcedKillTimer ??= setTimeout(() => {
        child.kill('SIGKILL')
      }, 5_000)
    }
    const deadlineTimer = setTimeout(() => {
      timedOut = true
      terminateChild()
    }, timeoutMs)
    const cleanupListeners = () => {
      signal?.removeEventListener('abort', terminateChild)
      clearTimeout(deadlineTimer)
      if (forcedKillTimer !== undefined) clearTimeout(forcedKillTimer)
    }
    signal?.addEventListener('abort', terminateChild, { once: true })
    if (signal?.aborted) terminateChild()
    child.once('error', error => {
      cleanupListeners()
      rejectExit(error)
    })
    child.once('close', (code, exitSignal) => {
      cleanupListeners()
      resolveExit({ code, signal: exitSignal })
    })
  })
  return { ...outcome, stdout, stderr, timedOut }
}

async function cleanupVerificationHome(child, verifyHome, label) {
  try {
    if (child !== undefined && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
    }
    await stopRecordedRuntime(verifyHome)
  } finally {
    try {
      if (process.env.MYDSH_VERIFY_INSPECT === '1') {
        console.log(`${label}截图查看窗口：${join(verifyHome, 'artifacts')}；45 秒后自动清理。`)
        await new Promise(done => {
          setTimeout(done, 45_000)
        })
      }
    } finally {
      await rm(verifyHome, { recursive: true, force: true, maxRetries: 30, retryDelay: 150 })
    }
  }
}

/**
 * 在隔离临时目录内启动目标命令进行真实运行时验收，并在退出后校验产物与回收全部资源。
 * 若传入已中止的 `signal`，不会创建临时目录或启动子进程；无论成功失败都会清理隔离目录。
 * @param {object} options 验收命令、参数、工作目录、标签、超时与隔离选项。
 * @returns {Promise<{ stdout: string, stderr: string, verifyHome: string, mydshHome: string }>}
 */
export async function runRuntimeVerification({
  command,
  args,
  cwd,
  label,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  requireRuntime = false,
  useSystemKeychain = false,
  coldInstall: _coldInstall = false,
  signal,
}) {
  if (signal?.aborted) throw new Error(`${label}已取消。`)
  // Windows 临时目录可能返回 8.3 短路径；使用 native realpath 统一为规范长路径。
  const verifyHome = realpathSync.native(mkdtempSync(join(tmpdir(), 'mydsh-verify-')))
  console.log(`${label}隔离验收目录：${verifyHome}`)
  const mydshHome = join(verifyHome, 'mydsh')
  // 预先创建 Chromium/Electron 依赖的隔离用户子目录，防止启动阶段路径探测失败。
  for (const subDir of ['AppData/Roaming', 'AppData/Local', 'Downloads']) {
    mkdirSync(join(verifyHome, subDir), { recursive: true })
  }
  let child
  try {
    const verifyProject = realpathSync.native(createVerificationProject(verifyHome))
    if (signal?.aborted) throw new Error(`${label}已取消。`)
    const { baseEnv, childEnv, systemPath } = buildIsolatedEnvironment({
      verifyHome,
      mydshHome,
      verifyProject,
      useSystemKeychain,
    })
    const runResult = await runManagedProcess({
      command,
      args,
      cwd,
      env: childEnv,
      timeoutMs,
      signal,
      onChild: spawned => {
        child = spawned
      },
    })
    if (signal?.aborted) throw new Error(`${label}已取消。`)
    if (runResult.timedOut) throw new Error(`${label}超过 ${String(timeoutMs)}ms 总时限。`)
    if (runResult.code !== 0) {
      throw new Error(
        `${label}失败，退出码 ${String(runResult.code)}，信号 ${String(runResult.signal)}。`,
      )
    }
    if (requireRuntime) {
      await verifyBundledRuntimeTools({
        command,
        args,
        cwd,
        verifyHome,
        mydshHome,
        baseEnv,
        systemPath,
      })
    }
    return { stdout: runResult.stdout, stderr: runResult.stderr, verifyHome, mydshHome }
  } finally {
    await cleanupVerificationHome(child, verifyHome, label)
  }
}
