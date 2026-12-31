/**
 * 文件引用语法单元测试（运行在 Vitest Node 进程）：
 * 校验输入框中 `@` 文件引用片段识别与文件/目录引用格式化规则；纯函数测试，无外部副作用。
 */
import { describe, expect, it } from 'vitest'
import {
  activeFileReferenceToken,
  formatDesktopFileMention,
} from '../src/shared/file-references.ts'

describe('文件引用词法与格式化', () => {
  it('识别带引号的独立 @ 引用片段并忽略电子邮件中的 @ 符号', () => {
    const quotedInput = '请看 @"src/main f'
    expect(activeFileReferenceToken(quotedInput, quotedInput.length)).toMatchObject({
      query: 'src/main f',
      quoted: true,
    })

    const emailInput = '邮箱 user@example.com'
    expect(activeFileReferenceToken(emailInput, emailInput.length)).toBeNull()
  })

  it('按路径是否含空格与条目类型生成规范的文件或目录引用', () => {
    expect(formatDesktopFileMention({ path: 'src/main file.ts', kind: 'file' })).toBe(
      '@"src/main file.ts"',
    )
    expect(formatDesktopFileMention({ path: 'src/components', kind: 'directory' })).toBe(
      '@src/components/',
    )
  })
})
