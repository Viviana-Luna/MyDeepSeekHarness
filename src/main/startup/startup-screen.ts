/**
 * 启动小窗 HTML 与阶段同步脚本生成器（主进程构建与运行共用）。
 *
 * 采用单张无遮罩全景启动插画配合底部液态玻璃状态托盘，深浅主题通过 CSS 变量
 * 自适应呈现底板与托盘质感，不引入外部网络资源，也不持有需要释放的句柄。
 */

import type { DesktopColorScheme } from '../../shared/appearance.ts'

/** 启动小窗在某一引导时刻展示的阶段标识与中文文案。 */
export interface StartupScreenSnapshot {
  phase: string
  label: string
}

const PHASE_LABEL_TABLE: Readonly<Record<string, string>> = Object.freeze({
  starting: '正在加载插件',
  workspace: '正在准备工作空间',
  ready: '启动成功',
})

/**
 * 将后台启动阶段代码映射为界面可见的中文状态快照。
 * 未知或初始化子阶段统一归并展示为「正在启动」。
 */
export function createStartupScreenSnapshot(phase: string): StartupScreenSnapshot {
  return { phase, label: PHASE_LABEL_TABLE[phase] ?? '正在启动' }
}

function renderThemePaletteStyles(): string {
  return `
    :root {
      color-scheme: light;
      --surface: #edf5ff;
      --surface-bottom: #e2eeff;
      --ink: #13223d;
      --accent: #3b6fd8;
      --deck-bg: linear-gradient(180deg, rgb(255 255 255 / 78%), rgb(241 247 255 / 88%));
      --deck-border: rgb(255 255 255 / 92%);
      --deck-shadow: 0 12px 30px rgb(19 34 61 / 12%), inset 0 1px rgb(255 255 255 / 95%), 0 0 0 0.5px rgb(19 34 61 / 8%);
      --track-bg: rgb(19 34 61 / 10%);
      --outline-stroke: rgb(49 67 101 / 14%);
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "PingFang SC", sans-serif;
    }
    :root[data-color-scheme="dark"] {
      color-scheme: dark;
      --surface: #0b1528;
      --surface-bottom: #081020;
      --ink: #f1f6ff;
      --accent: #8cb7ff;
      --deck-bg: linear-gradient(180deg, rgb(17 28 48 / 76%), rgb(10 18 34 / 88%));
      --deck-border: rgb(206 226 255 / 20%);
      --deck-shadow: 0 16px 36px rgb(0 0 0 / 46%), inset 0 1px rgb(255 255 255 / 26%);
      --track-bg: rgb(4 9 18 / 58%);
      --outline-stroke: rgb(205 224 255 / 14%);
    }
    @media (prefers-color-scheme: dark) {
      :root[data-color-scheme="system"] {
        color-scheme: dark;
        --surface: #0b1528;
        --surface-bottom: #081020;
        --ink: #f1f6ff;
        --accent: #8cb7ff;
        --deck-bg: linear-gradient(180deg, rgb(17 28 48 / 76%), rgb(10 18 34 / 88%));
        --deck-border: rgb(206 226 255 / 20%);
        --deck-shadow: 0 16px 36px rgb(0 0 0 / 46%), inset 0 1px rgb(255 255 255 / 26%);
        --track-bg: rgb(4 9 18 / 58%);
        --outline-stroke: rgb(205 224 255 / 14%);
      }
    }`
}

function renderWindowLayoutStyles(): string {
  return `
    * { box-sizing: border-box; }
    html, body { width: 100%; height: 100%; margin: 0; overflow: hidden; }
    body { -webkit-app-region: drag; color: var(--ink); }
    .launch-window {
      position: relative;
      width: 100%;
      height: 100%;
      overflow: hidden;
      border-radius: 26px;
      background: linear-gradient(180deg, var(--surface) 0%, var(--surface-bottom) 100%);
      container-type: inline-size;
    }
    :root[data-platform="win32"][data-canvas-composition="acrylic"] body {
      clip-path: inset(
        0 var(--window-clip-right, 0px) var(--window-clip-bottom, 0px) 0 round
          var(--window-clip-radius, 26px)
      );
    }
    :root[data-platform="win32"] .launch-window {
      border-radius: var(--window-outline-radius, 26px);
    }
    .launch-window::after {
      content: "";
      position: absolute;
      inset: 0;
      border: 1px solid var(--outline-stroke);
      border-radius: inherit;
      pointer-events: none;
    }
    :root[data-platform="win32"][data-canvas-composition="acrylic"] .launch-window::after {
      inset: 0 var(--window-clip-right, 0px) var(--window-clip-bottom, 0px) 0;
    }
    .startup-hero {
      position: relative;
      width: 100%;
      height: 376px;
      overflow: hidden;
      border-bottom: 1px solid var(--outline-stroke);
    }
    .art {
      display: block;
      width: 100%;
      height: 100%;
      object-fit: cover;
      object-position: 50% 42%;
    }
    h1 { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }`
}

