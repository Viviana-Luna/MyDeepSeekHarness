/**
 * 代码编辑器语言解析器按需加载模块：运行在 renderer。
 * 将项目服务返回的语言标识映射为 CodeMirror 语法扩展或遗留流式解析器，无持久状态或外部资源。
 */
import { StreamLanguage, type StreamParser } from '@codemirror/language'
import type { Extension } from '@codemirror/state'

type ExtensionFactory = () => Promise<Extension>
type StreamParserFactory = () => Promise<StreamParser<unknown>>

const NATIVE_LANGUAGE_LOADERS: Readonly<Record<string, ExtensionFactory>> = Object.freeze({
  css: async () => (await import('@codemirror/lang-css')).css(),
  go: async () => (await import('@codemirror/lang-go')).go(),
  html: async () => (await import('@codemirror/lang-html')).html(),
  java: async () => (await import('@codemirror/lang-java')).java(),
  javascript: async () => (await import('@codemirror/lang-javascript')).javascript(),
  javascriptreact: async () =>
    (await import('@codemirror/lang-javascript')).javascript({ jsx: true }),
  json: async () => (await import('@codemirror/lang-json')).json(),
  markdown: async () => (await import('@codemirror/lang-markdown')).markdown(),
  python: async () => (await import('@codemirror/lang-python')).python(),
  rust: async () => (await import('@codemirror/lang-rust')).rust(),
  sql: async () => (await import('@codemirror/lang-sql')).sql(),
  typescript: async () =>
    (await import('@codemirror/lang-javascript')).javascript({ typescript: true }),
  typescriptreact: async () =>
    (await import('@codemirror/lang-javascript')).javascript({ jsx: true, typescript: true }),
  vue: async () => (await import('@codemirror/lang-vue')).vue(),
  yaml: async () => (await import('@codemirror/lang-yaml')).yaml(),
})

const LEGACY_MODE_LOADERS: Readonly<Record<string, StreamParserFactory>> = Object.freeze({
  kotlin: async () => (await import('@codemirror/legacy-modes/mode/clike')).kotlin,
  shell: async () => (await import('@codemirror/legacy-modes/mode/shell')).shell,
  toml: async () => (await import('@codemirror/legacy-modes/mode/toml')).toml,
})

/** 将语言名称规范化为小写查找键。 */
export function codeLanguageKey(language: string): string {
  return language.toLowerCase()
}

/**
 * 按规范化后的语言键按需加载对应的 CodeMirror 语法扩展。
 * 未注册语言（如纯文本）返回空扩展数组。
 */
export async function loadCodeLanguage(language: string): Promise<Extension> {
  const key = codeLanguageKey(language)
  const nativeLoader = NATIVE_LANGUAGE_LOADERS[key]
  if (nativeLoader !== undefined) return nativeLoader()
  const legacyLoader = LEGACY_MODE_LOADERS[key]
  if (legacyLoader !== undefined) return StreamLanguage.define(await legacyLoader())
  return []
}
