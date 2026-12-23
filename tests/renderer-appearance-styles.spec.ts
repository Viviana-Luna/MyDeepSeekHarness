/**
 * renderer 外观样式表契约测试：验证液态玻璃光学令牌、单层模糊不叠加约束、
 * 减少透明/高对比度/强制色彩无障碍降级规则，以及空会话柔光与贴底隐藏规则。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

function extractMediaBlocks(css: string, query: string): string {
  const blocks: string[] = []
  let cursor = 0
  while (cursor < css.length) {
    const start = css.indexOf(query, cursor)
    if (start < 0) break
    const openBrace = css.indexOf('{', start)
    if (openBrace < 0) break
    let depth = 0
    let end = openBrace
    for (let index = openBrace; index < css.length; index += 1) {
      if (css[index] === '{') depth += 1
      else if (css[index] === '}') {
        depth -= 1
        if (depth === 0) {
          end = index
          blocks.push(css.slice(openBrace + 1, index))
          break
        }
      }
    }
    cursor = end + 1
  }
  return blocks.join('\n')
}

describe('renderer 外观样式表契约', () => {
  it('侧栏、主浮岛、输入卡片与空会话柔光具备完整液态玻璃令牌与无障碍降级规则', () => {
    const tokens = readFileSync('src/renderer/src/styles/tokens.css', 'utf8')
    const layout = readFileSync('src/renderer/src/styles/layout.css', 'utf8')
    const components = readFileSync('src/renderer/src/styles/components.css', 'utf8')
    const emptyCss = readFileSync(
      'src/renderer/src/features/conversation/EmptyConversation.module.css',
      'utf8',
    )

    expect(tokens).toContain('--glass-sidebar-backdrop:')
    expect(tokens).toContain('--glass-island-backdrop:')
    expect(tokens).toContain('--glass-composer-backdrop:')
    expect(layout).toContain('backdrop-filter: var(--glass-sidebar-backdrop);')
    expect(layout).toContain('backdrop-filter: var(--glass-island-backdrop);')
    expect(layout).toContain('backdrop-filter: var(--glass-composer-backdrop);')
    // 模式轨、对话直出主区与分屏外框保持单层不叠二次模糊，满足无 glass-on-glass 与验收探针契约。
    expect(layout).toMatch(/\.mode-rail\s*\{[^{}]*backdrop-filter:\s*none;/)
    expect(layout).toMatch(
      /\.island\.main-island\[data-canvas-direct='true'\]\s*\{[^{}]*backdrop-filter:\s*none;/,
    )
    expect(layout).toMatch(
      /\.island\.workbench-surface\[data-workbench-split\]\s*\{[^{}]*backdrop-filter:\s*none;/,
    )
    expect(layout).toMatch(/\.workspace-view\s*\{[^{}]*background-color:\s*transparent;/)
    expect(components).toMatch(/\.session-navigation\s*\{[^{}]*background-color:\s*transparent;/)
    expect(components).toContain('.session-row-shell:hover .session-row:not(.is-active)')

    const reducedTransparencyBlock = extractMediaBlocks(
      layout,
      '@media (prefers-reduced-transparency: reduce)',
    )
    expect(reducedTransparencyBlock).toContain('.island::before')
    expect(reducedTransparencyBlock).toContain('.composer-card::before')
    expect(reducedTransparencyBlock).toContain(".composer-card[data-plan-active='true']")
    expect(reducedTransparencyBlock).toContain('.composer-card:focus-within')

    const forcedColorsBlock = extractMediaBlocks(layout, '@media (forced-colors: active)')
    expect(forcedColorsBlock).toContain('.island::before')
    expect(forcedColorsBlock).toContain('.composer-card::before')

    const contrastMoreBlock = extractMediaBlocks(layout, '@media (prefers-contrast: more)')
    expect(contrastMoreBlock).toContain('--glass-composer-border-hover: var(--line-strong);')

    expect(emptyCss).toContain('ellipse closest-side at 50% 42%')
    expect(emptyCss).not.toContain('border-radius: 40px')
    expect(emptyCss).not.toMatch(/light-dark\(\s*0\s+/u)
    expect(emptyCss).toContain("data-empty-conversation-position='bottom'")
    expect(emptyCss).toMatch(
      /:global\(:root\[data-empty-conversation-position='bottom'\]\)\s+\.content::before,[^{}]*\.content > h2,[^{}]*\.content > p\s*\{\s*display:\s*none;\s*\}/,
    )
  })
})
