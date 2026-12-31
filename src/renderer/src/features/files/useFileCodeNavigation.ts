/**
 * 代码文件跳转定义与符号面板状态钩子：运行在 renderer。
 * 按「相对路径导入 → 当前文档符号定义 → 内置 ripgrep 跨文件符号定义」顺序解析 F12 / Ctrl+点击，
 * 并管理符号快跳弹窗（Ctrl/Cmd + Shift + O）与非阻塞底部导航提示。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ContentSearchMatch, ProjectFile } from '../project-workspace/project-types.ts'
import type { FileSymbolDialogMode } from './FileSymbolDialog.tsx'
import {
  extractIdentifierAt,
  extractImportSpecifierAt,
  findLocalSymbolDefinitions,
} from './code-navigation.ts'

interface CodeNavigationWorkspace {
  readonly openFile: (relativePath: string, line?: number) => Promise<void>
  readonly revealOutlineLine: (line: number) => void
  readonly resolveImportTarget?: (
    fromRelativePath: string,
    specifier: string,
  ) => Promise<string | null>
  readonly findSymbolDefinitions?: (
    symbol: string,
    currentRelativePath?: string,
  ) => Promise<{ readonly items: readonly ContentSearchMatch[]; readonly hasMore: boolean }>
}

type DefinitionResolution =
  | { readonly kind: 'open-file'; readonly relativePath: string; readonly line?: number }
  | { readonly kind: 'reveal-line'; readonly line: number }
  | {
      readonly kind: 'pick'
      readonly symbol: string
      readonly candidates: readonly ContentSearchMatch[]
    }
  | { readonly kind: 'notice'; readonly message: string }

async function resolveDefinitionTarget(options: {
  readonly relativePath: string
  readonly textContent: string
  readonly target: { readonly line: number; readonly column: number }
  readonly workspace: CodeNavigationWorkspace
}): Promise<DefinitionResolution> {
  const { relativePath, textContent, target, workspace } = options
  const lineText = textContent.split(/\r?\n/u)[target.line - 1] ?? ''

  const importSpecifier = extractImportSpecifierAt(lineText, target.column)
  if (importSpecifier !== null && workspace.resolveImportTarget !== undefined) {
    const resolved = await workspace.resolveImportTarget(relativePath, importSpecifier)
    if (resolved !== null) return { kind: 'open-file', relativePath: resolved }
    return { kind: 'notice', message: `未找到导入目标「${importSpecifier}」` }
  }

  const symbol = extractIdentifierAt(lineText, target.column)
  if (symbol === null) return { kind: 'notice', message: '光标处没有可跳转的符号或相对路径' }

  const localMatches = findLocalSymbolDefinitions(textContent, symbol)
  const otherLocalMatches = localMatches.filter(match => match.line !== target.line)
  if (otherLocalMatches.length === 1) {
    return { kind: 'reveal-line', line: otherLocalMatches[0]!.line }
  }
  if (otherLocalMatches.length > 1) {
    return {
      kind: 'pick',
      symbol,
      candidates: otherLocalMatches.map(match => ({
        relativePath,
        line: match.line,
        column: match.column,
        preview: match.preview,
      })),
    }
  }
  return resolveCrossFileSymbol({
    symbol,
    relativePath,
    originLine: target.line,
    isAtLocalDefinition: localMatches.some(match => match.line === target.line),
    workspace,
  })
}

async function resolveCrossFileSymbol(options: {
  readonly symbol: string
  readonly relativePath: string
  readonly originLine: number
  readonly isAtLocalDefinition: boolean
  readonly workspace: CodeNavigationWorkspace
}): Promise<DefinitionResolution> {
  const { symbol, relativePath, originLine, isAtLocalDefinition, workspace } = options
  if (workspace.findSymbolDefinitions === undefined) {
    return { kind: 'notice', message: `未找到「${symbol}」的定义` }
  }
  const result = await workspace.findSymbolDefinitions(symbol, relativePath)
  const filtered = result.items.filter(
    item => !(item.relativePath === relativePath && item.line === originLine),
  )
  if (filtered.length === 1) {
    return {
      kind: 'open-file',
      relativePath: filtered[0]!.relativePath,
      line: filtered[0]!.line,
    }
  }
  if (filtered.length > 1) {
    return { kind: 'pick', symbol, candidates: filtered }
  }
  return {
    kind: 'notice',
    message: isAtLocalDefinition ? `当前已在「${symbol}」的定义处` : `未找到「${symbol}」的定义`,
  }
}

function useTimedNotice() {
  const [notice, setNotice] = useState<string | null>(null)
  const timerRef = useRef<number | null>(null)
  const showNotice = useCallback((text: string) => {
    setNotice(text)
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      setNotice(null)
    }, 3_000)
  }, [])
  const clearNotice = useCallback(() => {
    setNotice(null)
  }, [])
  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    },
    [],
  )
  return { notice, showNotice, clearNotice }
}

/** 封装文件查看器的代码跳转、多候选弹窗与短暂状态提示逻辑。 */
export function useFileCodeNavigation(options: {
  readonly file: ProjectFile | null
  readonly textContent: string
  readonly workspace: CodeNavigationWorkspace
}) {
  const { file, textContent, workspace } = options
  const [symbolDialogMode, setSymbolDialogMode] = useState<FileSymbolDialogMode | null>(null)
  const [symbolDialogName, setSymbolDialogName] = useState<string | undefined>(undefined)
  const [definitionCandidates, setDefinitionCandidates] = useState<readonly ContentSearchMatch[]>(
    [],
  )
  const { notice: navigationNotice, showNotice, clearNotice } = useTimedNotice()
  const lookupGenerationRef = useRef(0)

  useEffect(() => {
    setSymbolDialogMode(null)
    setDefinitionCandidates([])
    clearNotice()
    lookupGenerationRef.current += 1
  }, [clearNotice, file?.relativePath])

  const openOutlineDialog = useCallback(() => {
    if (file?.kind !== 'text') return
    setSymbolDialogName(undefined)
    setSymbolDialogMode('outline')
  }, [file?.kind])

  const closeSymbolDialog = useCallback(() => {
    setSymbolDialogMode(null)
  }, [])

  const handleGoToDefinition = useCallback(
    async (target: { readonly line: number; readonly column: number }) => {
      if (file?.kind !== 'text') return
      const generation = ++lookupGenerationRef.current
      try {
        const resolution = await resolveDefinitionTarget({
          relativePath: file.relativePath,
          textContent,
          target,
          workspace,
        })
        if (lookupGenerationRef.current !== generation) return
        if (resolution.kind === 'open-file') {
          await workspace.openFile(resolution.relativePath, resolution.line)
        } else if (resolution.kind === 'reveal-line') {
          workspace.revealOutlineLine(resolution.line)
        } else if (resolution.kind === 'pick') {
          setSymbolDialogName(resolution.symbol)
          setDefinitionCandidates(resolution.candidates)
          setSymbolDialogMode('definitions')
        } else {
          showNotice(resolution.message)
        }
      } catch (caught) {
        if (lookupGenerationRef.current !== generation) return
        showNotice(caught instanceof Error ? caught.message : '检索定义失败')
      }
    },
    [file, showNotice, textContent, workspace],
  )

  return {
    symbolDialogMode,
    symbolDialogName,
    definitionCandidates,
    navigationNotice,
    openOutlineDialog,
    closeSymbolDialog,
    handleGoToDefinition,
  }
}
