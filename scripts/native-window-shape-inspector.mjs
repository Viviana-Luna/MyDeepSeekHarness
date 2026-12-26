/**
 * Windows 原生窗口区域与命中检查常驻 PowerShell 进程封装：
 * 供 `scripts/verify-native-window-shape.mjs` 复用单个常驻 PowerShell 进程执行 Win32 区域读取、
 * 8 向缩放与顶栏 `HTCAPTION` 命中测试、真实标题栏拖拽探测及桌面抓帧，并在退出时统一清理子进程。
 */
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

const RESPONSE_PREFIX = 'MYDSH_AUDIT_RESPONSE:'
// 首次请求包含 PowerShell 冷启与 Add-Type 编译，在 CI + Defender 下需预留足够编译时间。
const INSPECTOR_REQUEST_TIMEOUT_MS = 45_000
const INSPECTOR_DISPOSE_TIMEOUT_MS = 1_500

const SHAPE_AUDIT_HEADER = `$ErrorActionPreference = 'Stop'
$taskUtf8 = [Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = $taskUtf8; [Console]::OutputEncoding = $taskUtf8
$script:drawingLoaded = $false
Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public class MydshShapeAudit {
 [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left,Top,Right,Bottom; }
 [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, out Rect rect);
 [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr window, out Rect rect);
 [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr window);
 [DllImport("user32.dll")] public static extern IntPtr GetWindowDpiAwarenessContext(IntPtr window);
 [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
 [DllImport("user32.dll")] public static extern int GetWindowRgn(IntPtr window, IntPtr region);
 [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr window,uint message,IntPtr wParam,IntPtr lParam);
 [DllImport("user32.dll")] public static extern bool SetCursorPos(int x,int y);
 [DllImport("user32.dll")] public static extern void mouse_event(uint flags,uint dx,uint dy,uint data,UIntPtr extra);
 [DllImport("gdi32.dll")] public static extern int GetRgnBox(IntPtr region, out Rect rect);
 [DllImport("gdi32.dll")] public static extern IntPtr CreateRectRgn(int left,int top,int right,int bottom);
 [DllImport("gdi32.dll")] public static extern bool PtInRegion(IntPtr region,int x,int y);
 [DllImport("gdi32.dll")] public static extern bool DeleteObject(IntPtr value);
 public delegate bool InspectChild(IntPtr child,IntPtr data);
 [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr window,InspectChild inspect,IntPtr data);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr window,StringBuilder name,int maximum);
 public static IntPtr RendererWindow(IntPtr window) {
  IntPtr found=IntPtr.Zero;
  EnumChildWindows(window,(child,data)=>{var name=new StringBuilder(64);GetClassName(child,name,64);if(name.ToString()=="Chrome_RenderWidgetHostHWND"){found=child;return false;}return true;},IntPtr.Zero);
  return found;
 }
}
'@`

const SHAPE_AUDIT_BODY_PREFIX = `
function Invoke-MydshInspect([string]$HwndText, [double]$LogicalWidth) {
 $taskWindow=[IntPtr]::new([long]::Parse($HwndText))
 $taskPreviousDpi=[MydshShapeAudit]::SetThreadDpiAwarenessContext([MydshShapeAudit]::GetWindowDpiAwarenessContext($taskWindow))
 $taskRegion=[IntPtr]::Zero
 try {
  $taskRect=[MydshShapeAudit+Rect]::new()
  if(![MydshShapeAudit]::GetWindowRect($taskWindow,[ref]$taskRect)){throw '窗口矩形读取失败'}
  $taskWidth=$taskRect.Right-$taskRect.Left; $taskHeight=$taskRect.Bottom-$taskRect.Top
  $taskClient=[MydshShapeAudit+Rect]::new(); [void][MydshShapeAudit]::GetClientRect($taskWindow,[ref]$taskClient)
  $taskRegion=[MydshShapeAudit]::CreateRectRgn(0,0,0,0)
  $taskKind=[MydshShapeAudit]::GetWindowRgn($taskWindow,$taskRegion)
  $taskBox=[MydshShapeAudit+Rect]::new(); [void][MydshShapeAudit]::GetRgnBox($taskRegion,[ref]$taskBox)
  $taskLeftX=$taskRect.Left+2; $taskMidY=$taskRect.Top+[int]($taskHeight/2)
  $taskMidX=$taskRect.Left+[int]($taskWidth/2); $taskTopY=$taskRect.Top+2
  $taskLeftHit=[MydshShapeAudit]::SendMessage($taskWindow,0x84,[IntPtr]::Zero,[IntPtr]::new(($taskMidY -shl 16) -bor ($taskLeftX -band 65535))).ToInt32()
  $taskTopHit=[MydshShapeAudit]::SendMessage($taskWindow,0x84,[IntPtr]::Zero,[IntPtr]::new(($taskTopY -shl 16) -bor ($taskMidX -band 65535))).ToInt32()
  $taskScale=$taskWidth/$LogicalWidth
  $taskEdgeInset=[Math]::Max(1,[int][Math]::Floor(1.5*$taskScale))
  $taskCornerInset=[int][Math]::Ceiling(`

