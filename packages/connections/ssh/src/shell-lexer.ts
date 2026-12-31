/**
 * 保守 POSIX Shell 词法分段器：运行在后台 Runtime，将待执行命令拆分为词元段并标记语法风险特征。
 * 纯函数模块，不执行任何 Shell 进程；采用安全优先原则，将无法完全静态展开的结构标记为潜在风险。
 */

/** 静态词法分析产出的命令段与危险语法标记。 */
export interface ParsedShellCommand {
  readonly segments: readonly (readonly string[])[]
  readonly hasCommandSubstitution: boolean
  readonly hasProcessSubstitution: boolean
  readonly hasOutputRedirection: boolean
  readonly hasHereDoc: boolean
  readonly hasBackground: boolean
  readonly hasUnclosedQuote: boolean
}

const PRIVILEGE_WRAPPERS = new Set(['sudo', 'doas', 'su', 'pkexec'])
const SUDO_VALUE_OPTIONS = new Set(['-u', '-g', '-C', '-p', '-t', '-r', '-h'])
const ENV_ASSIGNMENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=.*$/u
const HARMLESS_FD_MERGE_PATTERN = /^>&[12](?:$|\s|[;|&])/u
const STDERR_DEV_NULL_PATTERN = /^>\s*\/dev\/null(?:$|\s|[;|&])/u
const STDERR_DEV_NULL_PREFIX = /^>\s*\/dev\/null/u

interface LexerState {
  readonly source: string
  readonly segments: string[][]
  currentSegment: string[]
  token: string
  hasToken: boolean
  quote: 'none' | 'single' | 'double'
  hasCommandSubstitution: boolean
  hasProcessSubstitution: boolean
  hasOutputRedirection: boolean
  hasHereDoc: boolean
  hasBackground: boolean
}

function flushToken(state: LexerState): void {
  if (!state.hasToken) return
  state.currentSegment.push(state.token)
  state.token = ''
  state.hasToken = false
}

function flushSegment(state: LexerState): void {
  flushToken(state)
  if (state.currentSegment.length === 0) return
  state.segments.push(state.currentSegment)
  state.currentSegment = []
}

function consumeRedirection(state: LexerState, index: number): number {
  const ch = state.source[index]!
  const next = state.source[index + 1] ?? ''
  const rest = state.source.slice(index)
  if (HARMLESS_FD_MERGE_PATTERN.test(rest)) {
    if (state.token === '1' || state.token === '2') {
      state.token = ''
      state.hasToken = false
    }
    return index + 2
  }
  // 仅放行 `2>/dev/null` 丢弃标准错误；stdout 重定向仍视为输出重定向以免静默写文件。
  if (state.token === '2' && STDERR_DEV_NULL_PATTERN.test(rest)) {
    const matched = rest.match(STDERR_DEV_NULL_PREFIX)
    state.token = ''
    state.hasToken = false
    return index + (matched?.[0].length ?? 1) - 1
  }
  state.hasOutputRedirection = true
  flushToken(state)
  if (next === '>' || next === '|' || (ch === '&' && next === '>')) return index + 1
  return index
}

function consumeUnquotedChar(state: LexerState, index: number): number {
  const ch = state.source[index]!
  const next = state.source[index + 1] ?? ''
  if (ch === "'" || ch === '"') {
    state.quote = ch === "'" ? 'single' : 'double'
    state.hasToken = true
    return index
  }
  if (ch === '`') {
    state.hasCommandSubstitution = true
    state.token += ch
    state.hasToken = true
    return index
  }
  if (ch === '$' && next === '(') {
    state.hasCommandSubstitution = true
    state.token += '$('
    state.hasToken = true
    return index + 1
  }
  if ((ch === '<' || ch === '>') && next === '(') {
    state.hasProcessSubstitution = true
    state.token += `${ch}(`
    state.hasToken = true
    return index + 1
  }
  if (ch === '<' && next === '<') {
    state.hasHereDoc = true
    flushToken(state)
    const afterDouble = index + 1
    return state.source[afterDouble + 1] === '<' ? afterDouble + 1 : afterDouble
  }
  if (ch === '>' || (ch === '&' && next === '>')) {
    return consumeRedirection(state, index)
  }
  return consumeDelimiterOrLiteral(state, index)
}