function renderFeedbackDeckStyles(): string {
  return `
    .startup-feedback {
      position: absolute;
      left: 22px;
      right: 22px;
      bottom: 20px;
      display: grid;
      grid-template-rows: auto 7px;
      gap: 10px;
      padding: 14px 16px 13px;
      border: 1px solid var(--deck-border);
      border-radius: 16px;
      background: var(--deck-bg);
      box-shadow: var(--deck-shadow);
      backdrop-filter: blur(22px) saturate(1.55);
    }
    .startup-status {
      display: flex;
      align-items: center;
      gap: 9px;
      margin: 0;
      font-size: 13px;
      font-weight: 500;
      line-height: 1.4;
      white-space: nowrap;
    }
    .startup-status::before {
      content: "";
      width: 9px;
      height: 9px;
      flex: none;
      border-radius: 50%;
      background: var(--accent);
      box-shadow: 0 0 12px var(--accent);
    }
    :root[data-phase="ready"] .startup-status::before {
      background: #36cc72;
      box-shadow: 0 0 12px #36cc72;
    }
    /* 启动引导阶段不具备精确百分比，使用连续流光表示后台仍在工作。 */
    .startup-progress {
      position: relative;
      height: 7px;
      overflow: hidden;
      border-radius: 999px;
      background: var(--track-bg);
      box-shadow: inset 0 1px 2px rgb(0 0 0 / 24%), 0 1px rgb(255 255 255 / 12%);
    }
    .startup-progress-fill {
      display: block;
      width: 30%;
      height: 100%;
      border-radius: inherit;
      background: linear-gradient(90deg, #4f7cff, #7ca2ff 58%, #7be0ff);
      box-shadow: inset 0 1px rgb(255 255 255 / 55%);
      animation: startup-sweep 1.8s cubic-bezier(.45, 0, .55, 1) infinite;
    }
    .startup-progress[hidden] { display: none; }
    .startup-progress[hidden] .startup-progress-fill { animation: none; }
    @keyframes startup-sweep {
      from { transform: translateX(-100%); }
      to { transform: translateX(350%); }
    }`
}

function renderAccessibilityStyles(): string {
  return `
    @media (prefers-reduced-motion: reduce) {
      .startup-progress-fill { animation: none; }
    }
    @media (prefers-reduced-transparency: reduce) {
      .startup-feedback { background: var(--surface); backdrop-filter: none; }
    }
    @media (forced-colors: active) {
      .launch-window { background: Canvas; color: CanvasText; }
      .startup-hero { border-bottom-color: CanvasText; }
      .art { display: none; }
      .launch-window::after { border-color: CanvasText; }
      .startup-feedback { border-color: CanvasText; background: Canvas; backdrop-filter: none; box-shadow: none; }
      .startup-status::before { background: CanvasText; box-shadow: none; }
      .startup-progress { background: GrayText; forced-color-adjust: none; }
      .startup-progress-fill { background: CanvasText; }
    }`
}

function renderWindowsChromeMarkup(): string {
  return `<header class="windows-chrome" aria-label="窗口标题栏">
    <div class="window-controls" role="group" aria-label="窗口控制">
      <button type="button" data-window-action="minimize" aria-label="最小化窗口" title="最小化窗口"><svg viewBox="0 0 12 12" aria-hidden="true"><path d="M1 6.5h10" /></svg></button>
      <button type="button" data-window-action="toggle-maximize" aria-label="最大化窗口" title="最大化窗口" disabled><svg viewBox="0 0 12 12" aria-hidden="true"><path d="M1.5 1.5h9v9h-9z" /></svg></button>
      <button type="button" data-window-action="close" aria-label="关闭窗口" title="关闭窗口"><svg viewBox="0 0 12 12" aria-hidden="true"><path d="m1.5 1.5 9 9m0-9-9 9" /></svg></button>
    </div>
    <span class="window-control-error" id="window-control-error" role="alert"></span>
  </header>`
}

/**
 * 生成离线启动小窗 HTML 文档，内置单张启动插画、主题变量与状态托盘。
 * 仅接受可信本地静态资源相对路径或 data URI，严禁拼入用户输入。
 */
export function createStartupScreenDocument(
  image: string,
  colorScheme: DesktopColorScheme,
  platform = 'darwin',
): string {
  const isWindows = platform === 'win32'
  const platformTag = isWindows ? 'win32' : 'darwin'
  const windowsHead = isWindows
    ? '<link rel="stylesheet" href="window-controls.css"><script defer src="startup-window-controls.js"></script>'
    : ''
  const windowsChrome = isWindows ? renderWindowsChromeMarkup() : ''

  return `<!doctype html>
<html lang="zh-CN" data-phase="initializing" data-color-scheme="${colorScheme}" data-platform="${platformTag}">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>MyDSH 正在启动</title>
  ${windowsHead}
  <style>${renderThemePaletteStyles()}${renderWindowLayoutStyles()}${renderFeedbackDeckStyles()}${renderAccessibilityStyles()}
  </style>
</head>
<body>
  <main class="launch-window" aria-labelledby="startup-title">
    <div class="startup-hero" aria-hidden="true">
      <img class="art" src="${image}" alt="" aria-hidden="true">
    </div>
    <h1 id="startup-title">MyDSH</h1>
    <div class="startup-feedback">
      <p class="startup-status" id="startup-status" role="status" aria-live="polite" aria-atomic="true">正在启动</p>
      <div class="startup-progress" id="startup-progress" role="progressbar" aria-label="启动进度" aria-valuetext="正在启动">
        <span class="startup-progress-fill" aria-hidden="true"></span>
      </div>
    </div>
  </main>
  ${windowsChrome}
</body>
</html>`
}

/**
 * 生成在启动小窗中执行的纯文本状态更新脚本。
 * 始终使用 textContent 写入文案，防止状态文字被解析为 HTML。
 */
export function createStartupScreenUpdateScript(snapshot: StartupScreenSnapshot): string {
  return `(() => {
    const next = ${JSON.stringify(snapshot)}
    const status = document.getElementById('startup-status')
    const progress = document.getElementById('startup-progress')
    if (status === null) throw new Error('启动画面缺少状态文字')
    if (progress === null) throw new Error('启动画面缺少进度横条')
    document.documentElement.dataset.phase = next.phase
    status.textContent = next.label
    progress.setAttribute('aria-valuetext', next.label)
    progress.hidden = next.phase === 'ready'
    return { phase: next.phase, label: status.textContent }
  })()`
}
