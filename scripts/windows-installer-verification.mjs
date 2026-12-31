/**
 * Windows NSIS 安装包解包验收辅助模块：先用宿主机 7-Zip 取出安装包内的 `app-64.7z` 与
 * `nsis7z.dll`，再编译一次性静默 NSIS 解压器驱动安装包自带的 Nsis7z 插件真正解包，
 * 避免新版 7-Zip 掩盖随包解码器兼容性缺陷。
 * 运行在 Windows 验收 Node 进程；拥有临时目录并在回调结束后于 `finally` 中回收。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const requireBuilder = createRequire(import.meta.resolve('electron-builder'))
const { getMakeNsisPath } = requireBuilder('app-builder-lib/out/toolsets/windows.js')

function escapeNsisLiteral(value) {
  return value.replaceAll('$', () => '$$')
}

function locateSevenZipBinary() {
  const candidateRoots = [process.env.ProgramW6432, process.env.ProgramFiles].filter(Boolean)
  const binary =
    candidateRoots
      .map(dir => join(dir, '7-Zip/7z.exe'))
      .find(candidatePath => existsSync(candidatePath)) ?? '7z.exe'
  try {
    execFileSync(binary, ['i'], { stdio: 'ignore', windowsHide: true, timeout: 10_000 })
  } catch (cause) {
    throw new Error('Windows 安装包验收需要开发机安装完整 7-Zip（7z.exe），应用运行不依赖它。', {
      cause,
    })
  }
  return binary
}

function extractEmbeddedInstallerParts(sevenZip, installerPath, partsDir) {
  execFileSync(
    sevenZip,
    [
      'x',
      '-y',
      '-bd',
      `-o${partsDir}`,
      installerPath,
      '$PLUGINSDIR/app-64.7z',
      '$PLUGINSDIR/nsis7z.dll',
    ],
    {
      stdio: 'pipe',
      windowsHide: true,
      timeout: 60_000,
    },
  )
  const pluginsDir = join(partsDir, '$PLUGINSDIR')
  const archivePath = join(pluginsDir, 'app-64.7z')
  if (!existsSync(archivePath) || !existsSync(join(pluginsDir, 'nsis7z.dll'))) {
    throw new Error('安装包缺少 x64 应用归档或 NSIS 解压插件')
  }
  return { pluginsDir, archivePath }
}

async function runEmbeddedNsisDecoder({ tempDir, pluginsDir, archivePath, outputDir }) {
  const extractorExe = join(tempDir, 'extract.exe')
  const scriptPath = join(tempDir, 'extract.nsi')
  // 临时解压器仅以普通用户权限落盘文件，不写注册表、快捷方式或正式安装目录。
  const scriptLines = [
    'Unicode true',
    'SilentInstall silent',
    'RequestExecutionLevel user',
    'Name "MyDSH 安装包解码验收"',
    `OutFile "${extractorExe}"`,
    `!addplugindir /x86-unicode "${pluginsDir}"`,
    'Section',
    `SetOutPath "${escapeNsisLiteral(outputDir)}"`,
    `Nsis7z::Extract "${escapeNsisLiteral(archivePath)}"`,
    'SectionEnd',
    '',
  ]
  writeFileSync(scriptPath, `\ufeff${scriptLines.join('\n')}`)
  const compiler = await getMakeNsisPath()
  execFileSync(compiler.path, ['/V2', scriptPath], {
    env: { ...process.env, ...compiler.env },
    stdio: 'pipe',
    windowsHide: true,
    timeout: 30_000,
  })
  execFileSync(extractorExe, ['/S'], { stdio: 'pipe', windowsHide: true, timeout: 180_000 })
}

/**
 * 使用 Windows 安装包内置的 `nsis7z.dll` 将 `app-64.7z` 解压到隔离临时目录，再执行调用方验收回调。
 * 解压过程不修改注册表或用户正式安装路径，无论成功或失败都在退出前删除全部临时文件。
 * @param {string} installer 待验收的 Windows NSIS `.exe` 安装包路径。
 * @param {(applicationDirectory: string) => Promise<void> | void} verify 接收解压后应用目录的验收回调。
 * @returns {Promise<void>}
 * @throws 宿主机缺少 `7z.exe`、安装包缺少内层归档/插件或编译执行临时解压器失败时抛出错误。
 */
export async function withExtractedWindowsInstaller(installer, verify) {
  const tempDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'mydsh-installer-verify-')))
  try {
    const partsDir = join(tempDir, 'parts')
    const applicationDir = join(tempDir, 'application')
    mkdirSync(partsDir)
    mkdirSync(applicationDir)

    const sevenZip = locateSevenZipBinary()
    const { pluginsDir, archivePath } = extractEmbeddedInstallerParts(sevenZip, installer, partsDir)
    await runEmbeddedNsisDecoder({
      tempDir,
      pluginsDir,
      archivePath,
      outputDir: applicationDir,
    })
    console.log('已使用安装包自带的 NSIS 插件解压，开始检查实际落盘文件。')
    // NSIS 插件解码失败时仍可能返回 0，因此必须由回调继续校验全部文件摘要与真实启动。
    await verify(applicationDir)
  } finally {
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
}
