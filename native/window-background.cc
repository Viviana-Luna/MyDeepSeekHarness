/**
 * Windows 11 原生矢量圆角背景裁剪与无边框 8 向缩放子类化模块（运行在 Electron 主进程）：
 * - 背景裁剪：借助 WinRT DirectComposition 与 Chromium 共用同一 HWND，
 *   以 HostBackdropBrush + RoundedRectangleGeometry 实现抗锯齿 26 DIP 圆角透明合成；
 * - 缩放与贴边：通过父 HWND 与 Chrome_RenderWidgetHostHWND 双层子类化接管 3 DIP 窄直边 / 5 DIP 圆弧缩放命中、
 *   DWM 伪标题按钮回收、最大化工作区裁剪（含自动隐藏任务栏让边）与 Aero Snap 原生样式同步。
 *
 * 拥有并负责释放的资源：
 * - 每个窗口对应的 DirectComposition 视觉对象（Compositor / DesktopWindowTarget / SpriteVisual / Geometry）；
 * - 每个窗口及子渲染 HWND 的 Win32 子类化钩子与原始样式位；
 * - 线程级 DispatcherQueueController；
 * 以上资源分别由 dispose / disposeResize、WM_NCDESTROY 与 napi_add_env_cleanup_hook 确定性释放。
 */
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#define UNICODE
#define _UNICODE
#include <windows.h>
#include <windowsx.h>
#include <commctrl.h>
#include <dwmapi.h>
#include <shellapi.h>
#include <DispatcherQueue.h>
#include <windows.ui.composition.interop.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.System.h>
#include <winrt/Windows.UI.Composition.h>
#include <winrt/Windows.UI.Composition.Desktop.h>
#include <node_api.h>
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cwchar>
#include <map>
#include <memory>
#include <set>
#include <stdexcept>
#include <string>
#include <utility>

#ifndef DWMWA_USE_HOSTBACKDROPBRUSH
#define DWMWA_USE_HOSTBACKDROPBRUSH 17
#endif
#ifndef DWMWA_WINDOW_CORNER_PREFERENCE
#define DWMWA_WINDOW_CORNER_PREFERENCE 33
#endif
#ifndef DWMWA_BORDER_COLOR
#define DWMWA_BORDER_COLOR 34
#endif
#ifndef DWMWA_SYSTEMBACKDROP_TYPE
#define DWMWA_SYSTEMBACKDROP_TYPE 38
#endif
#ifndef DWMSBT_NONE
#define DWMSBT_NONE 1
#endif
#ifndef DWMWA_COLOR_NONE
#define DWMWA_COLOR_NONE 0xFFFFFFFEu
#endif
#ifndef DWMWA_COLOR_DEFAULT
#define DWMWA_COLOR_DEFAULT 0xFFFFFFFFu
#endif

namespace {

using winrt::Windows::System::DispatcherQueue;
using winrt::Windows::System::DispatcherQueueController;
using winrt::Windows::UI::Composition::Compositor;
using winrt::Windows::UI::Composition::CompositionRoundedRectangleGeometry;
using winrt::Windows::UI::Composition::SpriteVisual;
using winrt::Windows::UI::Composition::Desktop::DesktopWindowTarget;

constexpr int kDwmCornerDefault = 0;
constexpr int kDwmCornerDoNotRound = 1;
constexpr UINT_PTR kResizeSubclassId = 1;
// 启用 Windows 11 Aero Snap（拖顶最大化、分屏贴边、Win+方向键）与无厚边框窗口光标修正所需样式位。
constexpr LONG_PTR kNativeSnapStyleMask = WS_THICKFRAME | WS_CAPTION | WS_SYSMENU;

// ============================================================================
// 动态 Node-API 宿主函数表（不静态链接 node.lib，兼容任意 Electron 可执行文件名）
// ============================================================================

struct HostNapiTable {
  decltype(&napi_get_cb_info) get_cb_info = nullptr;
  decltype(&napi_get_buffer_info) get_buffer_info = nullptr;
  decltype(&napi_get_value_double) get_value_double = nullptr;
  decltype(&napi_get_value_bool) get_value_bool = nullptr;
  decltype(&napi_typeof) typeof_value = nullptr;
  decltype(&napi_get_named_property) get_named_property = nullptr;
  decltype(&napi_create_object) create_object = nullptr;
  decltype(&napi_create_double) create_double = nullptr;
  decltype(&napi_create_uint32) create_uint32 = nullptr;
  decltype(&napi_set_named_property) set_named_property = nullptr;
  decltype(&napi_get_undefined) get_undefined = nullptr;
  decltype(&napi_throw_error) throw_error = nullptr;
  decltype(&napi_create_function) create_function = nullptr;
  decltype(&napi_add_env_cleanup_hook) add_env_cleanup_hook = nullptr;
  bool ready = false;
};

HostNapiTable gNapi{};

template <typename FnPtr>
bool resolveHostSymbol(HMODULE hostModule, const char* symbolName, FnPtr* destination) noexcept {
  FARPROC address = GetProcAddress(hostModule, symbolName);
  if (address == nullptr) return false;
  *destination = reinterpret_cast<FnPtr>(address);
  return true;
}

bool initializeHostNapiTable() noexcept {
  if (gNapi.ready) return true;
  HMODULE hostModule = GetModuleHandleW(nullptr);
  if (hostModule == nullptr) return false;
  const bool loaded =
      resolveHostSymbol(hostModule, "napi_get_cb_info", &gNapi.get_cb_info) &&
      resolveHostSymbol(hostModule, "napi_get_buffer_info", &gNapi.get_buffer_info) &&
      resolveHostSymbol(hostModule, "napi_get_value_double", &gNapi.get_value_double) &&
      resolveHostSymbol(hostModule, "napi_get_value_bool", &gNapi.get_value_bool) &&
      resolveHostSymbol(hostModule, "napi_typeof", &gNapi.typeof_value) &&
      resolveHostSymbol(hostModule, "napi_get_named_property", &gNapi.get_named_property) &&
      resolveHostSymbol(hostModule, "napi_create_object", &gNapi.create_object) &&
      resolveHostSymbol(hostModule, "napi_create_double", &gNapi.create_double) &&
      resolveHostSymbol(hostModule, "napi_create_uint32", &gNapi.create_uint32) &&
      resolveHostSymbol(hostModule, "napi_set_named_property", &gNapi.set_named_property) &&
      resolveHostSymbol(hostModule, "napi_get_undefined", &gNapi.get_undefined) &&
      resolveHostSymbol(hostModule, "napi_throw_error", &gNapi.throw_error) &&
      resolveHostSymbol(hostModule, "napi_create_function", &gNapi.create_function) &&
      resolveHostSymbol(hostModule, "napi_add_env_cleanup_hook", &gNapi.add_env_cleanup_hook);
  gNapi.ready = loaded;
  return loaded;
}

// ============================================================================
// 资源会话与全局注册表（RAII 确定性释放）
// ============================================================================

struct BackdropSession {
  Compositor compositor{nullptr};
  DesktopWindowTarget target{nullptr};
  SpriteVisual sprite{nullptr};
  CompositionRoundedRectangleGeometry geometry{nullptr};

