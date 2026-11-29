export function languageFromPath(path: string): string {
  const byExtension: Readonly<Record<string, string>> = {
    '.c': 'c',
    '.cc': 'cpp',
    '.cpp': 'cpp',
    '.css': 'css',
    '.bash': 'shell',
    '.go': 'go',
    '.htm': 'html',
    '.html': 'html',
    '.java': 'java',
    '.js': 'javascript',
    '.json': 'json',
    '.jsx': 'javascriptreact',
    '.kt': 'kotlin',
    '.kts': 'kotlin',
    '.markdown': 'markdown',
    '.md': 'markdown',
    '.mdx': 'markdown',
    '.mjs': 'javascript',
    '.py': 'python',
    '.rs': 'rust',
    '.sh': 'shell',
    '.sql': 'sql',
    '.swift': 'swift',
    '.toml': 'toml',
    '.ts': 'typescript',
    '.tsx': 'typescriptreact',
    '.vue': 'vue',
    '.yaml': 'yaml',
    '.yml': 'yaml',
    '.zsh': 'shell',
  }
  const name = path.slice(path.lastIndexOf('/') + 1)
  const extensionStart = name.lastIndexOf('.')
  return extensionStart <= 0
    ? 'text'
    : (byExtension[name.slice(extensionStart).toLowerCase()] ?? 'text')
}

/** 判断文件路径或语言标识是否为支持渲染预览的 Markdown 文档。 */
export function isMarkdownDocument(path: string, language?: string): boolean {
  if (language?.toLowerCase() === 'markdown') return true
  return languageFromPath(path) === 'markdown'
}
