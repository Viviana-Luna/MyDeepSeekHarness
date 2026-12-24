// 启动页只有固定窗口按钮；不访问业务设置或暴露任意 IPC。
const api = window.dshDesktop?.window
const MAX_FRACTIONAL_CLIP_DELTA_DIP = 2
let latestState = null

const clampFractionalDelta = (viewportSize, clipSizeDip) => {
  const delta = viewportSize - clipSizeDip
  return delta > 0 && delta <= MAX_FRACTIONAL_CLIP_DELTA_DIP ? delta : 0
}

const update = state => {
  latestState = state
  const bounds = document.body.getBoundingClientRect()
  const scale = window.devicePixelRatio || 1
  const clip = state.canvasComposition === 'acrylic' ? state.canvasClip : undefined
  const clipRadius =
    clip === undefined
      ? state.canvasComposition === 'acrylic'
        ? state.cornerRadius
        : 0
      : clip.radius / scale
  const outlineRadius = clipRadius > 0 ? clipRadius : Math.max(0, state.cornerRadius)
  document.documentElement.dataset.canvasComposition = state.canvasComposition
  document.documentElement.style.setProperty('--window-clip-radius', `${clipRadius}px`)
  document.documentElement.style.setProperty('--window-outline-radius', `${outlineRadius}px`)
  document.documentElement.style.setProperty(
    '--window-clip-right',
    `${clip === undefined ? 0 : clampFractionalDelta(bounds.width, clip.width / scale)}px`,
  )
  document.documentElement.style.setProperty(
    '--window-clip-bottom',
    `${clip === undefined ? 0 : clampFractionalDelta(bounds.height, clip.height / scale)}px`,
  )
  const maximize = document.querySelector('[data-window-action="toggle-maximize"]')
  const minimize = document.querySelector('[data-window-action="minimize"]')
  if (maximize !== null) maximize.disabled = !state.maximizable
  if (minimize !== null) minimize.disabled = !state.minimizable
}

const handleResize = () => {
  if (latestState !== null) update(latestState)
}

if (api !== undefined) {
  const stop = api.onChanged(update)
  window.addEventListener('resize', handleResize)
  void api.read().then(update, () => {})
  document.querySelectorAll('[data-window-action]').forEach(button => {
    button.addEventListener('click', () => {
      void api.act(button.dataset.windowAction).catch(() => {
        document.getElementById('window-control-error').textContent = '窗口操作失败，请重试'
      })
    })
  })
  window.addEventListener(
    'pagehide',
    () => {
      stop()
      window.removeEventListener('resize', handleResize)
    },
    { once: true },
  )
}