  ~BackdropSession() noexcept {
    // 严格按 DirectComposition 依赖倒序显式 Close()，防止旧 DesktopWindowTarget 占用 HWND 导致重建失败。
    try {
      if (target) {
        target.Root(nullptr);
        target.Close();
      }
    } catch (...) {
    }
    try {
      if (sprite) sprite.Close();
    } catch (...) {
    }
    try {
      if (geometry) geometry.Close();
    } catch (...) {
    }
    try {
      if (compositor) compositor.Close();
    } catch (...) {
    }
    target = nullptr;
    sprite = nullptr;
    geometry = nullptr;
    compositor = nullptr;
  }
};

struct AddonState;

struct ResizeSession {
  AddonState* owner;
  HWND window;
  double radius;
  double logicalWidth;
  double scale;
  bool enabled;
  bool snappable;
  bool snapStyleManaged;
  LONG_PTR originalSnapStyleBits;
  std::set<HWND> children;

  ResizeSession(AddonState* ownerPtr,
                HWND targetHwnd,
                double radiusDip,
                double widthDip,
                double dpiScale,
                bool resizeEnabled,
                bool snapEnabled)
      : owner(ownerPtr),
        window(targetHwnd),
        radius(radiusDip),
        logicalWidth(widthDip),
        scale(dpiScale),
        enabled(resizeEnabled),
        snappable(snapEnabled),
        snapStyleManaged(false),
        originalSnapStyleBits(0) {}

  ~ResizeSession() noexcept;
};

struct AddonState {
  std::map<HWND, std::unique_ptr<BackdropSession>> backdrops;
  std::map<HWND, std::unique_ptr<ResizeSession>> resizeSessions;
  DispatcherQueueController queueController{nullptr};

