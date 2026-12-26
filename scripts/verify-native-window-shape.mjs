/* oxlint-disable no-await-in-loop -- 原生窗口状态按顺序改变，再读取系统区域与截图。 */
/**
 * 独立 Electron 窗口验证实际 Windows 裁切区域与原生缩放热区；所有浏览器存储位于临时目录。
 * 复用单个常驻 PowerShell 进程执行 Win32 检查与桌面抓帧，并在退出或失败时统一释放窗口与子进程。
 */
import { app, BrowserWindow, screen } from 'electron'
import { createRequire } from 'node:module'
import { mkdtempSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installWindowBackground } from '../lib/main/window-background.js'
import { WINDOW_CORNER_RADIUS } from '../lib/main/window-shape.js'
import { windowClipStyle } from '../lib/shared/window.js'
import { createNativeInspector } from './native-window-shape-inspector.mjs'

// 复用常驻 PowerShell 后不再有每次 2s 左右的冷启缓冲，抓帧前留出 DWM 合成稳定时间。
const PIXEL_SETTLE_DELAY_MS = 350

const skipPixels =
  process.env.MYDSH_VERIFY_WINDOW_SKIP_PIXELS === '1' || process.argv.includes('--skip-pixels')
// 无独立 GPU 的 CI 虚拟机上启用硬件加速会触发 Chromium GPU 进程连续崩溃；
// 跳过桌面像素比对时关闭硬件加速改走软件渲染，完整保留原生几何、区域、命中与资源清理校验。
if (skipPixels) app.disableHardwareAcceleration()

const root =
  process.env.MYDSH_VERIFY_WINDOW_HOME ?? mkdtempSync(join(tmpdir(), 'mydsh-window-shape-'))
app.setPath('userData', join(root, 'electron'))
app.setPath('sessionData', join(root, 'electron'))
app.commandLine.appendSwitch(
  'force-device-scale-factor',
  process.env.MYDSH_VERIFY_WINDOW_SCALE ?? '1.5',
)
const nativeBackground = createRequire(import.meta.url)('../lib/main/window-background.node')

const CORNER_INSET_DIP = Math.ceil((WINDOW_CORNER_RADIUS * (1 - Math.SQRT1_2) + 1.5) * 2) / 2

/** 在超时上限内周期性轮询窗口状态，避免慢虚拟机上固定短延时造成竞态。 */
async function waitUntil(sample, isReady, timeoutMs = 5_000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs
  let latest = await sample()
  while (!isReady(latest) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, intervalMs))
    latest = await sample()
  }
  return latest
}

/** 将 HTML 编码为可加载的 data URL。 */
const htmlUrl = html => `data:text/html;charset=utf-8,${encodeURIComponent(html)}`

/** 等待页面连续完成两次动画帧绘制；非交互桌面下回退到短延时，避免 rAF 暂停导致挂起。 */
async function waitForNextFrames(targetWindow) {
  await targetWindow.webContents.executeJavaScript(
    'Promise.race([new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))), new Promise(resolve => setTimeout(resolve, 250))])',
  )
}

/** 判断采样结果是否仍命中任意原生缩放方向（HTLEFT..HTBOTTOMRIGHT）。 */
function hasResizeHit(report) {
  return [report.leftHit, report.topHit, ...report.resizeHits.map(point => point.hit)].some(
    hit => hit >= 10 && hit <= 17,
  )
}

/** 判断最大化或全屏后窗口未设置自定义 SetWindowRgn 且缩放区已释放。 */
const isShapeReleased = report => report.kind === 0 && !hasResizeHit(report)

/** 判断窗口已应用 26 DIP 自定义圆角区域（COMPLEXREGION=3，四角外侧裁除，边中点保留）。 */
const isRoundedWindowRegion = report =>
  report.kind === 3 && !report.corner && !report.bottomCorner && report.topMid && report.rightMid

/** 判断父子 HWND 的八方向原生缩放热区与子窗口穿透钩子是否全部就绪。 */
const isResizeReady = report =>
  nativeBackground.resizeChildCount() >= 1 &&
  report.resizeHits.every(
    point => point.inside && point.hit === point.expected && point.childHit === -1,
  )

