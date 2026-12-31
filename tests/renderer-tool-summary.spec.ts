/**
 * 对话工具摘要格式化单元测试（运行在 Vitest Node 环境）：
 * 验证思考内联 Markdown 清洗，以及 Search / Web / Read / Bash 工具参数的紧凑摘要与畸形输入回退。
 * 纯函数单元测试，不持有外部资源。
 */
import { describe, expect, it } from 'vitest'
import {
  formatToolSummary,
  stripMarkdownInline,
} from '../src/renderer/src/features/conversation/tool-summary.ts'

describe('对话工具摘要', () => {
  it('剥离思考预览中的标题、加粗与 Markdown 链接语法', () => {
    expect(stripMarkdownInline('## **检查 [官方来源](https://example.com)**')).toBe('检查 官方来源')
  })

  it('为搜索词、编码网址、行号文件路径与多行命令生成可读摘要', () => {
    const cases = [
      {
        tool: 'Search',
        args: '{"queries":["甲","乙","丙"]}',
        fallback: '',
        expected: '甲 · 乙（共 3 项）',
      },
      {
        tool: 'Web',
        args: '{"url":"https://www.example.com/%E5%86%85%E6%A0%B8"}',
        fallback: '',
        expected: 'example.com › 内核',
      },
      {
        tool: 'Read',
        args: '{"path":"src/a.ts","start_line":10,"end_line":50}',
        fallback: '',
        expected: 'src/a.ts:L10-L50',
      },
      {
        tool: 'Bash',
        args: '{"command":"pwd\\nls"}',
        fallback: '',
        expected: 'pwd',
      },
    ]

    for (const item of cases) {
      expect(formatToolSummary(item.tool, item.args, item.fallback)).toBe(item.expected)
    }
  })

  it('遇到截断 JSON、非法百分号编码或未知工具时安全回退而不抛错', () => {
    expect(formatToolSummary('Search', '{"queries":', '')).toBe('查看调用详情')
    expect(formatToolSummary('Web', 'https://example.com/%E5%', '')).toBe('example.com › …')
    expect(formatToolSummary('未知', null, '已完成')).toBe('已完成')
  })
})
