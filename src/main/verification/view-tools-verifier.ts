/**
 * 主进程 Git Diff 底部工具栏验收器：在隔离窗口内覆盖多种尺寸、明暗主题与高对比度模式，
 * 校验底部工具栏固定贴底、来源标签对齐、布局切换按钮与独立正文滚动。
 * 退出时恢复原始窗口尺寸、媒体仿真与并排布局状态；主题偏好由调用方负责还原。
 */
import type { BrowserWindow } from 'electron'
import { clickTrustedElement, emulateVerificationMedia } from './desktop-verifier.ts'
import { pollRenderer, waitForMediaFeature, waitForViewportSettled } from './verification-wait.ts'

type DiffLayoutMode = 'split' | 'inline'

interface DiffViewportSample {
  readonly width: number
  readonly height: number
  readonly scheme: 'light' | 'dark'
}

const DIFF_TOOLBAR_SELECTOR = '.work-tab-panel:not([hidden]) .diff-toolbar'

const DIFF_VIEWPORT_SAMPLES: readonly DiffViewportSample[] = [
  { width: 1280, height: 800, scheme: 'dark' },
  { width: 1280, height: 800, scheme: 'light' },
  { width: 1800, height: 1000, scheme: 'dark' },
  { width: 1800, height: 1000, scheme: 'light' },
]

function layoutTitle(layout: DiffLayoutMode): string {
  return layout === 'split' ? '并排 Diff' : '行内 Diff'
}

function createDiffToolbarProbe(layout: DiffLayoutMode): string {
  const activeTitle = layoutTitle(layout)
  return `(() => {
    const footer = document.querySelector(${JSON.stringify(DIFF_TOOLBAR_SELECTOR)})
    const viewer = footer?.parentElement
    const scroll = viewer?.querySelector('.diff-content')
    if (!footer || !viewer || !scroll) return { mounted: false }
    if (scroll.scrollHeight > scroll.clientHeight && scroll.scrollTop === 0) {
      scroll.scrollTo({ top: 100000, behavior: 'instant' })
    }
    const viewerBox = viewer.getBoundingClientRect()
    const footerBox = footer.getBoundingClientRect()
    const scrollBox = scroll.getBoundingClientRect()
    const sources = footer.querySelector('.diff-sources')
    const toggle = footer.querySelector('.diff-layout-toggle')
    const pathBar = viewer.querySelector('.diff-path-bar')
    const pathBox = pathBar?.getBoundingClientRect()
    const labels = [...(sources?.querySelectorAll('span') ?? [])]
    const toggleBox = toggle?.getBoundingClientRect()
    if (labels.length !== 2 || !toggleBox) return { sourcesMounted: false }
    const labelBoxes = labels.map(node => node.getBoundingClientRect())
    const textLefts = labels.map(
      (node, index) => labelBoxes[index].left + Number.parseFloat(getComputedStyle(node).paddingLeft || '0'),
    )
    const firstPair = scroll.querySelector('.diff-pair')
    const columns = [...(firstPair?.querySelectorAll('.diff-side') ?? [])].map(node =>
      node.getBoundingClientRect(),
    )
    const columnInsets = columns.map((column, index) => textLefts[index] - column.left)
    const toggleMidY = toggleBox.top + toggleBox.height / 2
    return {
      mounted: true,
      bottom: Math.abs(viewerBox.bottom - footerBox.bottom) < 1,
      compact: footerBox.height === 32,
      path:
        Boolean(pathBox) &&
        pathBar.getAttribute('title') === pathBar.textContent.trim() &&
        pathBox.left >= viewerBox.left &&
        pathBox.right <= viewerBox.right &&
        pathBox.bottom <= scrollBox.top + 1,
      sourcesInline:
        labelBoxes.every(box => Math.abs(box.top + box.height / 2 - toggleMidY) < 1) &&
        labelBoxes[1].right <= toggleBox.left + 1,
      sourceColumns:
        ${JSON.stringify(layout)} !== 'split' ||
        (columns.length === 2 && Math.abs(columnInsets[0] - columnInsets[1]) < 1),
      noSourceHeader: !scroll.querySelector('.diff-sources, .diff-row--hunk'),
      buttons: [...footer.querySelectorAll('button')].every(
        btn => btn.getBoundingClientRect().height === 28,
      ),
      separate:
        !scroll.contains(footer) &&
        scrollBox.bottom <= footerBox.top + 1 &&
        getComputedStyle(scroll).overflowY === 'auto',
      scrolls: scroll.scrollHeight > scroll.clientHeight && scroll.scrollTop > 0,
      border: Number.parseFloat(getComputedStyle(footer).borderTopWidth) > 0,
      selectedLayout:
        footer.dataset.layout === ${JSON.stringify(layout)} &&
        toggle.querySelector('[aria-pressed="true"]')?.title === ${JSON.stringify(activeTitle)},
      contained:
        viewerBox.right <= innerWidth &&
        viewerBox.bottom <= innerHeight &&
        document.documentElement.scrollWidth === innerWidth,
    }
  })()`
}