  ~AddonState() noexcept {
    resizeSessions.clear();
    backdrops.clear();
    try {
      if (queueController) queueController.ShutdownQueueAsync();
    } catch (...) {
    }
    queueController = nullptr;
  }
};

LRESULT CALLBACK resizeProcedure(
    HWND window, UINT message, WPARAM wParam, LPARAM lParam, UINT_PTR id, DWORD_PTR data) noexcept;
LRESULT CALLBACK resizeChildProcedure(
    HWND child, UINT message, WPARAM wParam, LPARAM lParam, UINT_PTR id, DWORD_PTR data) noexcept;

// ============================================================================
// DWM 外观属性与 Aero Snap 窗口样式同步
// ============================================================================

void suppressDwmDefaultRounding(HWND window) noexcept {
  int preference = kDwmCornerDoNotRound;
  // 关闭系统默认 8 DIP 窗口圆角与 1px 系统描边，避免与 26 DIP 矢量圆弧叠加出方角重影。
  DwmSetWindowAttribute(window, DWMWA_WINDOW_CORNER_PREFERENCE, &preference, sizeof(preference));
  COLORREF borderNone = DWMWA_COLOR_NONE;
  DwmSetWindowAttribute(window, DWMWA_BORDER_COLOR, &borderNone, sizeof(borderNone));
}

void restoreDwmDefaultRoundingIfUnused(const AddonState& state, HWND window) noexcept {
  if (state.backdrops.contains(window) || state.resizeSessions.contains(window) ||
      IsWindow(window) == FALSE) {
    return;
  }
  int preference = kDwmCornerDefault;
  DwmSetWindowAttribute(window, DWMWA_WINDOW_CORNER_PREFERENCE, &preference, sizeof(preference));
  COLORREF borderDefault = DWMWA_COLOR_DEFAULT;
  DwmSetWindowAttribute(window, DWMWA_BORDER_COLOR, &borderDefault, sizeof(borderDefault));
}

void resetDwmBackdropAttributes(const AddonState& state, HWND window) noexcept {
  if (IsWindow(window) != FALSE) {
    BOOL disableHostBackdrop = FALSE;
    DwmSetWindowAttribute(
        window, DWMWA_USE_HOSTBACKDROPBRUSH, &disableHostBackdrop, sizeof(disableHostBackdrop));
    MARGINS zeroMargins{0, 0, 0, 0};
    DwmExtendFrameIntoClientArea(window, &zeroMargins);
  }
  restoreDwmDefaultRoundingIfUnused(state, window);
}

void applyDwmHostBackdropAttributes(HWND window) {
  suppressDwmDefaultRounding(window);
  BOOL enableHostBackdrop = TRUE;
  winrt::check_hresult(DwmSetWindowAttribute(
      window, DWMWA_USE_HOSTBACKDROPBRUSH, &enableHostBackdrop, sizeof(enableHostBackdrop)));
  int backdropNone = DWMSBT_NONE;
  // 关闭整窗级系统材质，避免其不受自定义 26 DIP 矢量裁剪约束；旧版系统不支持该属性时忽略 E_INVALIDARG。
  HRESULT backdropHr =
      DwmSetWindowAttribute(window, DWMWA_SYSTEMBACKDROP_TYPE, &backdropNone, sizeof(backdropNone));
  if (FAILED(backdropHr) && backdropHr != E_INVALIDARG) {
    winrt::check_hresult(backdropHr);
  }
  MARGINS sheetOfGlass{-1, -1, -1, -1};
  winrt::check_hresult(DwmExtendFrameIntoClientArea(window, &sheetOfGlass));
}

void syncNativeSnapStyle(ResizeSession& session, bool snappable) noexcept {
  session.snappable = snappable;
  if (IsWindow(session.window) == FALSE) return;
  LONG_PTR currentStyle = GetWindowLongPtrW(session.window, GWL_STYLE);
  if (!session.snapStyleManaged) {
    session.originalSnapStyleBits = currentStyle & kNativeSnapStyleMask;
    session.snapStyleManaged = true;
  }
  LONG_PTR desiredBits = snappable ? kNativeSnapStyleMask : session.originalSnapStyleBits;
  LONG_PTR nextStyle = (currentStyle & ~kNativeSnapStyleMask) | desiredBits;
  if (nextStyle == currentStyle) return;
  SetWindowLongPtrW(session.window, GWL_STYLE, nextStyle);
  // 通知窗口管理器重算非客户区（由 WM_NCCALCSIZE 去除系统厚边框）而不改变窗口位置、尺寸或激活态。
  SetWindowPos(session.window,
               nullptr,
               0,
               0,
               0,
               0,
               SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOOWNERZORDER | SWP_NOACTIVATE |
                   SWP_FRAMECHANGED);
}

void adjustMaximizedWorkArea(HWND window, RECT& proposedRect) noexcept {
  // 跨显示器最大化触发 WM_NCCALCSIZE 时窗口坐标尚未提交，优先按拟议矩形解析目标显示器。
  HMONITOR monitor = (IsRectEmpty(&proposedRect) == FALSE)
                         ? MonitorFromRect(&proposedRect, MONITOR_DEFAULTTONEAREST)
                         : nullptr;
  if (monitor == nullptr) monitor = MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST);
  MONITORINFO monitorInfo{};
  monitorInfo.cbSize = sizeof(monitorInfo);
  if (monitor == nullptr || GetMonitorInfoW(monitor, &monitorInfo) == FALSE) return;
  proposedRect = monitorInfo.rcWork;

  // 自动隐藏任务栏与整屏重合时，为任务栏所在边让出 1px，避免最大化窗口挡住自动呼出边缘。
  APPBARDATA stateQuery{};
  stateQuery.cbSize = sizeof(stateQuery);
  if ((SHAppBarMessage(ABM_GETSTATE, &stateQuery) & ABS_AUTOHIDE) == 0) return;

  APPBARDATA posQuery{};
  posQuery.cbSize = sizeof(posQuery);
  if (SHAppBarMessage(ABM_GETTASKBARPOS, &posQuery) == 0) return;
  if (MonitorFromRect(&posQuery.rc, MONITOR_DEFAULTTONEAREST) != monitor) return;

  if (posQuery.uEdge == ABE_BOTTOM && monitorInfo.rcWork.bottom == monitorInfo.rcMonitor.bottom) {
    proposedRect.bottom -= 1;
  } else if (posQuery.uEdge == ABE_TOP && monitorInfo.rcWork.top == monitorInfo.rcMonitor.top) {
    proposedRect.top += 1;
  } else if (posQuery.uEdge == ABE_LEFT && monitorInfo.rcWork.left == monitorInfo.rcMonitor.left) {
    proposedRect.left += 1;
  } else if (posQuery.uEdge == ABE_RIGHT &&
             monitorInfo.rcWork.right == monitorInfo.rcMonitor.right) {
    proposedRect.right -= 1;
  }
}

// ============================================================================
// 8 向圆角边缘缩放命中、光标修正与父子 HWND 子类化
// ============================================================================

bool attachChromiumChild(HWND child, ResizeSession& session) noexcept {
  wchar_t className[64]{};
  DWORD ownerPid = 0;
  DWORD ownerTid = GetWindowThreadProcessId(child, &ownerPid);
  if (ownerPid != GetCurrentProcessId() || ownerTid != GetCurrentThreadId() ||
      IsChild(session.window, child) == FALSE ||
      GetClassNameW(child, className, 64) == 0 ||
      wcscmp(className, L"Chrome_RenderWidgetHostHWND") != 0) {
    return true;
  }
  try {
    auto [iter, inserted] = session.children.insert(child);
    if (inserted && SetWindowSubclass(child,
                                      resizeChildProcedure,
                                      kResizeSubclassId,
                                      reinterpret_cast<DWORD_PTR>(&session)) == FALSE) {
      session.children.erase(iter);
      return false;
    }
    return true;
  } catch (...) {
    return false;
  }
}