const SHAPE_AUDIT_BODY_SUFFIX = `*$taskScale)
  $taskResizeHits=@()
  $taskChild=[MydshShapeAudit]::RendererWindow($taskWindow)
  foreach($taskPoint in @(@('左上',$taskCornerInset,$taskCornerInset,13),@('右上',($taskWidth-1-$taskCornerInset),$taskCornerInset,14),@('左下',$taskCornerInset,($taskHeight-1-$taskCornerInset),16),@('右下',($taskWidth-1-$taskCornerInset),($taskHeight-1-$taskCornerInset),17),@('左',$taskEdgeInset,[int]($taskHeight/2),10),@('右',($taskWidth-1-$taskEdgeInset),[int]($taskHeight/2),11),@('上',[int]($taskWidth/2),$taskEdgeInset,12),@('下',[int]($taskWidth/2),($taskHeight-1-$taskEdgeInset),15))) {
   $taskX=$taskRect.Left+$taskPoint[1]; $taskY=$taskRect.Top+$taskPoint[2]
   $taskHit=[MydshShapeAudit]::SendMessage($taskWindow,0x84,[IntPtr]::Zero,[IntPtr]::new(($taskY -shl 16) -bor ($taskX -band 65535))).ToInt32()
   $taskChildHit=0
   if($taskChild -ne [IntPtr]::Zero){$taskChildHit=[MydshShapeAudit]::SendMessage($taskChild,0x84,[IntPtr]::Zero,[IntPtr]::new(($taskY -shl 16) -bor ($taskX -band 65535))).ToInt32()}
   $taskResizeHits+=@{direction=$taskPoint[0];expected=$taskPoint[3];hit=$taskHit;childHit=$taskChildHit;inside=[MydshShapeAudit]::PtInRegion($taskRegion,$taskPoint[1],$taskPoint[2])}
  }
  $taskCaptionY=$taskRect.Top+[int][Math]::Round(20*$taskScale)
  $taskCaptionHit=[MydshShapeAudit]::SendMessage($taskWindow,0x84,[IntPtr]::Zero,[IntPtr]::new(($taskCaptionY -shl 16) -bor ($taskMidX -band 65535))).ToInt32()
  $taskCaptionChildHit=0
  if($taskChild -ne [IntPtr]::Zero){$taskCaptionChildHit=[MydshShapeAudit]::SendMessage($taskChild,0x84,[IntPtr]::Zero,[IntPtr]::new(($taskCaptionY -shl 16) -bor ($taskMidX -band 65535))).ToInt32()}
  return @{kind=$taskKind;leftHit=$taskLeftHit;topHit=$taskTopHit;captionHit=$taskCaptionHit;captionChildHit=$taskCaptionChildHit;resizeHits=$taskResizeHits;region=@{left=$taskBox.Left;top=$taskBox.Top;right=$taskBox.Right;bottom=$taskBox.Bottom};width=$taskWidth;height=$taskHeight;clientWidth=$taskClient.Right;clientHeight=$taskClient.Bottom;dpi=[MydshShapeAudit]::GetDpiForWindow($taskWindow);left=$taskRect.Left;top=$taskRect.Top;corner=[MydshShapeAudit]::PtInRegion($taskRegion,0,0);topMid=[MydshShapeAudit]::PtInRegion($taskRegion,[int]($taskWidth/2),0);rightMid=[MydshShapeAudit]::PtInRegion($taskRegion,$taskWidth-1,[int]($taskHeight/2));bottomCorner=[MydshShapeAudit]::PtInRegion($taskRegion,$taskWidth-1,$taskHeight-1)}
 } finally {
  if($taskRegion -ne [IntPtr]::Zero){[void][MydshShapeAudit]::DeleteObject($taskRegion)}
  if($taskPreviousDpi -ne [IntPtr]::Zero){[void][MydshShapeAudit]::SetThreadDpiAwarenessContext($taskPreviousDpi)}
 }
}
function Invoke-MydshProbeCaptionMove([string]$HwndText, [double]$LogicalWidth) {
 $taskWindow=[IntPtr]::new([long]::Parse($HwndText))
 $taskPreviousDpi=[MydshShapeAudit]::SetThreadDpiAwarenessContext([MydshShapeAudit]::GetWindowDpiAwarenessContext($taskWindow))
 try {
  $taskRect=[MydshShapeAudit+Rect]::new()
  if(![MydshShapeAudit]::GetWindowRect($taskWindow,[ref]$taskRect)){throw '窗口矩形读取失败'}
  $taskWidth=$taskRect.Right-$taskRect.Left
  $taskScale=$taskWidth/$LogicalWidth
  $taskMidX=$taskRect.Left+[int]($taskWidth/2)
  $taskCaptionY=$taskRect.Top+[int][Math]::Round(20*$taskScale)
  $taskPoint=[IntPtr]::new(($taskCaptionY -shl 16) -bor ($taskMidX -band 65535))
  [void][MydshShapeAudit]::SendMessage($taskWindow,0x00A0,[IntPtr]2,$taskPoint)
  return @{sent=$true;x=$taskMidX;y=$taskCaptionY}
 } finally {
  if($taskPreviousDpi -ne [IntPtr]::Zero){[void][MydshShapeAudit]::SetThreadDpiAwarenessContext($taskPreviousDpi)}
 }
}
function Invoke-MydshDragCaption([string]$HwndText, [double]$LogicalWidth) {
 $taskWindow=[IntPtr]::new([long]::Parse($HwndText))
 $taskPreviousDpi=[MydshShapeAudit]::SetThreadDpiAwarenessContext([MydshShapeAudit]::GetWindowDpiAwarenessContext($taskWindow))
 try {
  $taskBefore=[MydshShapeAudit+Rect]::new()
  if(![MydshShapeAudit]::GetWindowRect($taskWindow,[ref]$taskBefore)){throw '窗口矩形读取失败'}
  $taskWidth=$taskBefore.Right-$taskBefore.Left
  $taskScale=$taskWidth/$LogicalWidth
  $taskStartX=$taskBefore.Left+[int]($taskWidth/2)
  $taskStartY=$taskBefore.Top+[int][Math]::Round(20*$taskScale)
  [void][MydshShapeAudit]::SetCursorPos($taskStartX,$taskStartY)
  Start-Sleep -Milliseconds 40
  [MydshShapeAudit]::mouse_event(0x0002,0,0,0,[UIntPtr]::Zero)
  Start-Sleep -Milliseconds 40
  try {
   foreach($taskStep in 1..4) {
    [void][MydshShapeAudit]::SetCursorPos($taskStartX+12*$taskStep,$taskStartY+8*$taskStep)
    Start-Sleep -Milliseconds 30
   }
  } finally {
   [MydshShapeAudit]::mouse_event(0x0004,0,0,0,[UIntPtr]::Zero)
  }
  Start-Sleep -Milliseconds 50
  $taskAfter=[MydshShapeAudit+Rect]::new()
  if(![MydshShapeAudit]::GetWindowRect($taskWindow,[ref]$taskAfter)){throw '拖拽后窗口矩形读取失败'}
  return @{dx=($taskAfter.Left-$taskBefore.Left);dy=($taskAfter.Top-$taskBefore.Top)}
 } finally {
  if($taskPreviousDpi -ne [IntPtr]::Zero){[void][MydshShapeAudit]::SetThreadDpiAwarenessContext($taskPreviousDpi)}
 }
}
function Invoke-MydshCapture([string]$HwndText, [double]$Radius, [string]$Output) {
 if(-not $script:drawingLoaded){Add-Type -AssemblyName System.Drawing; $script:drawingLoaded=$true}
 $taskWindow=[IntPtr]::new([long]::Parse($HwndText))
 $taskPreviousDpi=[MydshShapeAudit]::SetThreadDpiAwarenessContext([MydshShapeAudit]::GetWindowDpiAwarenessContext($taskWindow))
 $taskBitmap=$null; $taskGraphics=$null
 try {
  $taskRect=[MydshShapeAudit+Rect]::new()
  if(![MydshShapeAudit]::GetWindowRect($taskWindow,[ref]$taskRect)){throw '窗口矩形读取失败'}
  $taskWidth=$taskRect.Right-$taskRect.Left; $taskHeight=$taskRect.Bottom-$taskRect.Top
  $taskBitmap=[Drawing.Bitmap]::new($taskWidth+24,$taskHeight+24)
  $taskGraphics=[Drawing.Graphics]::FromImage($taskBitmap)
  $taskGraphics.CopyFromScreen($taskRect.Left-12,$taskRect.Top-12,0,0,$taskBitmap.Size)
  $taskBitmap.Save($Output,[Drawing.Imaging.ImageFormat]::Png)
  $taskMaxCornerError=0
  foreach($taskSample in @(@(1,1),@(2,2),@(4,1),@(1,4))){
   foreach($taskCornerPoint in @(@($taskSample[0],$taskSample[1]),@(($taskWidth-1-$taskSample[0]),$taskSample[1]),@($taskSample[0],($taskHeight-1-$taskSample[1])),@(($taskWidth-1-$taskSample[0]),($taskHeight-1-$taskSample[1])))){
    $taskColor=$taskBitmap.GetPixel($taskCornerPoint[0]+12,$taskCornerPoint[1]+12)
    $taskMaxCornerError=[Math]::Max($taskMaxCornerError,[Math]::Max([Math]::Abs($taskColor.R-24),[Math]::Max([Math]::Abs($taskColor.G-190),[Math]::Abs($taskColor.B-123))))
   }
  }
  $taskMinCornerGreenLead=255
  foreach($taskCornerPoint in @(@(1,1),@(($taskWidth-2),1),@(1,($taskHeight-2)),@(($taskWidth-2),($taskHeight-2)))){
   $taskColor=$taskBitmap.GetPixel($taskCornerPoint[0]+12,$taskCornerPoint[1]+12)
   $taskMinCornerGreenLead=[Math]::Min($taskMinCornerGreenLead,([int]$taskColor.G-[int]$taskColor.R))
  }
  $taskCanvas=$taskBitmap.GetPixel([int]($taskWidth/2)+12,14)
  $taskEdgeColors=@()
  foreach($taskEdgePoint in @(@([int]($taskWidth/2),2),@([int]($taskWidth/2),($taskHeight-3)),@(2,[int]($taskHeight/2)),@(($taskWidth-3),[int]($taskHeight/2)))){
   $taskColor=$taskBitmap.GetPixel($taskEdgePoint[0]+12,$taskEdgePoint[1]+12)
   $taskEdgeColors+=@($taskColor.R,$taskColor.G,$taskColor.B)
  }
  [void]$Radius
  return @{left=$taskRect.Left;top=$taskRect.Top;width=$taskWidth;height=$taskHeight;maxCornerError=$taskMaxCornerError;minCornerGreenLead=$taskMinCornerGreenLead;edge=$taskEdgeColors;canvas=@($taskCanvas.R,$taskCanvas.G,$taskCanvas.B);path=$Output}
 } finally {
  if($null -ne $taskGraphics){$taskGraphics.Dispose()}; if($null -ne $taskBitmap){$taskBitmap.Dispose()}
  if($taskPreviousDpi -ne [IntPtr]::Zero){[void][MydshShapeAudit]::SetThreadDpiAwarenessContext($taskPreviousDpi)}
 }
}
while($null -ne ($taskLine=[Console]::In.ReadLine())){
 if($taskLine -eq ''){continue}
 try {
  $taskRequest=$taskLine | ConvertFrom-Json
  if($taskRequest.action -eq 'exit'){break}
  if($taskRequest.action -eq 'inspect'){$taskData=Invoke-MydshInspect -HwndText ([string]$taskRequest.hwnd) -LogicalWidth ([double]$taskRequest.logicalWidth)}
  elseif($taskRequest.action -eq 'probeCaptionMove'){$taskData=Invoke-MydshProbeCaptionMove -HwndText ([string]$taskRequest.hwnd) -LogicalWidth ([double]$taskRequest.logicalWidth)}
  elseif($taskRequest.action -eq 'dragCaption'){$taskData=Invoke-MydshDragCaption -HwndText ([string]$taskRequest.hwnd) -LogicalWidth ([double]$taskRequest.logicalWidth)}
  elseif($taskRequest.action -eq 'capture'){$taskData=Invoke-MydshCapture -HwndText ([string]$taskRequest.hwnd) -Radius ([double]$taskRequest.radius) -Output ([string]$taskRequest.output)}
  else{throw ('未知检查动作：'+$taskRequest.action)}
  $taskResponse=@{ok=$true;data=$taskData}
 } catch {$taskResponse=@{ok=$false;error=$_.Exception.Message}}
 [Console]::Out.WriteLine('${RESPONSE_PREFIX}'+($taskResponse | ConvertTo-Json -Depth 6 -Compress)); [Console]::Out.Flush()
}`

