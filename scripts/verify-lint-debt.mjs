/**
 * lint 规模豁免清单门禁：验证 `.oxlintrc.json` 中逐文件关闭规模规则的待整理豁免仍处于必需状态。
 * 临时去除这些逐文件豁免后在仓库根目录调用 `oxlint` 重检清单内文件；若某个文件已不再违反对应规则
 * 或文件已被删除，则以非零退出码要求同步移除冗余条目。
 * 运行在构建/CI 校验 Node 进程；拥有的临时配置文件在 `finally` 中自动删除。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const OXLINT_CONFIG_NAME = '.oxlintrc.json'
// 临时配置文件必须落在仓库根目录，否则 oxlint 按配置文件目录解析 `**/*.tsx` 等规则会产生偏差。
const TEMP_CONFIG_NAME = '.oxlintrc.verify-lint-debt.tmp.json'
const UNIX_VIOLATION_PATTERN = /^(.+?):\d+:\d+: .*\[(?:Error|Warning)\/eslint\(([^)]+)\)\]$/u
const GLOB_META_PATTERN = /[*?[\]{}]/u

function isPerFileDebtOverride(override) {
  const allOff = Object.values(override.rules).every(level => level === 'off')
  const concreteFilesOnly = override.files.every(pattern => !GLOB_META_PATTERN.test(pattern))
  return allOff && concreteFilesOnly
}

function parseUnixViolations(stdout) {
  const violationsByFile = new Map()
  for (const rawLine of stdout.split('\n')) {
    const match = UNIX_VIOLATION_PATTERN.exec(rawLine.trim())
    if (match === null) continue
    const [, filePath, ruleName] = match
    let rules = violationsByFile.get(filePath)
    if (rules === undefined) {
      rules = new Set()
      violationsByFile.set(filePath, rules)
    }
    rules.add(ruleName)
  }
  return violationsByFile
}

function lintFilesStrictly(strictConfig, targetFiles) {
  if (targetFiles.length === 0) return new Map()
  const tempConfigPath = join(REPO_ROOT, TEMP_CONFIG_NAME)
  writeFileSync(tempConfigPath, JSON.stringify(strictConfig))
  try {
    const oxlintBin = join(REPO_ROOT, 'node_modules', '.bin', 'oxlint')
    const result = spawnSync(
      oxlintBin,
      ['-c', tempConfigPath, '--format', 'unix', ...targetFiles],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        // Windows 下 node_modules/.bin 入口为 .cmd 包装脚本，需通过 Shell 调用。
        shell: process.platform === 'win32',
      },
    )
    if (result.error !== undefined) throw result.error
    return parseUnixViolations(result.stdout)
  } finally {
    rmSync(tempConfigPath, { force: true })
  }
}

function runLintDebtGate() {
  const rawConfig = JSON.parse(readFileSync(join(REPO_ROOT, OXLINT_CONFIG_NAME), 'utf8'))
  const debtOverrides = rawConfig.overrides.filter(isPerFileDebtOverride)
  const { $schema: _ignoredSchema, ...configWithoutSchema } = rawConfig
  const strictConfig = {
    ...configWithoutSchema,
    overrides: rawConfig.overrides.filter(override => !isPerFileDebtOverride(override)),
  }

  const allDebtFiles = [...new Set(debtOverrides.flatMap(override => override.files))]
  const missingFiles = new Set(allDebtFiles.filter(file => !existsSync(join(REPO_ROOT, file))))
  const failures = [...missingFiles].map(
    file => `${file} 已不存在，请从 ${OXLINT_CONFIG_NAME} 的豁免中删除`,
  )

  const existingFiles = allDebtFiles.filter(file => !missingFiles.has(file))
  const violationsByFile = lintFilesStrictly(strictConfig, existingFiles)

  let entryCount = 0
  for (const override of debtOverrides) {
    const ruleNames = Object.keys(override.rules)
    for (const ruleName of ruleNames) {
      for (const file of override.files) {
        entryCount += 1
        if (missingFiles.has(file) || violationsByFile.get(file)?.has(ruleName)) continue
        failures.push(
          `${file} 已满足 ${ruleName}，请从 ${OXLINT_CONFIG_NAME} 的 ${ruleName} 豁免中删除`,
        )
      }
    }
  }

  if (failures.length > 0) {
    for (const failure of failures) {
      console.error(`verify-lint-debt: ${failure}`)
    }
    process.exitCode = 1
    return
  }
  console.log(`verify-lint-debt: ${String(entryCount)} 条待整理豁免均仍有必要。`)
}

runLintDebtGate()