bool attachAllChromiumChildren(ResizeSession& session) noexcept {
  struct ScanContext {
    ResizeSession* session;
    bool allAttached;
  };
  ScanContext ctx{&session, true};
  EnumChildWindows(
      session.window,
      [](HWND child, LPARAM data) -> BOOL {
        auto* scan = reinterpret_cast<ScanContext*>(data);
        scan->allAttached = attachChromiumChild(child, *scan->session);
        return scan->allAttached ? TRUE : FALSE;
      },
      reinterpret_cast<LPARAM>(&ctx));
  return ctx.allAttached;
}

LRESULT resolveCornerHitCode(bool isTop, bool isLeft) noexcept {
  if (isTop) return isLeft ? HTTOPLEFT : HTTOPRIGHT;
  return isLeft ? HTBOTTOMLEFT : HTBOTTOMRIGHT;
}

LRESULT computeResizeHitTest(HWND window, LPARAM screenPos, const ResizeSession& session) noexcept {
  if (!session.enabled || session.radius == 0.0 || IsZoomed(window) != FALSE ||
      IsIconic(window) != FALSE) {
    return HTNOWHERE;
  }
  RECT bounds{};
  if (GetWindowRect(window, &bounds) == FALSE) return HTNOWHERE;

  const double width = static_cast<double>(bounds.right - bounds.left);
  const double height = static_cast<double>(bounds.bottom - bounds.top);
  const double x = static_cast<double>(GET_X_LPARAM(screenPos) - bounds.left) + 0.5;
  const double y = static_cast<double>(GET_Y_LPARAM(screenPos) - bounds.top) + 0.5;
  if (x < 0.0 || y < 0.0 || x >= width || y >= height) return HTNOWHERE;

  // 使用同步维护的缩放比例，防止拖拽缩放瞬间物理像素宽度与滞后 logicalWidth 错配。
  double scale = session.scale;
  // 直边采用 3 DIP 窄缩放带保留 5 DIP 外缘画布留白用于拖窗；26 DIP 圆角使用 5 DIP 圆弧带，不侵占内部浮岛。
  double edge = 3.0 * scale;
  const double cornerBand = 5.0 * scale;
  const double radiusPx = session.radius * scale;
  const double cornerSpan = std::max(radiusPx, 26.0 * scale);

  const bool inCornerX = x < radiusPx || x >= width - radiusPx;
  const bool inCornerY = y < radiusPx || y >= height - radiusPx;
  if (inCornerX && inCornerY) {
    const bool isLeft = x < radiusPx;
    const bool isTop = y < radiusPx;
    const double dx = x - (isLeft ? radiusPx : width - radiusPx);
    const double dy = y - (isTop ? radiusPx : height - radiusPx);
    const double arcDistance = radiusPx - std::hypot(dx, dy);
    if (arcDistance >= -scale && arcDistance <= cornerBand) {
      return resolveCornerHitCode(isTop, isLeft);
    }
    return HTNOWHERE;
  }

  const bool nearLeft = x < cornerSpan;
  const bool nearRight = x >= width - cornerSpan;
  const bool nearTop = y < cornerSpan;
  const bool nearBottom = y >= height - cornerSpan;
  const bool onStraightEdge =
      x < edge || x >= width - edge || y < edge || y >= height - edge;
  if ((nearLeft || nearRight) && (nearTop || nearBottom) && onStraightEdge) {
    return resolveCornerHitCode(nearTop, nearLeft);
  }
  if (x < edge) return HTLEFT;
  if (x >= width - edge) return HTRIGHT;
  if (y < edge) return HTTOP;
  if (y >= height - edge) return HTBOTTOM;
  return HTNOWHERE;
}

bool applyResizeCursor(const ResizeSession& session) noexcept {
  if (!session.enabled || session.radius == 0.0 || IsZoomed(session.window) != FALSE) {
    return false;
  }
  POINT cursorPos{};
  if (GetCursorPos(&cursorPos) == FALSE) return false;
  const LRESULT hit =
      computeResizeHitTest(session.window, MAKELPARAM(cursorPos.x, cursorPos.y), session);
  LPCWSTR cursorId = nullptr;
  // 子渲染 HWND 投递的 WM_SETCURSOR 仍可能标为 HTCLIENT，统一按真实屏幕坐标决定系统缩放光标。
  switch (hit) {
    case HTLEFT:
    case HTRIGHT:
      cursorId = IDC_SIZEWE;
      break;
    case HTTOP:
    case HTBOTTOM:
      cursorId = IDC_SIZENS;
      break;
    case HTTOPLEFT:
    case HTBOTTOMRIGHT:
      cursorId = IDC_SIZENWSE;
      break;
    case HTTOPRIGHT:
    case HTBOTTOMLEFT:
      cursorId = IDC_SIZENESW;
      break;
    default:
      break;
  }
  if (cursorId == nullptr) return false;
  SetCursor(LoadCursorW(nullptr, cursorId));
  return true;
}

bool isPhantomNonClientCaptionHit(LRESULT hit) noexcept {
  return hit == HTMINBUTTON || hit == HTMAXBUTTON || hit == HTCLOSE || hit == HTHELP ||
         hit == HTSYSMENU || hit == HTBORDER;
}

bool isTopResizeHit(LRESULT hit) noexcept {
  return hit == HTTOP || hit == HTTOPLEFT || hit == HTTOPRIGHT;
}