/** 在本地完整桌面模式下抓取并校验当前窗口 26 DIP 四角矢量裁切与内部表面像素。 */
async function captureWindowPixels({ win, hwnd, background, inspector, captureRoot, name }) {
  const viewport = await win.webContents.executeJavaScript(
    '({ width: document.body.getBoundingClientRect().width, height: document.body.getBoundingClientRect().height, scale: devicePixelRatio })',
  )
  const isOpaque = name === 'opaque'
  const mask = windowClipStyle(
    {
      canvasComposition: isOpaque ? 'opaque' : 'acrylic',
      canvasClip: background.readClip(),
      cornerRadius: background.readCornerRadius(),
    },
    viewport,
  )
  if (isOpaque) {
    if (mask.radius !== 0 || mask.right !== 0 || mask.bottom !== 0) {
      throw new Error('实色降级模式不应要求前景 clip-path：' + JSON.stringify(mask))
    }
  } else if (mask.radius < WINDOW_CORNER_RADIUS - 1) {
    throw new Error('Windows 26 DIP 合成模式前景裁剪半径异常：' + JSON.stringify(mask))
  }
  await win.webContents.executeJavaScript(
    `document.body.style.clipPath = ${JSON.stringify(
      mask.radius > 0
        ? `inset(0 ${mask.right}px ${mask.bottom}px 0 round ${mask.radius}px)`
        : 'none',
    )}`,
  )
  await waitForNextFrames(win)
  await new Promise(resolve => setTimeout(resolve, PIXEL_SETTLE_DELAY_MS))
  const page = await win.webContents.executeJavaScript(
    '({ dpr: devicePixelRatio, width: innerWidth, height: innerHeight, body: document.body.getBoundingClientRect().toJSON(), clip: getComputedStyle(document.body).clipPath })',
  )
  console.log(
    '圆弧绘制尺寸：',
    JSON.stringify({ name, size: win.getSize(), contentSize: win.getContentSize(), page }),
  )
  const report = await inspector.capture({
    hwnd,
    radius: WINDOW_CORNER_RADIUS,
    output: join(captureRoot, `${name}.png`),
  })
  // 26 DIP 矢量圆角裁掉四角外侧像素后露出下方绿色对比底窗（#18be7b），不得残留方角杂色。
  if (report.maxCornerError > 12 || report.minCornerGreenLead < 80) {
    throw new Error('Windows 26 DIP 圆角未完整裁切窗口四角外侧像素：' + JSON.stringify(report))
  }
  console.log('原生可见边缘：', JSON.stringify({ name, ...report }))
  return report
}

