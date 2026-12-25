/**
 * renderer 外观样式表契约测试：验证液态玻璃光学令牌、单层模糊不叠加约束、
 * 减少透明/高对比度/强制色彩无障碍降级规则、分段切换光学滑块样式与降级规则，
 * 以及空会话柔光与贴底隐藏规则。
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
    expect(tokens).toContain('--glass-tabbar-backdrop:')
    expect(tokens).toContain('--glass-popup-backdrop:')
    expect(tokens).toContain('--assistant-card-backdrop:')
    expect(layout).toContain('backdrop-filter: var(--glass-sidebar-backdrop);')
    expect(layout).toContain('backdrop-filter: var(--glass-island-backdrop);')
    expect(layout).toContain('backdrop-filter: var(--glass-composer-backdrop);')

    const tabsCss = readFileSync(
      'src/renderer/src/pages/workspace/components/topbar/session-tabs.css',
      'utf8',
    )
    expect(tabsCss).toContain('backdrop-filter: var(--glass-tabbar-backdrop);')
    expect(tabsCss).not.toMatch(/\.session-chrome\s*\{[^{}]*clip-path:/)
    const convCss = readFileSync(
      'src/renderer/src/features/conversation/ConversationView.module.css',
      'utf8',
    )
    expect(convCss).toContain('backdrop-filter: var(--assistant-card-backdrop);')
    expect(convCss).not.toMatch(/\.frame\[data-composer-overlay\]\s+\.view\s*\{[^{}]*mask-image:/)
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
    expect(components).toContain('backdrop-filter: var(--glass-popup-backdrop);')
    expect(components).not.toMatch(/:root\[data-platform='win32'\]\s+\.todo-card__body/)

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
    expect(convCss).toContain('.replyActivity::before')
    expect(convCss).toContain('@keyframes optical-capsule-sheen')
    expect(convCss).toContain(".replyActivity[data-subtle='true'] .replyText")
    expect(convCss).not.toContain('reply-quip-enter')
    expect(convCss).toMatch(
      /\.replyActivity\[data-subtle='true'\]\s+\.replyText\s*\{[^{}]*animation:\s*none;/,
    )
    expect(convCss).toContain(":global(:root[data-custom-canvas='true']) .replyActivity")
    expect(convCss).not.toMatch(/\.replyActivity\[data-subtle='true'\]\s*\{[^{}]*opacity:/)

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

    const convContrast = extractMediaBlocks(convCss, '@media (prefers-contrast: more)')
    expect(convContrast).toContain('.replyActivity')
    expect(convContrast).toContain('.replyActivity::before')
    expect(convCss).toContain('--progressive-blur-horizontal-mask:')
    expect(convCss).toContain('mask-composite: intersect;')
    expect(convCss).toContain("data-information-collapsed='true'")
    // 直出画布的窗口上下边缘默认启用纯光学渐进模糊（横向紧贴侧栏外沿向内羽化、不探入玻璃侧栏下方），仅 Windows 回退无 backdrop-filter 的同几何羽化渐隐。
    expect(convCss).toMatch(
      /:global\(\.main-island\[data-canvas-direct='true'\]\)\s+\.frame\s*\{[^{}]*--progressive-blur-bg:\s*transparent;[^{}]*--progressive-blur-backdrop:\s*blur\(/,
    )
    expect(convCss).toMatch(
      /:global\(:root\[data-platform='win32'\]\s+\.main-island\[data-canvas-direct='true'\]\)\s+\.frame\s*\{[^{}]*--progressive-blur-backdrop:\s*none;/,
    )
    expect(convCss).toMatch(
      /:global\(\.main-island\[data-canvas-direct='true'\]\)\s+\.frame\[data-composer-overlay\]::after\s*\{[^{}]*backdrop-filter:\s*var\(--progressive-blur-backdrop\);/,
    )
    expect(convCss).toMatch(
      /:global\(\.main-island\[data-canvas-direct='true'\]\)\s+\.topProgressiveBlur\s*\{[^{}]*backdrop-filter:\s*var\(--progressive-blur-backdrop\);[^{}]*mask-image:\s*var\(--progressive-blur-top-vertical-mask\),\s*var\(--progressive-blur-horizontal-mask\);/,
    )
    expect(convCss).toMatch(
      /:global\(\.main-island\[data-canvas-direct='true'\]\)\s+\.frame\[data-composer-overlay\]\s*>\s*\.content\s*\{[^{}]*margin-top:\s*calc\(-1\s*\*\s*var\(--workspace-top,\s*48px\)\s*-\s*1px\);/,
    )
    expect(convCss).toMatch(
      /:global\(\.main-island\[data-canvas-direct='true'\]\)\s+\.topWindowDragStrip\s*\{[^{}]*top:\s*calc\(-1\s*\*\s*var\(--workspace-top,\s*48px\)\s*-\s*1px\);/,
    )
    expect(convCss).toMatch(
      /:global\(\.app-shell\[data-session-tabs-visible='true'\]\s+\.main-island\[data-canvas-direct='true'\]\)\s+\.topWindowDragStrip\s*\{[^{}]*top:\s*calc\(-1\s*\*\s*var\(--window-gap,\s*8px\)\s*-\s*1px\);[^{}]*height:\s*calc\(var\(--window-gap,\s*8px\)\s*\+\s*1px\);/,
    )
    const workspacePage = readFileSync('src/renderer/src/pages/workspace/index.tsx', 'utf8')
    expect(workspacePage.indexOf('<MainPanel />')).toBeGreaterThan(-1)
    expect(workspacePage.indexOf('<Topbar')).toBeGreaterThan(workspacePage.indexOf('<MainPanel />'))
    expect(workspacePage).toContain('data-framed-top-flush={framedTopFlush || undefined}')

    const layoutCss = readFileSync('src/renderer/src/styles/layout.css', 'utf8')
    expect(layoutCss).toContain(".app-shell[data-framed-top-flush='true']")
    expect(layoutCss).toContain('--workspace-row: 1 / -1;')
    expect(convContrast).toContain('.replyText')
    const convReducedMotion = extractMediaBlocks(convCss, '@media (prefers-reduced-motion: reduce)')
    expect(convReducedMotion).toContain('.replyActivity::before')
    const convReducedTransparency = extractMediaBlocks(
      convCss,
      '@media (prefers-reduced-transparency: reduce)',
    )
    expect(convReducedTransparency).toContain('.replyActivity')
    expect(convReducedTransparency).toContain('.replyActivity::before')

    const opticalCss = readFileSync(
      'src/renderer/src/features/conversation/OpticalPulse.module.css',
      'utf8',
    )
    expect(opticalCss).toContain('@keyframes optical-halo-breathe')
    expect(extractMediaBlocks(opticalCss, '@media (prefers-reduced-motion: reduce)')).toContain(
      'animation: none;',
    )
    expect(
      extractMediaBlocks(opticalCss, '@media (prefers-reduced-transparency: reduce)'),
    ).toContain('.halo')
    expect(extractMediaBlocks(opticalCss, '@media (prefers-contrast: more)')).toContain('.lens')
    expect(extractMediaBlocks(opticalCss, '@media (forced-colors: active)')).toContain('Canvas')

    expect(acpCss).toMatch(/\.acp-elapsed\s*\{[^{}]*font-variant-numeric:\s*tabular-nums;/)
    expect(acpCss).not.toContain('.acp-readings')
    expect(statusCss).toContain('.quotaGroups')
    expect(statusCss).toContain(".contextSwatch[data-kind='used']")

    const layout = readFileSync('src/renderer/src/styles/layout.css', 'utf8')
    expect(layout).toContain(".composer-dock[data-pending-interaction='true']")
    expect(layout).not.toContain(".app-shell[data-pending-interaction='true']")
  })

  it('分段切换使用原生光学滑块令牌并具备减少动态、减少透明、高对比度与强制色彩降级', () => {
    const tokens = readFileSync('src/renderer/src/styles/tokens.css', 'utf8')
    const settingsCss = readFileSync('src/renderer/src/features/settings/settings.css', 'utf8')

    // 原生 DOM 滑块直接复用半透光学渐变 --mode-lens，不依赖 WebGL2 [data-glass-highlight] 与权宜实色令牌。
    expect(settingsCss).toMatch(
      /\.settings-glass-tabs__indicator\s*\{[^{}]*background:\s*var\(--mode-lens\);/,
    )
    expect(settingsCss).not.toContain('[data-glass-highlight]')
    expect(settingsCss).not.toContain('--mode-lens-solid')
    expect(tokens).not.toContain('--mode-lens-solid')

    expect(extractMediaBlocks(settingsCss, '@media (prefers-reduced-motion: reduce)')).toContain(
      '.settings-glass-tabs__indicator',
    )
    expect(
      extractMediaBlocks(settingsCss, '@media (prefers-reduced-transparency: reduce)'),
    ).toContain('.settings-glass-tabs__indicator')
    expect(extractMediaBlocks(settingsCss, '@media (prefers-contrast: more)')).toContain(
      '.settings-glass-tabs__indicator',
    )
    expect(extractMediaBlocks(settingsCss, '@media (forced-colors: active)')).toContain(
      '.settings-glass-tabs__indicator',
    )
  })

  it('遵守光学材质分层、无 Backdrop Root 切换动画与 WebGL2 滚动边界约束', () => {
    const tokens = readFileSync('src/renderer/src/styles/tokens.css', 'utf8')
    const convCss = readFileSync(
      'src/renderer/src/features/conversation/ConversationView.module.css',
      'utf8',
    )
    const workTabPanels = readFileSync(
      'src/renderer/src/features/workspace-tabs/WorkTabPanels.tsx',
      'utf8',
    )
    const workspacePage = readFileSync('src/renderer/src/pages/workspace/index.tsx', 'utf8')
    const mainPanel = readFileSync(
      'src/renderer/src/pages/workspace/components/mainpanel/index.tsx',
      'utf8',
    )
    const glassSurface = readFileSync('src/renderer/src/shared/ui/GlassControlSurface.tsx', 'utf8')
    const convView = readFileSync(
      'src/renderer/src/features/conversation/ConversationView.tsx',
      'utf8',
    )
    const acpRows = readFileSync('src/renderer/src/features/acp/AcpMessageRows.tsx', 'utf8')
    const overlayScrollbar = readFileSync(
      'src/renderer/src/features/conversation/OverlayScrollbar.tsx',
      'utf8',
    )

    // 稀疏助手卡片模糊半径收敛在 16px~20px 区间
    for (const match of tokens.matchAll(/--assistant-card-backdrop:\s*blur\((\d+)px\)/gu)) {
      const radius = Number(match[1])
      expect(radius).toBeGreaterThanOrEqual(16)
      expect(radius).toBeLessThanOrEqual(20)
    }

    // 高频密排滚动行严禁逐行挂载 backdrop-filter
    const denseRowBlocks = [
      /\.messageActions\s*\{([^}]*)\}/u,
      /\.processToggle\s*\{([^}]*)\}/u,
      /\.thinking,\s*\.toolDisclosure,\s*\.contextDisclosure,\s*\.commandDisclosure\s*\{([^}]*)\}/u,
      /\.thinking\[open\][^{]*\{([^}]*)\}/u,
      /\.replyActivity\s*\{([^}]*)\}/u,
    ]
    for (const pattern of denseRowBlocks) {
      const match = pattern.exec(convCss)
      expect(match, `未找到密排行规则：${String(pattern)}`).not.toBeNull()
      expect(match![1]).not.toContain('backdrop-filter')
    }

    // 运行中行外框入场动效仅用纯位移，不创建 Backdrop Root；流式正文淡入仅作用于内部前景文本
    const enterMatch = /@keyframes conversation-enter\s*\{([\s\S]*?)\n\}/u.exec(convCss)
    expect(enterMatch).not.toBeNull()
    expect(enterMatch![1]).not.toContain('opacity')
    expect(enterMatch![1]).not.toContain('filter')
    expect(convCss).toContain('@keyframes conversation-text-enter')

    // 标签页、主区与右栏面板切换动画禁止对玻璃祖先施加 opacity < 1
    expect(workTabPanels).not.toMatch(/opacity:\s*0\.\d+/u)
    const verticalSlideBlock = workspacePage.slice(
      workspacePage.indexOf('function useVerticalViewSlide'),
      workspacePage.indexOf('function useProjectSwitchSettle'),
    )
    expect(verticalSlideBlock).not.toContain('opacity:')
    const rightTransitionBlock = mainPanel.slice(
      mainPanel.indexOf('function useRightIslandTabTransition'),
      mainPanel.indexOf('export function MainPanel'),
    )
    expect(rightTransitionBlock).not.toContain('opacity:')

    // 对话流用户气泡禁用 WebGL2 GlassLayer，固定紧凑控件改用无全局 scroll 监听的 tinted 材质
    expect(glassSurface).toContain('material="tinted"')
    expect(glassSurface).not.toContain('material="clear"')
    expect(glassSurface).not.toContain('GlassBubbleLayer')
    expect(convView).not.toContain('GlassBubbleLayer')
    expect(convView).not.toContain('data-glass-host')
    expect(acpRows).not.toContain('GlassBubbleLayer')
    expect(acpRows).not.toContain('data-glass-host')

    // 浮层滚动条禁止在包裹虚拟列表的外框上监听 subtree: true
    expect(overlayScrollbar).not.toMatch(/\.observe\([^)]*subtree:\s*true/u)
  })
})