LRESULT resolveSubclassHitTest(
    HWND target, WPARAM wParam, LPARAM lParam, const ResizeSession& session) noexcept {
  LRESULT hit = computeResizeHitTest(session.window, lParam, session);
  if (hit != HTNOWHERE) return hit;

  hit = DefSubclassProc(target, WM_NCHITTEST, wParam, lParam);
  if (isPhantomNonClientCaptionHit(hit)) {
    // 启用 WS_CAPTION | WS_SYSMENU + DwmExtendFrameIntoClientArea 后，DWM 会对右上角隐形系统按钮与左上角
    // 系统菜单返回伪非客户区命中；真实 HTML 按钮已由子窗口以 HTCLIENT 截留，其余位置归还给 HTCAPTION。
    return (session.snappable && IsIconic(session.window) == FALSE) ? HTCAPTION : HTCLIENT;
  }
  if (hit >= HTLEFT && hit <= HTBOTTOMRIGHT) {
    if (IsZoomed(session.window) != FALSE) {
      // 最大化态关闭边缘缩放，但保留顶边 HTCAPTION 以支持 Windows 向下拖出还原。
      return (session.snappable && isTopResizeHit(hit)) ? HTCAPTION : HTCLIENT;
    }
    if (!session.enabled || session.radius == 0.0 || IsIconic(session.window) != FALSE) {
      return HTCLIENT;
    }
    // 已越过自定义 3 DIP 窄缩放带，将 Electron 内置 3..5 DIP 缩放区归还给 HTCAPTION 供外缘拖窗。
    return HTCAPTION;
  }
  return hit;
}

LRESULT CALLBACK resizeChildProcedure(
    HWND child, UINT message, WPARAM wParam, LPARAM lParam, UINT_PTR id, DWORD_PTR data) noexcept {
  auto* session = reinterpret_cast<ResizeSession*>(data);
  if (message == WM_NCDESTROY) {
    RemoveWindowSubclass(child, resizeChildProcedure, id);
    session->children.erase(child);
    return DefSubclassProc(child, message, wParam, lParam);
  }
  // Chromium 子窗口会绕过父 HWND 命中链；缩放区与标题栏拖动区统一返还 HTTRANSPARENT 交给顶层父窗口。
  if (message == WM_NCHITTEST) {
    if (computeResizeHitTest(session->window, lParam, *session) != HTNOWHERE) {
      return HTTRANSPARENT;
    }
    const LRESULT hit = resolveSubclassHitTest(child, wParam, lParam, *session);
    if (hit == HTCAPTION) return HTTRANSPARENT;
    return hit;
  }
  if (message == WM_SETCURSOR) {
    if (applyResizeCursor(*session)) return TRUE;
    // 无厚边框窗口在 3..5 DIP 拖拽缝隙中可能被内置逻辑误设成 IDC_NO；HTCAPTION 统一兜底为标准箭头。
    if (LOWORD(lParam) == HTCAPTION) {
      SetCursor(LoadCursorW(nullptr, IDC_ARROW));
      return TRUE;
    }
  }
  // 严格放行 HTCAPTION 的 WM_NCMOUSEMOVE 给 DefSubclassProc，防止截断 Chromium 标题栏延迟拖拽状态机。
  if ((message == WM_MOUSEMOVE || message == WM_NCMOUSEMOVE) && GetCapture() == nullptr &&
      (message != WM_NCMOUSEMOVE || wParam != HTCAPTION)) {
    if (applyResizeCursor(*session)) return 0;
  }
  return DefSubclassProc(child, message, wParam, lParam);
}

LRESULT CALLBACK resizeProcedure(
    HWND window, UINT message, WPARAM wParam, LPARAM lParam, UINT_PTR id, DWORD_PTR data) noexcept {
  auto* session = reinterpret_cast<ResizeSession*>(data);
  if (message == WM_NCDESTROY) {
    AddonState* owner = session->owner;
    // 窗口进入最终销毁阶段，禁止析构再次回写窗口样式或触发 SWP_FRAMECHANGED。
    session->snapStyleManaged = false;
    RemoveWindowSubclass(window, resizeProcedure, id);
    owner->resizeSessions.erase(window);
    owner->backdrops.erase(window);
    return DefSubclassProc(window, message, wParam, lParam);
  }
  if (message == WM_NCCALCSIZE) {
    const LONG_PTR style = GetWindowLongPtrW(window, GWL_STYLE);
    if ((style & (WS_THICKFRAME | WS_CAPTION)) != 0) {
      // 保留原生样式以启用 Aero Snap，同时令客户区铺满整窗；最大化时收边到监视器工作区防止 8px 溢出。
      if (wParam != FALSE && lParam != 0) {
        auto* params = reinterpret_cast<NCCALCSIZE_PARAMS*>(lParam);
        if (IsZoomed(window) != FALSE) adjustMaximizedWorkArea(window, params->rgrc[0]);
      } else if (wParam == FALSE && lParam != 0) {
        auto* rect = reinterpret_cast<RECT*>(lParam);
        if (IsZoomed(window) != FALSE) adjustMaximizedWorkArea(window, *rect);
      }
      return 0;
    }
  }
  if (message == WM_PARENTNOTIFY && LOWORD(wParam) == WM_CREATE) {
    attachChromiumChild(reinterpret_cast<HWND>(lParam), *session);
  }
  // Chromium 渲染子窗口带 WS_EX_NOPARENTNOTIFY 且在最小化还原后会重建，需在显隐与命中时补挂子类化。
  if ((message == WM_SIZE && wParam != SIZE_MINIMIZED) ||
      (message == WM_SHOWWINDOW && wParam != FALSE)) {
    attachAllChromiumChildren(*session);
  }
  if (message == WM_NCHITTEST) {
    if (session->children.empty()) attachAllChromiumChildren(*session);
    return resolveSubclassHitTest(window, wParam, lParam, *session);
  }
  if (message == WM_SETCURSOR) {
    if (applyResizeCursor(*session)) return TRUE;
    if (LOWORD(lParam) == HTCAPTION) {
      SetCursor(LoadCursorW(nullptr, IDC_ARROW));
      return TRUE;
    }
  }
  // 仅在非标题栏拖拽命中区维护缩放光标；HTCAPTION 的 WM_NCMOUSEMOVE 必须透传给 Chromium 触发 SC_MOVE。
  if ((message == WM_MOUSEMOVE || message == WM_NCMOUSEMOVE) && GetCapture() == nullptr &&
      (message != WM_NCMOUSEMOVE || wParam != HTCAPTION)) {
    if (applyResizeCursor(*session)) return 0;
  }
  return DefSubclassProc(window, message, wParam, lParam);
}