function consumeDelimiterOrLiteral(state: LexerState, index: number): number {
  const ch = state.source[index]!
  const next = state.source[index + 1] ?? ''
  if (ch === ';' || ch === '\n') {
    flushSegment(state)
    return index
  }
  if (ch === '|') {
    flushSegment(state)
    return next === '|' ? index + 1 : index
  }
  if (ch === '&') {
    if (next === '&') {
      flushSegment(state)
      return index + 1
    }
    state.hasBackground = true
    flushSegment(state)
    return index
  }
  if (/\s/u.test(ch)) {
    flushToken(state)
    return index
  }
  state.token += ch
  state.hasToken = true
  return index
}

/** 对 POSIX Shell 命令字符串进行保守词法分段，并收集重定向、替换与后台执行等语法标记。 */
export function tokenizeShellCommand(command: string): ParsedShellCommand {
  const state: LexerState = {
    source: command,
    segments: [],
    currentSegment: [],
    token: '',
    hasToken: false,
    quote: 'none',
    hasCommandSubstitution: false,
    hasProcessSubstitution: false,
    hasOutputRedirection: false,
    hasHereDoc: false,
    hasBackground: false,
  }
  for (let index = 0; index < command.length; index++) {
    const ch = command[index]!
    const next = command[index + 1] ?? ''
    if (state.quote === 'single') {
      if (ch === "'") state.quote = 'none'
      else state.token += ch
      continue
    }
    if (ch === '\\' && next) {
      state.token += next
      state.hasToken = true
      index += 1
      continue
    }
    if (state.quote === 'double') {
      if (ch === '"') {
        state.quote = 'none'
        continue
      }
      if (ch === '`' || (ch === '$' && next === '(')) state.hasCommandSubstitution = true
      state.token += ch
      continue
    }
    index = consumeUnquotedChar(state, index)
  }
  flushSegment(state)
  return {
    segments: state.segments,
    hasCommandSubstitution: state.hasCommandSubstitution,
    hasProcessSubstitution: state.hasProcessSubstitution,
    hasOutputRedirection: state.hasOutputRedirection,
    hasHereDoc: state.hasHereDoc,
    hasBackground: state.hasBackground,
    hasUnclosedQuote: state.quote !== 'none',
  }
}

/** 去除命令段前导的 `KEY=VALUE` 临时环境变量赋值，暴露真正待执行的命令词元。 */
export function stripLeadingEnvAssignments(tokens: readonly string[]): readonly string[] {
  let cursor = 0
  while (cursor < tokens.length && ENV_ASSIGNMENT_PATTERN.test(tokens[cursor]!)) {
    cursor += 1
  }
  return tokens.slice(cursor)
}

/** 从可执行路径或命令词元中提取小写基名（例如 `/usr/bin/Git` -> `git`）。 */
export function extractCommandName(token: string | undefined): string {
  if (!token) return ''
  const slashIndex = token.lastIndexOf('/')
  const basename = slashIndex >= 0 ? token.slice(slashIndex + 1) : token
  return basename.toLowerCase()
}

/** 剥离命令段开头的 `sudo` / `doas` / `su` / `pkexec` 提权包装与常见选项，返回底层真实命令。 */
export function unwrapPrivilegeWrapper(tokens: readonly string[]): {
  usesSudo: boolean
  effective: readonly string[]
} {
  const clean = stripLeadingEnvAssignments(tokens)
  const binary = extractCommandName(clean[0])
  if (!PRIVILEGE_WRAPPERS.has(binary)) {
    return { usesSudo: false, effective: clean }
  }
  let cursor = 1
  while (cursor < clean.length) {
    const arg = clean[cursor]!
    if (arg === '--') {
      cursor += 1
      break
    }
    if (!arg.startsWith('-')) break
    // 跳过 sudo 带参数值的短选项（例如 -u root），防止把目标用户名误判为命令名。
    cursor += binary === 'sudo' && SUDO_VALUE_OPTIONS.has(arg) ? 2 : 1
  }
  return {
    usesSudo: true,
    effective: stripLeadingEnvAssignments(clean.slice(cursor)),
  }
}
