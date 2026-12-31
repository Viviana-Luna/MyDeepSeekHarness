/**
 * 工具语义大类与展示标签分类器：运行在 renderer，无状态纯函数模块。
 * 供 `tool-view-model.ts` 归一化原生与 ACP 工具调用的大类图标和中文标签。
 */
import { isSubagentSpawnTool } from '../../subagent-watch/subagent-extractor.ts'

/** 语义化工具卡片的展示大类，用于决定图标与专用展开视图。 */
export type ToolCardCategory =
  'edit' | 'terminal' | 'read' | 'search' | 'web' | 'database' | 'desktop' | 'subagent' | 'generic'

function classifyByExplicitKind(
  kind: string,
): { readonly category: ToolCardCategory; readonly cnLabel: string } | null {
  if (kind === 'execute') return { category: 'terminal', cnLabel: '终端' }
  if (kind === 'edit') return { category: 'edit', cnLabel: '编辑' }
  if (kind === 'read') return { category: 'read', cnLabel: '读取' }
  if (kind === 'search') return { category: 'search', cnLabel: '搜索' }
  if (kind === 'fetch') return { category: 'web', cnLabel: '浏览器' }
  return null
}

function classifyByTokenText(
  text: string,
): { readonly category: ToolCardCategory; readonly cnLabel: string } | null {
  if (text.includes('inspect_image')) return { category: 'read', cnLabel: '视觉识图' }
  if (text.includes('generate_image')) return { category: 'generic', cnLabel: '生成图片' }
  if (text.includes('database_') || text.includes('sql')) {
    return { category: 'database', cnLabel: '数据库' }
  }
  if (text.includes('computer_') || text.includes('desktop')) {
    return { category: 'desktop', cnLabel: '桌面控制' }
  }
  if (text.includes('ssh_')) return { category: 'terminal', cnLabel: 'SSH' }
  if (
    text.includes('run_command') ||
    text.includes('exec_command') ||
    text.includes('bash') ||
    text.includes('pwsh') ||
    text.includes('shell')
  ) {
    return { category: 'terminal', cnLabel: '终端' }
  }
  if (
    text === 'read' ||
    text.includes('read_file') ||
    text.includes('view_file') ||
    text.includes('list_dir')
  ) {
    return { category: 'read', cnLabel: '读取' }
  }
  if (
    text.includes('grep') ||
    text.includes('glob') ||
    text.includes('find') ||
    text.includes('search')
  ) {
    return { category: 'search', cnLabel: '搜索' }
  }
  if (
    text.includes('write') ||
    text.includes('edit') ||
    text.includes('replace') ||
    text.includes('patch')
  ) {
    return { category: 'edit', cnLabel: '编辑' }
  }
  if (text.includes('browser') || text.includes('web') || text.includes('fetch')) {
    return { category: 'web', cnLabel: '浏览器' }
  }
  return null
}

/** 结合协议 `toolKind`、工具名与标题将工具调用归一化为统一语义大类与中文标题。 */
export function classifyToolBySignal(
  toolKind: string | null,
  rawName: string,
  rawTitle: string,
): { readonly category: ToolCardCategory; readonly cnLabel: string } {
  const nameLower = rawName.trim().toLowerCase()
  const kindLower = (toolKind ?? '').trim().toLowerCase()
  // 优先依据子代理派生、专有工具名前缀、协议显式 toolKind 与工具名归类，避免标题里的文件名/搜索词把只读工具误判为编辑。
  if (isSubagentSpawnTool(rawName, rawTitle)) {
    return { category: 'subagent', cnLabel: '子代理' }
  }
  if (nameLower.includes('database_') || nameLower.includes('sql')) {
    return { category: 'database', cnLabel: '数据库' }
  }
  if (nameLower.includes('computer_') || nameLower.includes('desktop')) {
    return { category: 'desktop', cnLabel: '桌面控制' }
  }
  if (nameLower.includes('ssh_')) return { category: 'terminal', cnLabel: 'SSH' }
  const fromKind = classifyByExplicitKind(kindLower)
  if (fromKind !== null) return fromKind
  if (nameLower !== '') {
    const fromName = classifyByTokenText(nameLower)
    if (fromName !== null) return fromName
  }
  const titleLower = rawTitle.trim().toLowerCase()
  if (titleLower !== '') {
    const fromTitle = classifyByTokenText(titleLower)
    if (fromTitle !== null) return fromTitle
  }
  return { category: 'generic', cnLabel: '工具' }
}

/** 将原生工具名称归一化为简洁展示标签。 */
export function resolveNativeToolLabel(name: string | null): string {
  if (name === null) return '工具'
  if (isSubagentSpawnTool(name)) return '子代理'
  const normalized = name.toLowerCase()
  if (normalized === 'inspect_image') return '视觉识图'
  if (normalized === 'generate_image') return '生成图片'
  if (normalized.includes('bash') || normalized.includes('shell')) return 'Bash'
  if (normalized === 'read' || normalized.includes('read_file')) return 'Read'
  if (normalized === 'write' || normalized.includes('write_file')) return 'Write'
  if (normalized.includes('edit') || normalized.includes('replace')) return 'Edit'
  if (normalized.includes('grep') || normalized.includes('glob') || normalized.includes('search')) {
    return 'Search'
  }
  if (normalized.includes('web') || normalized.includes('fetch')) return 'Web'
  return name
}