ResizeSession::~ResizeSession() noexcept {
  if (snapStyleManaged && IsWindow(window) != FALSE) {
    const LONG_PTR currentStyle = GetWindowLongPtrW(window, GWL_STYLE);
    const LONG_PTR restoredStyle = (currentStyle & ~kNativeSnapStyleMask) | originalSnapStyleBits;
    if (restoredStyle != currentStyle) {
      SetWindowLongPtrW(window, GWL_STYLE, restoredStyle);
      SetWindowPos(window,
                   nullptr,
                   0,
                   0,
                   0,
                   0,
                   SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOOWNERZORDER | SWP_NOACTIVATE |
                       SWP_FRAMECHANGED);
    }
  }
  for (HWND childHwnd : children) {
    RemoveWindowSubclass(childHwnd, resizeChildProcedure, kResizeSubclassId);
  }
  RemoveWindowSubclass(window, resizeProcedure, kResizeSubclassId);
}

// ============================================================================
// N-API 参数解析与导出函数实现
// ============================================================================

AddonState* extractAddonArgs(
    napi_env env, napi_callback_info info, size_t expectedCount, napi_value* outValues) {
  size_t actualCount = expectedCount;
  void* rawData = nullptr;
  if (gNapi.get_cb_info(env, info, &actualCount, outValues, nullptr, &rawData) != napi_ok ||
      actualCount != expectedCount || rawData == nullptr) {
    throw std::runtime_error("原生背景参数不正确");
  }
  return static_cast<AddonState*>(rawData);
}

HWND parseWindowHandle(napi_env env, napi_value value) {
  void* bufferBytes = nullptr;
  size_t byteLen = 0;
  if (gNapi.get_buffer_info(env, value, &bufferBytes, &byteLen) != napi_ok ||
      byteLen != sizeof(HWND) || bufferBytes == nullptr) {
    throw std::runtime_error("窗口句柄格式不正确");
  }
  return *static_cast<HWND*>(bufferBytes);
}

void assertCurrentThreadOwnsWindow(HWND window) {
  DWORD ownerPid = 0;
  const DWORD ownerTid = GetWindowThreadProcessId(window, &ownerPid);
  if (IsWindow(window) == FALSE || ownerPid != GetCurrentProcessId() ||
      ownerTid != GetCurrentThreadId()) {
    throw std::runtime_error("窗口不属于当前主进程线程");
  }
}

napi_value makeUndefined(napi_env env) noexcept {
  napi_value result = nullptr;
  gNapi.get_undefined(env, &result);
  return result;
}

napi_value throwJsError(napi_env env, const std::string& message) noexcept {
  gNapi.throw_error(env, nullptr, message.c_str());
  return nullptr;
}

void validateRadiusAndWidth(
    napi_env env, napi_value radiusArg, napi_value widthArg, const char* errMsg, double& outRadius,
    double& outWidth) {
  double r = 0.0;
  double w = 0.0;
  if (gNapi.get_value_double(env, radiusArg, &r) != napi_ok ||
      gNapi.get_value_double(env, widthArg, &w) != napi_ok ||
      !std::isfinite(r) || r < 0.0 || r > 64.0 ||
      !std::isfinite(w) || w <= 0.0 || w > 100000.0) {
    throw std::runtime_error(errMsg);
  }
  outRadius = r;
  outWidth = w;
}

void parseResizeCapabilities(
    napi_env env, napi_value modeArg, HWND window, bool& outEnabled, bool& outSnappable) {
  napi_valuetype valueType = napi_undefined;
  if (gNapi.typeof_value(env, modeArg, &valueType) != napi_ok) {
    throw std::runtime_error("窗口缩放参数无效");
  }
  if (valueType == napi_boolean) {
    if (gNapi.get_value_bool(env, modeArg, &outEnabled) != napi_ok) {
      throw std::runtime_error("窗口缩放参数无效");
    }
    outSnappable = outEnabled || (IsZoomed(window) != FALSE);
    return;
  }
  if (valueType == napi_object) {
    napi_value resizeProp = nullptr;
    napi_value snapProp = nullptr;
    if (gNapi.get_named_property(env, modeArg, "resize", &resizeProp) != napi_ok ||
        gNapi.get_named_property(env, modeArg, "snap", &snapProp) != napi_ok ||
        gNapi.get_value_bool(env, resizeProp, &outEnabled) != napi_ok ||
        gNapi.get_value_bool(env, snapProp, &outSnappable) != napi_ok) {
      throw std::runtime_error("窗口缩放参数无效");
    }
    return;
  }
  throw std::runtime_error("窗口缩放参数无效");
}