function buildShapeAuditScript(cornerInsetDip) {
  return `${SHAPE_AUDIT_HEADER}${SHAPE_AUDIT_BODY_PREFIX}${String(cornerInsetDip)}${SHAPE_AUDIT_BODY_SUFFIX}`
}

async function stopInspectorProcess(child, isExited) {
  if (isExited()) return
  try {
    if (!child.stdin.destroyed) child.stdin.end(`${JSON.stringify({ action: 'exit' })}\n`)
  } catch {
    // 管道已关闭时忽略写入异常，后续按超时兜底终止子进程。
  }
  await new Promise(resolve => {
    const timer = setTimeout(() => {
      if (!isExited()) child.kill()
      resolve()
    }, INSPECTOR_DISPOSE_TIMEOUT_MS)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

function parseInspectorLine(rawLine) {
  const line = rawLine.replace(/\r$/u, '')
  if (!line.startsWith(RESPONSE_PREFIX)) return undefined
  let response
  try {
    response = JSON.parse(line.slice(RESPONSE_PREFIX.length))
  } catch (error) {
    return { error: new Error(`无法解析原生窗口检查输出：${String(error)}`) }
  }
  return response.ok
    ? { data: response.data }
    : { error: new Error(`原生窗口检查失败：${response.error}`) }
}

function attachInspectorTransport(child) {
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  const state = { pending: null, closedError: null, exited: false, stdout: '', stderr: '' }
  const failActive = error => {
    state.closedError ??= error
    if (state.pending === null) return
    const current = state.pending
    state.pending = null
    clearTimeout(current.timer)
    current.reject(error)
  }
  child.stdout.on('data', chunk => {
    state.stdout += chunk
    const lines = state.stdout.split('\n')
    state.stdout = lines.pop() ?? ''
    for (const line of lines) {
      const parsed = parseInspectorLine(line)
      if (parsed === undefined || state.pending === null) continue
      const current = state.pending
      state.pending = null
      clearTimeout(current.timer)
      if (parsed.error) current.reject(parsed.error)
      else current.resolve(parsed.data)
    }
  })
  child.stderr.on('data', chunk => {
    state.stderr = (state.stderr + chunk).slice(-8192)
  })
  child.stdin.on('error', error =>
    failActive(new Error(`写入原生窗口检查管道失败：${error.message}`)),
  )
  child.once('error', error => {
    state.exited = true
    failActive(new Error(`无法启动原生窗口检查进程：${error.message}`))
  })
  child.once('exit', (code, signal) => {
    state.exited = true
    const detail = state.stderr.trim()
    const summary = detail ? `${code ?? signal}（${detail}）` : String(code ?? signal)
    failActive(new Error(`原生窗口检查进程提前退出：${summary}`))
  })
  return { state, failActive }
}

/** 启动并复用单个常驻 PowerShell 检查进程，避免重复触发 csc.exe 编译；调用方负责 dispose()。 */
export async function createNativeInspector(workDir, cornerInsetDip) {
  const scriptPath = join(workDir, 'shape-audit.ps1')
  // PowerShell 5.1 仅在存在 UTF-8 BOM 时按 UTF-8 解析 .ps1 脚本中的中文字符。
  await writeFile(scriptPath, `\uFEFF${buildShapeAuditScript(cornerInsetDip)}`, 'utf8')
  const args = ['-NoProfile', '-NonInteractive', '-NoLogo', '-ExecutionPolicy', 'Bypass', '-File']
  const child = spawn('powershell.exe', [...args, scriptPath], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const { state, failActive } = attachInspectorTransport(child)
  const send = payload => {
    if (state.closedError !== null) return Promise.reject(state.closedError)
    if (state.pending !== null) return Promise.reject(new Error('原生窗口检查请求不能并发执行'))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (state.pending === null) return
        state.pending = null
        child.kill()
        reject(
          new Error(`原生窗口检查超时（${INSPECTOR_REQUEST_TIMEOUT_MS}ms）：${payload.action}`),
        )
      }, INSPECTOR_REQUEST_TIMEOUT_MS)
      state.pending = { resolve, reject, timer }
      child.stdin.write(`${JSON.stringify(payload)}\n`)
    })
  }
  return {
    inspect: (hwnd, logicalWidth) => send({ action: 'inspect', hwnd, logicalWidth }),
    probeCaptionMove: (hwnd, logicalWidth) =>
      send({ action: 'probeCaptionMove', hwnd, logicalWidth }),
    dragCaption: (hwnd, logicalWidth) => send({ action: 'dragCaption', hwnd, logicalWidth }),
    capture: ({ hwnd, radius, output }) => send({ action: 'capture', hwnd, radius, output }),
    dispose: async () => {
      failActive(new Error('原生窗口检查进程已释放'))
      await stopInspectorProcess(child, () => state.exited)
    },
  }
}
