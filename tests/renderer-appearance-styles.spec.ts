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

  it('运行中幽默提示具备高可读胶囊底托与无障碍降级，且 ACP 底部读数条复用原生样式不保留独立分支', () => {
    const convCss = readFileSync(
      'src/renderer/src/features/conversation/ConversationView.module.css',
      'utf8',
    )
    const acpCss = readFileSync('src/renderer/src/features/acp/acp.css', 'utf8')
    const statusCss = readFileSync(
      'src/renderer/src/features/composer/ComposerStatus.module.css',
      'utf8',
    )

    expect(convCss).toMatch(
      /\.replyActivity\s*\{[^{}]*border:\s*1px solid var\(--canvas-pill-border\);[^{}]*border-radius:\s*999px;[^{}]*background:\s*var\(--canvas-pill-bg\);/,
    )
    expect(convCss).not.toContain('reply-quip-enter')
    expect(convCss).toContain(":global(:root[data-custom-canvas='true']) .replyActivity")

    const crossfadeCss = readFileSync(
      'src/renderer/src/features/conversation/CrossfadeText.module.css',
      'utf8',
    )
    expect(crossfadeCss).toContain('@keyframes crossfade-text-exit')
    expect(crossfadeCss).toContain('@keyframes crossfade-text-enter')
    expect(crossfadeCss).toMatch(/\.exit\s*\{[^{}]*position:\s*absolute;/)
    expect(crossfadeCss).toMatch(
      /\.enter\s*\{[^{}]*crossfade-text-enter\s+\d+ms[^;]*\s+\d+ms\s+both;/,
    )
    expect(extractMediaBlocks(crossfadeCss, '@media (prefers-reduced-motion: reduce)')).toContain(
      'display: none;',
    )
    expect(convCss).not.toMatch(/\.replyActivity\[data-subtle='true'\]\s*\{[^{}]*opacity:/)

    const convContrast = extractMediaBlocks(convCss, '@media (prefers-contrast: more)')
    expect(convContrast).toContain('.replyActivity')
    expect(convCss).toContain('--progressive-blur-horizontal-mask:')
    expect(convCss).toContain('mask-composite: intersect;')
    expect(convCss).toContain("data-information-collapsed='true'")
    expect(convContrast).toContain('.replyText')
    const convReducedTransparency = extractMediaBlocks(
      convCss,
      '@media (prefers-reduced-transparency: reduce)',
    )
    expect(convReducedTransparency).toContain('.replyActivity')

    expect(acpCss).toMatch(/\.acp-elapsed\s*\{[^{}]*font-variant-numeric:\s*tabular-nums;/)
    expect(acpCss).not.toContain('.acp-readings')
    expect(statusCss).toContain('.quotaGroups')
    expect(statusCss).toContain(".contextSwatch[data-kind='used']")

    const layout = readFileSync('src/renderer/src/styles/layout.css', 'utf8')
    expect(layout).toContain(".composer-dock[data-pending-interaction='true']")
    expect(layout).not.toContain(".app-shell[data-pending-interaction='true']")
  })
})