double computeEffectiveScale(HWND window, double logicalWidth) noexcept {
  RECT clientRect{};
  if (GetClientRect(window, &clientRect) != FALSE && clientRect.right > clientRect.left) {
    const double physicalWidth = static_cast<double>(clientRect.right - clientRect.left);
    return std::clamp(physicalWidth / logicalWidth, 0.5, 4.0);
  }
  return std::clamp(static_cast<double>(GetDpiForWindow(window)) / 96.0, 0.5, 4.0);
}

BackdropSession& ensureBackdropSession(AddonState& state, HWND window) {
  auto existing = state.backdrops.find(window);
  if (existing != state.backdrops.end()) return *existing->second;

  if (!DispatcherQueue::GetForCurrentThread()) {
    DispatcherQueueOptions queueOpts{
        sizeof(DispatcherQueueOptions), DQTYPE_THREAD_CURRENT, DQTAT_COM_NONE};
    winrt::check_hresult(CreateDispatcherQueueController(
        queueOpts,
        reinterpret_cast<ABI::Windows::System::IDispatcherQueueController**>(
            winrt::put_abi(state.queueController))));
  }
  auto session = std::make_unique<BackdropSession>();
  session->compositor = Compositor();
  auto desktopInterop =
      session->compositor
          .as<ABI::Windows::UI::Composition::Desktop::ICompositorDesktopInterop>();
  // 与 Chromium 共享同一 HWND，底层视觉层仅负责 26 DIP 抗锯齿圆角裁剪与后景透明合成。
  winrt::check_hresult(desktopInterop->CreateDesktopWindowTarget(
      window,
      false,
      reinterpret_cast<ABI::Windows::UI::Composition::Desktop::IDesktopWindowTarget**>(
          winrt::put_abi(session->target))));
  session->sprite = session->compositor.CreateSpriteVisual();
  session->geometry = session->compositor.CreateRoundedRectangleGeometry();
  session->sprite.Clip(session->compositor.CreateGeometricClip(session->geometry));
  session->sprite.Brush(session->compositor.CreateHostBackdropBrush());
  session->target.Root(session->sprite);
  auto [inserted, ok] = state.backdrops.emplace(window, std::move(session));
  (void)ok;
  return *inserted->second;
}

napi_value buildGeometryResult(napi_env env, double width, double height, double radius) {
  napi_value obj = nullptr;
  if (gNapi.create_object(env, &obj) != napi_ok) {
    throw std::runtime_error("无法描述原生窗口几何");
  }
  const std::pair<const char*, double> fields[] = {
      {"width", width},
      {"height", height},
      {"radius", radius},
  };
  for (const auto& [fieldName, fieldVal] : fields) {
    napi_value num = nullptr;
    if (gNapi.create_double(env, fieldVal, &num) != napi_ok ||
        gNapi.set_named_property(env, obj, fieldName, num) != napi_ok) {
      throw std::runtime_error("无法描述原生窗口几何");
    }
  }
  return obj;
}

napi_value exportUpdateBackdrop(napi_env env, napi_callback_info info) {
  AddonState* state = nullptr;
  HWND window = nullptr;
  bool mutatingVisual = false;
  try {
    napi_value argv[3]{};
    state = extractAddonArgs(env, info, 3, argv);
    window = parseWindowHandle(env, argv[0]);
    assertCurrentThreadOwnsWindow(window);

    double radius = 0.0;
    double logicalWidth = 0.0;
    validateRadiusAndWidth(env, argv[1], argv[2], "窗口圆角或尺寸无效", radius, logicalWidth);

    RECT clientBounds{};
    if (GetClientRect(window, &clientBounds) == FALSE) {
      throw std::runtime_error("无法读取原生窗口尺寸");
    }
    if (clientBounds.right <= clientBounds.left || clientBounds.bottom <= clientBounds.top) {
      return makeUndefined(env);
    }

    mutatingVisual = true;
    BackdropSession& session = ensureBackdropSession(*state, window);
    const float pixelWidth = static_cast<float>(clientBounds.right - clientBounds.left);
    const float pixelHeight = static_cast<float>(clientBounds.bottom - clientBounds.top);
    // 按物理像素与逻辑 DIP 实时比例换算圆角，兼容分数缩放与跨屏 DPI 切换。
    const float cornerPx = static_cast<float>(radius * static_cast<double>(pixelWidth) / logicalWidth);
    session.sprite.Size({pixelWidth, pixelHeight});
    session.geometry.Size({pixelWidth, pixelHeight});
    session.geometry.CornerRadius({cornerPx, cornerPx});
    applyDwmHostBackdropAttributes(window);
    return buildGeometryResult(env,
                               static_cast<double>(pixelWidth),
                               static_cast<double>(pixelHeight),
                               static_cast<double>(cornerPx));
  } catch (const winrt::hresult_error& err) {
    if (mutatingVisual && state != nullptr) {
      state->backdrops.erase(window);
      resetDwmBackdropAttributes(*state, window);
    }
    return throwJsError(env, "原生背景合成失败：" + winrt::to_string(err.message()));
  } catch (const std::exception& err) {
    if (mutatingVisual && state != nullptr) {
      state->backdrops.erase(window);
      resetDwmBackdropAttributes(*state, window);
    }
    return throwJsError(env, err.what());
  }
}