let win, background, underlay, inspector
async function main() {
  try {
    await app.whenReady()
    console.log(
      '原生圆角验收模式：',
      skipPixels ? '无 GPU 原生几何模式（跳过桌面像素）' : '完整桌面像素模式',
    )
    // 显式指定左上角且关闭居中，避免 1024×720 工作区叠加 1.5x 缩放时被 Electron 自动压扁。
    win = new BrowserWindow({
      x: 0,
      y: 0,
      width: 680,
      height: 580,
      center: false,
      resizable: false,
      frame: false,
      thickFrame: false,
      show: false,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    })
    background = installWindowBackground(win, process.platform, error => {
      throw error
    })
    win.setBackgroundMaterial('acrylic')
    win.setBackgroundColor('#00000000')
    background.setEnabled(true)
    await win.loadURL(
      htmlUrl(
        `<html><body style="margin:0;background:#1b1c2066;display:grid;place-items:center;height:100vh"><div style="position:fixed;inset:0 0 auto 0;height:40px;-webkit-app-region:drag"></div><div style="width:90%;height:90%;border-radius:18px;border:1px solid #6c7177;background:#1b1c20;color:white;font:18px sans-serif;display:grid;place-items:center">MyDSH 26 DIP 圆角验收</div></body></html>`,
      ),
    )
    const hwnd = win.getNativeWindowHandle().readBigUInt64LE().toString()
    inspector = await createNativeInspector(root, CORNER_INSET_DIP)
    const read = () => inspector.inspect(hwnd, win.getSize()[0])
    const checkResize = report => {
      if (!isResizeReady(report))
        throw new Error(
          '四边与可见圆弧没有完整命中八个缩放方向：' + JSON.stringify(report.resizeHits),
        )
    }
    const startup = await read()
    if (startup.resizeHits.some(point => point.hit >= 10 && point.hit <= 17))
      throw new Error('固定启动小窗错误地启用了缩放：' + JSON.stringify(startup))
    win.setResizable(true)
    win.setMaximizable(true)
    console.log(
      '原生窗口能力：',
      JSON.stringify({
        resizable: win.isResizable(),
        maximizable: win.isMaximizable(),
        minimizable: win.isMinimizable(),
      }),
    )
    if (!win.isMaximizable() || !win.isMinimizable() || nativeBackground.resizeCount() !== 1)
      throw new Error('从启动小窗进入工作台后没有恢复原生窗口能力')
    const reports = []
    for (const [width, height] of [
      [1280, 800],
      [1600, 1000],
      [680, 580],
    ]) {
      win.setSize(width, height)
      const report = await waitUntil(
        read,
        current =>
          isRoundedWindowRegion(current) &&
          current.leftHit === 10 &&
          current.topHit === 12 &&
          isResizeReady(current),
      )
      const snapshot = {
        size: win.getSize(),
        bounds: win.getBounds(),
        content: win.getContentBounds(),
        native: report,
      }
      console.log('原生圆角尺寸：', JSON.stringify(snapshot))
      if (!isRoundedWindowRegion(report))
        throw new Error('实际原生窗口区域不符合 26 DIP 圆角契约：' + JSON.stringify(report))
      if (report.leftHit !== 10 || report.topHit !== 12)
        throw new Error('无边框圆角窗口失去原生边缘缩放：' + JSON.stringify(report))
      checkResize(report)
      reports.push({ size: [width, height], ...report })
    }
    win.maximize()
    const maximized = await waitUntil(read, isShapeReleased)
    if (maximized.kind !== 0)
      throw new Error('最大化后窗口区域状态异常：' + JSON.stringify(maximized))
    if (hasResizeHit(maximized))
      throw new Error('最大化后仍保留窗口缩放区：' + JSON.stringify(maximized))
    win.unmaximize()
    win.setSize(1280, 800)
    win.show()
    win.focus()
    const restored = await waitUntil(
      read,
      c =>
        !win.isMaximized() &&
        isRoundedWindowRegion(c) &&
        isResizeReady(c) &&
        c.captionHit === 2 &&
        c.captionChildHit === -1,
    )
    if (
      !isRoundedWindowRegion(restored) ||
      !isResizeReady(restored) ||
      restored.captionHit !== 2 ||
      restored.captionChildHit !== -1
    )
      throw new Error(
        '还原后没有恢复原生圆角、缩放与顶栏 HTCAPTION 命中：' + JSON.stringify(restored),
      )
    let captionMoveDelivered = false
    win.hookWindowMessage(0x00a0, wParam => {
      if (wParam.length >= 4 && wParam.readUInt32LE(0) === 2) captionMoveDelivered = true
    })
    try {
      await inspector.probeCaptionMove(hwnd, win.getSize()[0])
      await waitUntil(() => captionMoveDelivered, Boolean, 1_000, 20)
    } finally {
      win.unhookWindowMessage(0x00a0)
    }
    if (!captionMoveDelivered) {
      throw new Error('Windows 顶栏 HTCAPTION 的 WM_NCMOUSEMOVE 未放行至 Chromium 拖拽状态机')
    }
    if (!skipPixels) {
      const dragArea = screen.getPrimaryDisplay().workArea
      const dragWidth = Math.max(360, Math.min(800, dragArea.width - 120))
      const dragHeight = Math.max(240, Math.min(520, dragArea.height - 120))
      win.setSize(dragWidth, dragHeight)
      win.setPosition(dragArea.x + 20, dragArea.y + 20)
      win.moveTop()
      await waitUntil(read, c => c.captionHit === 2 && c.captionChildHit === -1)
      await waitForNextFrames(win)
      const moved = await inspector.dragCaption(hwnd, win.getSize()[0])
      if (moved.dx < 16 || moved.dy < 12) {
        throw new Error('Windows 顶栏真实鼠标拖拽未移动窗口：' + JSON.stringify(moved))
      }
      win.setSize(1280, 800)
      win.setPosition(0, 0)
    }
    win.minimize()
    if (!(await waitUntil(() => win.isMinimized(), Boolean)))
      throw new Error('原生窗口未响应最小化')
    win.restore()
    win.show()
    const afterMinimize = await waitUntil(
      read,
      c => !win.isMinimized() && isRoundedWindowRegion(c) && isResizeReady(c),
    )
    if (win.isMinimized() || !isRoundedWindowRegion(afterMinimize) || !isResizeReady(afterMinimize))
      throw new Error('最小化还原后没有恢复原生圆角与缩放：' + JSON.stringify(afterMinimize))
    win.setFullScreen(true)
    const fullScreen = await waitUntil(read, isShapeReleased)
    if (fullScreen.kind !== 0)
      throw new Error('全屏后窗口区域状态异常：' + JSON.stringify(fullScreen))
    if (hasResizeHit(fullScreen))
      throw new Error('全屏后仍保留窗口缩放区：' + JSON.stringify(fullScreen))
    win.setFullScreen(false)
    const afterFullScreen = await waitUntil(
      read,
      c => !win.isFullScreen() && isRoundedWindowRegion(c) && isResizeReady(c),
    )
    if (
      win.isFullScreen() ||
      !isRoundedWindowRegion(afterFullScreen) ||
      !isResizeReady(afterFullScreen)
    )
      throw new Error('退出全屏后没有恢复原生圆角与缩放：' + JSON.stringify(afterFullScreen))

    const visible = []
    const captureRoot = process.env.MYDSH_VERIFY_WINDOW_CAPTURE_ROOT ?? root
    const pixels = name =>
      captureWindowPixels({ win, hwnd, background, inspector, captureRoot, name })
    if (skipPixels) {
      if (nativeBackground.activeCount() !== 1)
        throw new Error('背景状态更新没有保留唯一的原生视觉')
    } else {
      // 用本次拥有的绿色对比底窗检查实际桌面四角像素，确认 DWM 硬件圆角真实裁掉了四角外侧区域。
      const area = screen.getPrimaryDisplay().workArea
      win.setSize(360, 240)
      win.setPosition(area.x + 70, area.y + 70)
      underlay = new BrowserWindow({
        x: area.x + 50,
        y: area.y + 50,
        width: 400,
        height: 280,
        center: false,
        frame: false,
        thickFrame: false,
        focusable: false,
        alwaysOnTop: true,
        show: false,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
      })
      await underlay.loadURL(htmlUrl('<body style="margin:0;background:#18be7b"></body>'))
      underlay.showInactive()
      underlay.moveTop()
      await waitForNextFrames(underlay)
      const underlayHwnd = underlay.getNativeWindowHandle().readBigUInt64LE().toString()
      const { left, top, width, height } = await inspector.inspect(
        underlayHwnd,
        underlay.getSize()[0],
      )
      console.log(
        '对比底窗几何：',
        JSON.stringify({
          size: underlay.getSize(),
          bounds: underlay.getBounds(),
          native: { left, top, width, height },
        }),
      )
      win.setAlwaysOnTop(true)
      win.show()
      win.moveTop()
      for (const [name, canvas, surface] of [
        ['light', '#f3f4f6b8', '#fff'],
        ['dark', '#101113b8', '#1b1c20'],
        ['clear', 'transparent', '#fff'],
      ]) {
        await win.loadURL(
          htmlUrl(
            `<html><meta charset="utf-8"><body style="margin:0;height:100vh;background:transparent"><div style="position:fixed;inset:0;background:${canvas}"></div><div style="position:absolute;inset:8px;border-radius:18px;border:1px solid #88919b;background:${surface};color:#567;font:14px sans-serif;padding:20px">MyDSH 26 DIP 圆角验收</div></body></html>`,
          ),
        )
        visible.push(await pixels(name))
        if (nativeBackground.activeCount() !== 1)
          throw new Error('背景状态更新没有保留唯一的原生视觉')
      }
      if (visible[0].canvas[0] <= visible[1].canvas[0] + 80) {
        throw new Error('浅色与深色画布在透明合成材质上未呈现明显明度区分')
      }
      if (visible[0].canvas.every((value, i) => value === visible[2].canvas[i])) {
        throw new Error('画布透明度未改变真实原生背景')
      }
      if (
        Math.max(...visible[2].canvas.map((value, i) => Math.abs(value - [24, 190, 123][i]))) > 4
      ) {
        throw new Error('高透画布没有显示原生窗口后方的内容：' + JSON.stringify(visible[2]))
      }
    }
    // 实色降级与再次启用：完整模式同时校验四角像素与内部实色，无 GPU 模式继续校验原生背景计数与 8 向缩放。
    background.setEnabled(false)
    win.setBackgroundMaterial('none')
    win.setBackgroundColor('#f3f4f6')
    if (!skipPixels) {
      await win.loadURL(
        htmlUrl(
          '<html><meta charset="utf-8"><body style="margin:0;height:100vh;background:#f3f4f6"></body></html>',
        ),
      )
      const opaque = await pixels('opaque')
      visible.push(opaque)
      if (opaque.canvas.some((value, i) => Math.abs(value - [243, 244, 246][i]) > 3))
        throw new Error('实色降级后窗口画布颜色不准确：' + JSON.stringify(opaque))
    }
    if (nativeBackground.activeCount() !== 0) throw new Error('实色降级后没有释放原生背景')
    checkResize(await waitUntil(read, isResizeReady))
    if (nativeBackground.resizeCount() !== 1) throw new Error('实色降级错误地释放了窗口缩放检测')
    win.setBackgroundMaterial('acrylic')
    win.setBackgroundColor('#00000000')
    background.setEnabled(true)
    if (!skipPixels) visible.push(await pixels('reenabled'))
    if (nativeBackground.activeCount() !== 1)
      throw new Error('重新启用背景后没有恢复唯一的原生视觉')
    let invalidRejected = false
    try {
      nativeBackground.update(win.getNativeWindowHandle(), Number.NaN, 360)
    } catch (error) {
      if (!String(error).includes('窗口圆角或尺寸无效')) throw error
      invalidRejected = true
    }
    if (!invalidRejected) throw new Error('原生背景接受了无效圆角')
    if (nativeBackground.activeCount() !== 1) throw new Error('拒绝无效请求时破坏了已有原生背景')
    try {
      nativeBackground.updateResize(win.getNativeWindowHandle(), Number.NaN, 360, true)
      throw new Error('非法缩放参数未被拒绝')
    } catch (error) {
      if (!String(error).includes('窗口缩放参数无效')) throw error
    }
    if (nativeBackground.resizeCount() !== 1) throw new Error('非法参数破坏了已有缩放检测')
    win.destroy()
    background.dispose()
    if (nativeBackground.activeCount() !== 0) throw new Error('窗口销毁后没有释放原生视觉')
    if (nativeBackground.resizeCount() !== 0) throw new Error('窗口关闭后没有释放原生缩放检测')
    if (nativeBackground.resizeChildCount() !== 0)
      throw new Error('窗口关闭后没有释放 Chromium 命中订阅')
    const summary = {
      skipPixels,
      reports,
      maximized,
      restored,
      afterMinimize,
      fullScreen,
      afterFullScreen,
    }
    await writeFile(join(root, 'region.json'), JSON.stringify(summary))
    console.log('Windows 原生圆角验收：', JSON.stringify({ root, hwnd, ...summary, visible }))
  } catch (error) {
    console.error(error)
    process.exitCode = 1
  } finally {
    await inspector?.dispose()
    background?.dispose()
    if (win && !win.isDestroyed()) win.destroy()
    if (underlay && !underlay.isDestroyed()) underlay.destroy()
    app.exit(process.exitCode ?? 0)
  }
}
// Electron 必须先完成入口模块求值，才能触发 ready；入口不使用顶层 await。
void main()
