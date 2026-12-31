/**
 * 对话视图样式契约单元测试（运行在 Vitest Node 环境）：
 * 解析 `ConversationView.module.css` 中的关键选择器声明，校验视口收缩边界与“回到最新”按钮定位不发生回归。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const CONVERSATION_CSS = readFileSync(
  new URL('../src/renderer/src/features/conversation/ConversationView.module.css', import.meta.url),
  'utf8',
)

function readCssRuleBody(selector: string): string {
  const escapedSelector = selector.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const matched = new RegExp(`${escapedSelector}\\s*\\{([^}]*)\\}`, 'u').exec(CONVERSATION_CSS)
  expect(matched, `样式表中缺少选择器规则：${selector}`).not.toBeNull()
  return (matched?.[1] ?? '').replace(/\s+/gu, ' ').trim()
}

describe('ConversationView 布局与定位样式契约', () => {
  it('Grid 与 Flex 链路上全部收缩边界均具备防撑爆声明', () => {
    const expectedDeclarations: readonly [selector: string, rules: readonly string[]][] = [
      ['.list', ['grid-template-columns: minmax(0, 1fr)', 'min-width: 0']],
      ['.message', ['max-width: 100%']],
      ['.user', ['width: fit-content', 'max-width: min(100%, 760px)']],
      ['.messageBody', ['grid-template-columns: minmax(0, 1fr)']],
      ['.messageText', ['overflow-wrap: anywhere']],
      ['.eventRow', ['min-width: 0']],
      ['.thinking', ['max-width: 100%']],
      ['.thinking summary', ['min-width: 0']],
      ['.thinkingPreview', ['min-width: 0', 'flex: 1 1 auto']],
    ]

    for (const [selector, rules] of expectedDeclarations) {
      const body = readCssRuleBody(selector)
      for (const rule of rules) {
        expect(body).toContain(rule)
      }
    }
  })

  it('回到最新按钮固定按底边定位，浮层输入区仅扣除单次避让高度', () => {
    const baseRule = readCssRuleBody('.latestButton')
    expect(baseRule).toContain('position: absolute')
    expect(baseRule).toContain('bottom: 8px')
    expect(baseRule).toContain('left: 50%')
    expect(baseRule).not.toContain('top:')

    const overlayRule = readCssRuleBody('.frame[data-composer-overlay] .latestButton')
    expect(overlayRule).toContain('bottom: var(--conversation-dock-space, 180px)')
    expect(overlayRule).not.toContain('top:')
  })
})