napi_value exportDisposeBackdrop(napi_env env, napi_callback_info info) {
  try {
    napi_value handleArg = nullptr;
    AddonState* state = extractAddonArgs(env, info, 1, &handleArg);
    const HWND window = parseWindowHandle(env, handleArg);
    // closed 事件触发时 HWND 可能已失效，仍需按已登记键清理视觉对象。
    if (state->backdrops.erase(window) > 0) {
      resetDwmBackdropAttributes(*state, window);
    }
    return makeUndefined(env);
  } catch (const std::exception& err) {
    return throwJsError(env, err.what());
  }
}

napi_value exportActiveBackdropCount(napi_env env, napi_callback_info info) {
  try {
    AddonState* state = extractAddonArgs(env, info, 0, nullptr);
    napi_value count = nullptr;
    gNapi.create_uint32(env, static_cast<uint32_t>(state->backdrops.size()), &count);
    return count;
  } catch (const std::exception& err) {
    return throwJsError(env, err.what());
  }
}

napi_value exportUpdateResize(napi_env env, napi_callback_info info) {
  try {
    napi_value argv[4]{};
    AddonState* state = extractAddonArgs(env, info, 4, argv);
    const HWND window = parseWindowHandle(env, argv[0]);
    assertCurrentThreadOwnsWindow(window);

    double radius = 0.0;
    double logicalWidth = 0.0;
    validateRadiusAndWidth(env, argv[1], argv[2], "窗口缩放参数无效", radius, logicalWidth);

    bool enabled = false;
    bool snappable = false;
    parseResizeCapabilities(env, argv[3], window, enabled, snappable);
    const double scale = computeEffectiveScale(window, logicalWidth);

    auto existing = state->resizeSessions.find(window);
    if (existing == state->resizeSessions.end()) {
      auto created = std::make_unique<ResizeSession>(
          state, window, radius, logicalWidth, scale, enabled, snappable);
      existing = state->resizeSessions.emplace(window, std::move(created)).first;
      if (SetWindowSubclass(window,
                            resizeProcedure,
                            kResizeSubclassId,
                            reinterpret_cast<DWORD_PTR>(existing->second.get())) == FALSE) {
        state->resizeSessions.erase(existing);
        throw std::runtime_error("无法安装窗口缩放命中检测");
      }
    }

    ResizeSession& session = *existing->second;
    session.radius = radius;
    session.logicalWidth = logicalWidth;
    session.scale = scale;
    session.enabled = enabled;
    syncNativeSnapStyle(session, snappable);
    suppressDwmDefaultRounding(window);
    if (!attachAllChromiumChildren(session)) {
      throw std::runtime_error("无法同步 Chromium 窗口缩放命中检测");
    }
    return makeUndefined(env);
  } catch (const std::exception& err) {
    return throwJsError(env, err.what());
  }
}

napi_value exportDisposeResize(napi_env env, napi_callback_info info) {
  try {
    napi_value handleArg = nullptr;
    AddonState* state = extractAddonArgs(env, info, 1, &handleArg);
    const HWND window = parseWindowHandle(env, handleArg);
    if (state->resizeSessions.erase(window) > 0) {
      restoreDwmDefaultRoundingIfUnused(*state, window);
    }
    return makeUndefined(env);
  } catch (const std::exception& err) {
    return throwJsError(env, err.what());
  }
}

napi_value exportResizeCount(napi_env env, napi_callback_info info) {
  try {
    AddonState* state = extractAddonArgs(env, info, 0, nullptr);
    napi_value count = nullptr;
    gNapi.create_uint32(env, static_cast<uint32_t>(state->resizeSessions.size()), &count);
    return count;
  } catch (const std::exception& err) {
    return throwJsError(env, err.what());
  }
}

napi_value exportResizeChildCount(napi_env env, napi_callback_info info) {
  try {
    AddonState* state = extractAddonArgs(env, info, 0, nullptr);
    uint32_t total = 0;
    for (const auto& [hwndKey, session] : state->resizeSessions) {
      (void)hwndKey;
      total += static_cast<uint32_t>(session->children.size());
    }
    napi_value count = nullptr;
    gNapi.create_uint32(env, total, &count);
    return count;
  } catch (const std::exception& err) {
    return throwJsError(env, err.what());
  }
}

void onAddonEnvCleanup(void* rawState) noexcept {
  delete static_cast<AddonState*>(rawState);
}

}  // namespace

NAPI_MODULE_INIT() {
  if (!initializeHostNapiTable()) return nullptr;
  try {
    auto state = std::make_unique<AddonState>();
    AddonState* rawState = state.get();
    if (gNapi.add_env_cleanup_hook(env, onAddonEnvCleanup, rawState) != napi_ok) {
      throw std::runtime_error("无法注册原生背景清理钩子");
    }
    state.release();

    const std::pair<const char*, napi_callback> bindings[] = {
        {"update", exportUpdateBackdrop},
        {"dispose", exportDisposeBackdrop},
        {"activeCount", exportActiveBackdropCount},
        {"updateResize", exportUpdateResize},
        {"disposeResize", exportDisposeResize},
        {"resizeCount", exportResizeCount},
        {"resizeChildCount", exportResizeChildCount},
    };
    for (const auto& [exportName, handler] : bindings) {
      napi_value fn = nullptr;
      if (gNapi.create_function(env, exportName, NAPI_AUTO_LENGTH, handler, rawState, &fn) !=
              napi_ok ||
          gNapi.set_named_property(env, exports, exportName, fn) != napi_ok) {
        throw std::runtime_error("原生背景模块导出注册失败");
      }
    }
    return exports;
  } catch (const std::exception& err) {
    return throwJsError(env, err.what());
  } catch (...) {
    return throwJsError(env, "原生背景模块初始化失败");
  }
}
