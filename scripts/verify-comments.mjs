/**
 * 中文注释规范门禁：依据 `docs/code-style.md` 检查全部 MyDSH 自有源码是否具备：
 * 1. 首条语句之前的说明性中文文件头注释；
 * 2. 每个导出声明之前紧邻的中文 JSDoc（以 `/**` 开头的块注释）。
 * 同时核验 `scripts/comment-debt.json` 中的历史豁免清单只减不增：已达标或已删除的条目会触发失败。
 * 运行在构建/CI 校验 Node 进程，不持有长期资源。
 */
import { readFileSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import ts from 'typescript'
import { listMydshSourceFiles } from './mydsh-source-files.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const DEBT_MANIFEST_PATH = 'scripts/comment-debt.json'
const HAN_CHAR_PATTERN = /\p{Script=Han}/u
const LINT_CONTROL_PATTERN = /^\s*(?:\/\/|\/\*)\s*(?:oxlint|eslint)-(?:disable|enable)/u

const SCRIPT_KIND_BY_EXT = {
  '.ts': ts.ScriptKind.TS,
  '.tsx': ts.ScriptKind.TSX,
  '.js': ts.ScriptKind.JS,
  '.mjs': ts.ScriptKind.JS,
  '.cjs': ts.ScriptKind.JS,
}

function readLeadingCommentTexts(fullText, position) {
  const ranges = ts.getLeadingCommentRanges(fullText, position) ?? []
  return ranges.map(range => fullText.slice(range.pos, range.end))
}

function isChineseExplanation(commentText) {
  return HAN_CHAR_PATTERN.test(commentText) && !LINT_CONTROL_PATTERN.test(commentText)
}

function hasChineseFileHeader(sourceFile) {
  const fullText = sourceFile.getFullText()
  const shebang = ts.getShebang(fullText)
  const scanStart = shebang === undefined ? 0 : shebang.length
  return readLeadingCommentTexts(fullText, scanStart).some(isChineseExplanation)
}

function isExportedStatement(statement) {
  if (ts.isExportAssignment(statement)) return true
  const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined
  return modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword) ?? false
}

function describeExportedSymbol(statement) {
  if (ts.isVariableStatement(statement)) {
    return statement.declarationList.declarations.map(item => item.name.getText()).join(', ')
  }
  if (ts.isExportAssignment(statement)) return 'default'
  return statement.name?.getText() ?? 'default'
}

function hasAdjacentChineseJsDoc(statement, fullText) {
  const comments = readLeadingCommentTexts(fullText, statement.getFullStart())
  const nearest = comments.at(-1)
  return nearest !== undefined && nearest.startsWith('/**') && isChineseExplanation(nearest)
}

function collectUndocumentedExports(sourceFile) {
  const fullText = sourceFile.getFullText()
  const missing = []
  let previousFunctionName
  for (const statement of sourceFile.statements) {
    const currentFunctionName = ts.isFunctionDeclaration(statement)
      ? statement.name?.getText()
      : undefined
    // 同名函数重载共享首个声明前的 JSDoc，后续重载签名与实现不重复要求注释。
    const isOverloadTail =
      currentFunctionName !== undefined && currentFunctionName === previousFunctionName
    previousFunctionName = currentFunctionName
    if (!isExportedStatement(statement) || isOverloadTail) continue
    if (hasAdjacentChineseJsDoc(statement, fullText)) continue
    const lineNumber = sourceFile.getLineAndCharacterOfPosition(statement.getStart()).line + 1
    missing.push(`第 ${String(lineNumber)} 行 ${describeExportedSymbol(statement)}`)
  }
  return missing
}

function auditSourceFile(relativePath) {
  const content = readFileSync(join(REPO_ROOT, relativePath), 'utf8')
  const sourceFile = ts.createSourceFile(
    relativePath,
    content,
    ts.ScriptTarget.Latest,
    true,
    SCRIPT_KIND_BY_EXT[extname(relativePath)],
  )
  const problems = hasChineseFileHeader(sourceFile) ? [] : ['缺少说明模块职责的中文文件头注释']
  for (const item of collectUndocumentedExports(sourceFile)) {
    problems.push(`导出声明缺少中文 JSDoc：${item}`)
  }
  return problems
}

function runCommentGate() {
  const managedFiles = listMydshSourceFiles(REPO_ROOT)
  const debtList = JSON.parse(readFileSync(join(REPO_ROOT, DEBT_MANIFEST_PATH), 'utf8'))
  const debtSet = new Set(debtList.files)
  const failures = []

  for (const file of managedFiles) {
    const problems = auditSourceFile(file)
    if (debtSet.has(file)) {
      if (problems.length === 0) {
        failures.push(`${file} 已达标，请从 ${DEBT_MANIFEST_PATH} 中删除`)
      }
      continue
    }
    for (const problem of problems) {
      failures.push(`${file}：${problem}`)
    }
  }

  const existingSet = new Set(managedFiles)
  for (const debtFile of debtSet) {
    if (!existingSet.has(debtFile)) {
      failures.push(`${DEBT_MANIFEST_PATH} 登记的 ${debtFile} 已不存在，请删除该条目`)
    }
  }

  if (failures.length > 0) {
    for (const failure of failures) {
      console.error(`verify-comments: ${failure}`)
    }
    console.error('verify-comments: 注释要求见 docs/code-style.md 的“注释”一节。')
    process.exitCode = 1
    return
  }

  const checkedCount = managedFiles.length - debtSet.size
  console.log(
    `verify-comments: ${String(checkedCount)} 个文件通过，${String(debtSet.size)} 个旧文件待整理。`,
  )
}

runCommentGate()
