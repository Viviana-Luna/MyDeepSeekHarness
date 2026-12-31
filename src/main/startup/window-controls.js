/**
 * Windows 启动小窗三键控制脚本（运行在受限启动页渲染上下文）。
 *
 * 仅通过 preload 暴露的 window 控制接口同步圆角裁切变量与最小化/关闭动作，
 * 在页面隐藏时释放事件监听与窗口状态订阅。
 */

const windowApi = window.dshDesktop?.window
const MAX_SUBPIXEL_CLIP_DELTA = 2
let currentWindowState = null

function resolveClipDelta(viewportDip, clipDip) {
  const delta = viewportDip - clipDip
  if (delta > 0 && delta <= MAX_SUBPIXEL_CLIP_DELTA) return delta
  return 0
}

function resolveClipRadius(state, scale) {
  if (state.canvasComposition !== 'acrylic') return 0
  if (state.canvasClip !== undefined) return state.canvasClip.radius / scale
  return state.cornerRadius
}

function applyWindowState(state) {
  currentWindowState = state
  const rect = document.body.getBoundingClientRect()
  const scale = window.devicePixelRatio || 1
  const clip = state.canvasComposition === 'acrylic' ? state.canvasClip : undefined
  const clipRadius = resolveClipRadius(state, scale)
  const outlineRadius = clipRadius > 0 ? clipRadius : Math.max(0, state.cornerRadius)
  const rootStyle = document.documentElement.style
  document.documentElement.dataset.canvasComposition = state.canvasComposition
  rootStyle.setProperty('--window-clip-radius', `${clipRadius}px`)
  rootStyle.setProperty('--window-outline-radius', `${outlineRadius}px`)
  rootStyle.setProperty(
    '--window-clip-right',
    `${clip === undefined ? 0 : resolveClipDelta(rect.width, clip.width / scale)}px`,
  )
  rootStyle.setProperty(
    '--window-clip-bottom',
    `${clip === undefined ? 0 : resolveClipDelta(rect.height, clip.height / scale)}px`,
  )
  const maximizeButton = document.querySelector('[data-window-action="toggle-maximize"]')
  const minimizeButton = document.querySelector('[data-window-action="minimize"]')
  if (maximizeButton !== null) maximizeButton.disabled = !state.maximizable
  if (minimizeButton !== null) minimizeButton.disabled = !state.minimizable
}

function syncOnResize() {
  if (currentWindowState !== null) applyWindowState(currentWindowState)
}

if (windowApi !== undefined) {
  const unsubscribe = windowApi.onChanged(applyWindowState)
  window.addEventListener('resize', syncOnResize)
  void windowApi.read().then(applyWindowState, () => {})
  document.querySelectorAll('[data-window-action]').forEach(button => {
    button.addEventListener('click', () => {
      void windowApi.act(button.dataset.windowAction).catch(() => {
        const alertNode = document.getElementById('window-control-error')
        if (alertNode !== null) alertNode.textContent = '窗口操作失败，请重试'
      })
    })
  })
  window.addEventListener(
    'pagehide',
    () => {
      unsubscribe()
      window.removeEventListener('resize', syncOnResize)
    },
    { once: true },
  )
}