async function verifyLayoutModesForSample(
  win: BrowserWindow,
  sample: DiffViewportSample,
  capture: (name: string) => Promise<void>,
): Promise<void> {
  /* oxlint-disable no-await-in-loop -- 同一 Diff 面板需依次切换并排与行内模式并各自截图。 */
  for (const layout of ['split', 'inline'] as const) {
    await clickTrustedElement(win, `${DIFF_TOOLBAR_SELECTOR} [title="${layoutTitle(layout)}"]`)
    const polled = await pollRenderer<Record<string, boolean>>(win, {
      probe: createDiffToolbarProbe(layout),
      condition: 'Object.values(state).every(value => value === true)',
      timeoutMs: 2_500,
    })
    console.log('desktop-shell-verify-local: diff-tools', {
      width: sample.width,
      scheme: sample.scheme,
      layout,
      ...polled.value,
    })
    if (!polled.ok) {
      throw new Error(`Git 底部工具栏验收失败：${JSON.stringify(polled)}`)
    }
    await capture(`verify-diff-tools-${String(sample.width)}-${sample.scheme}-${layout}.png`)
  }
  /* oxlint-enable no-await-in-loop */
}

async function verifyForcedColorsFocusRing(
  win: BrowserWindow,
  capture: (name: string) => Promise<void>,
): Promise<void> {
  await emulateVerificationMedia(win, [
    { name: 'forced-colors', value: 'active' },
    { name: 'prefers-reduced-motion', value: 'reduce' },
  ])
  await waitForMediaFeature(win, '(forced-colors: active)')
  const focusCheck = await pollRenderer<{ ok: boolean; outlineWidth: string }>(win, {
    probe: `(() => {
      const activeButton = document.querySelector(${JSON.stringify(DIFF_TOOLBAR_SELECTOR)})?.querySelector('[aria-pressed="true"]')
      if (!(activeButton instanceof HTMLElement)) return { ok: false, outlineWidth: '' }
      activeButton.focus()
      const outlineWidth = getComputedStyle(activeButton).outlineWidth
      return { ok: Number.parseFloat(outlineWidth) > 0, outlineWidth }
    })()`,
    condition: 'state.ok === true',
    timeoutMs: 1_500,
  })
  if (!focusCheck.ok) {
    throw new Error(`高对比度模式缺少 Git 布局选中与焦点标记：${JSON.stringify(focusCheck)}`)
  }
  await capture('verify-diff-tools-accessible.png')
}

/**
 * 验证 1280/1800 尺寸、明暗主题及高对比度下 Git Diff 底部工具栏的几何位置、切换状态与描边。
 * 调用结束后会自动恢复窗口位置尺寸、媒体仿真及并排布局。
 */
export async function verifyDiffTools(
  win: BrowserWindow,
  appearance: (scheme: 'light' | 'dark') => void,
  capture: (name: string) => Promise<void>,
): Promise<void> {
  const originalBounds = win.getBounds()
  try {
    /* oxlint-disable no-await-in-loop -- 同一窗口按尺寸与主题顺序验收。 */
    for (const sample of DIFF_VIEWPORT_SAMPLES) {
      win.setSize(sample.width, sample.height)
      appearance(sample.scheme)
      await waitForViewportSettled(win, { scheme: sample.scheme })
      await verifyLayoutModesForSample(win, sample, capture)
    }
    /* oxlint-enable no-await-in-loop */
    await verifyForcedColorsFocusRing(win, capture)
  } finally {
    await emulateVerificationMedia(win)
    win.setBounds(originalBounds)
    await clickTrustedElement(win, `${DIFF_TOOLBAR_SELECTOR} [title="并排 Diff"]`)
  }
}
