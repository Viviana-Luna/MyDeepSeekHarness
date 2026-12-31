/**
 * 文件路径到代码高亮语言的纯映射工具。
 *
 * 供后台文件索引、主进程预览及 renderer 编辑器与预览器共同使用，不依赖平台或编辑器框架。
 * 本模块仅含只读映射与纯函数，不持有运行时资源。
 */

const EXTENSION_LANGUAGE_MAP: ReadonlyMap<string, string> = new Map([
  ['.c', 'c'],
  ['.cc', 'cpp'],
  ['.cpp', 'cpp'],
  ['.css', 'css'],
  ['.bash', 'shell'],
  ['.go', 'go'],
  ['.htm', 'html'],
  ['.html', 'html'],
  ['.java', 'java'],
  ['.js', 'javascript'],
  ['.json', 'json'],
  ['.jsx', 'javascriptreact'],
  ['.kt', 'kotlin'],
  ['.kts', 'kotlin'],
  ['.markdown', 'markdown'],
  ['.md', 'markdown'],
  ['.mdx', 'markdown'],
  ['.mjs', 'javascript'],
  ['.py', 'python'],
  ['.rs', 'rust'],
  ['.sh', 'shell'],
  ['.sql', 'sql'],
  ['.swift', 'swift'],
  ['.toml', 'toml'],
  ['.ts', 'typescript'],
  ['.tsx', 'typescriptreact'],
  ['.vue', 'vue'],
  ['.yaml', 'yaml'],
  ['.yml', 'yaml'],
  ['.zsh', 'shell'],
])

/**
 * 根据文件相对或绝对路径的扩展名推断语法语言标识；无有效扩展名或未收录时回退为 `'text'`。
 */
export function languageFromPath(path: string): string {
  const fileName = path.slice(path.lastIndexOf('/') + 1)
  const dotIndex = fileName.lastIndexOf('.')
  // 隐藏文件（如 `.gitignore`）的起始点号不视为扩展名分隔符。
  if (dotIndex <= 0) return 'text'
  const extension = fileName.slice(dotIndex).toLowerCase()
  return EXTENSION_LANGUAGE_MAP.get(extension) ?? 'text'
}

/**
 * 判断给定路径或显式语言标识是否对应可渲染预览的 Markdown 文档。
 */
export function isMarkdownDocument(path: string, language?: string): boolean {
  if (language?.toLowerCase() === 'markdown') return true
  return languageFromPath(path) === 'markdown'
}
