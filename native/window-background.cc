// Windows 11 原生矢量圆角背景裁剪（WinRT DirectComposition，拉齐 macOS 26 DIP 连续大圆角）
// 与无厚边框窗口 8 向边缘/圆弧缩放命中子类化。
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
#include <map>
#include <memory>
#include <set>
#include <stdexcept>
#include <string>

#ifndef DWMWA_WINDOW_CORNER_PREFERENCE
#define DWMWA_WINDOW_CORNER_PREFERENCE 33
#endif
#ifndef DWMWA_BORDER_COLOR
#define DWMWA_BORDER_COLOR 34
#endif
#ifndef DWMWA_COLOR_NONE
#define DWMWA_COLOR_NONE 0xFFFFFFFEu
#endif
#ifndef DWMWA_COLOR_DEFAULT
#define DWMWA_COLOR_DEFAULT 0xFFFFFFFFu
#endif
#ifndef DWMWA_USE_HOSTBACKDROPBRUSH
#define DWMWA_USE_HOSTBACKDROPBRUSH 17
#endif
#ifndef DWMWA_SYSTEMBACKDROP_TYPE
#define DWMWA_SYSTEMBACKDROP_TYPE 38
#endif
#ifndef DWMSBT_NONE
#define DWMSBT_NONE 1
#endif

static constexpr int kDwmCornerDefault = 0;
static constexpr int kDwmCornerDoNotRound = 1;
// Windows 11 Aero Snap（拖顶最大化、左右分屏、Win+方向键）与无厚边框光标修正所需的标准顶层样式位。
static constexpr LONG_PTR kNativeSnapStyleMask = WS_THICKFRAME | WS_CAPTION | WS_SYSMENU;

// 稳定 Node-API 从当前宿主取址，避免将模块绑定到 node.exe 或特定 Electron 文件名。
template<class T> T nodeApi(const char* name) {
  auto address = GetProcAddress(GetModuleHandleW(nullptr), name);
  if (!address) throw std::runtime_error("Electron 缺少稳定原生接口");
  return reinterpret_cast<T>(address);
}
#define CALL(name, ...) nodeApi<decltype(&name)>(#name)(__VA_ARGS__)

using namespace winrt::Windows::UI::Composition;
using namespace winrt::Windows::UI::Composition::Desktop;
using namespace winrt::Windows::System;

struct Background {
  Compositor compositor{nullptr};
  DesktopWindowTarget target{nullptr};
  SpriteVisual sprite{nullptr};
  CompositionRoundedRectangleGeometry geometry{nullptr};
  ~Background() noexcept {
    // 按 DirectComposition 依赖倒序显式 Close()，避免 HWND 仍被旧 DesktopWindowTarget 占用导致重建报错。
    try { if (target) { target.Root(nullptr); target.Close(); } } catch (...) {}
    try { if (sprite) sprite.Close(); } catch (...) {}
    try { if (geometry) geometry.Close(); } catch (...) {}
    try { if (compositor) compositor.Close(); } catch (...) {}
    target = nullptr;
    sprite = nullptr;
    geometry = nullptr;
    compositor = nullptr;
  }
};

struct State;
struct ResizeWindow {
  State* owner;
  HWND window;
  double radius;
  double logicalWidth;
  double scale;
  bool enabled;
  bool snappable;
  bool snapStyleManaged;
  LONG_PTR originalSnapStyleBits;
  std::set<HWND> children;
  ResizeWindow(State* ownerValue, HWND windowValue, double radiusValue, double widthValue, double scaleValue, bool enabledValue, bool snappableValue)
      : owner(ownerValue), window(windowValue), radius(radiusValue), logicalWidth(widthValue), scale(scaleValue),
        enabled(enabledValue), snappable(snappableValue), snapStyleManaged(false), originalSnapStyleBits(0) {}
  ~ResizeWindow() noexcept;
};

struct State {
  std::map<HWND, std::unique_ptr<Background>> backgrounds;
  std::map<HWND, std::unique_ptr<ResizeWindow>> resizeWindows;
  DispatcherQueueController queue{nullptr};
  ~State() noexcept {
    resizeWindows.clear();
    backgrounds.clear();
    try { if (queue) queue.ShutdownQueueAsync(); } catch (...) {}
    queue = nullptr;
  }
};

static constexpr UINT_PTR resizeSubclassId = 1;
static LRESULT CALLBACK resizeChildProcedure(HWND, UINT, WPARAM, LPARAM, UINT_PTR, DWORD_PTR) noexcept;

static void suppressDwmDefaultRounding(HWND window) noexcept {
  int preference = kDwmCornerDoNotRound;
  // 关闭系统硬编码 8 DIP 边框圆角与 1px 系统描边，避免在 26 DIP 矢量圆弧外侧叠加双层角阴影或矩形细框。
  DwmSetWindowAttribute(window, DWMWA_WINDOW_CORNER_PREFERENCE, &preference, sizeof(preference));
  COLORREF borderNone = DWMWA_COLOR_NONE;
  DwmSetWindowAttribute(window, DWMWA_BORDER_COLOR, &borderNone, sizeof(borderNone));
}

static void restoreDwmDefaultRoundingIfUnused(const State& state, HWND window) noexcept {
  if (!state.backgrounds.contains(window) && !state.resizeWindows.contains(window) && IsWindow(window)) {
    int preference = kDwmCornerDefault;
    DwmSetWindowAttribute(window, DWMWA_WINDOW_CORNER_PREFERENCE, &preference, sizeof(preference));
    COLORREF borderDefault = DWMWA_COLOR_DEFAULT;
    DwmSetWindowAttribute(window, DWMWA_BORDER_COLOR, &borderDefault, sizeof(borderDefault));
  }
}

static void syncNativeSnapStyle(ResizeWindow& resize, bool snappable) noexcept {
  resize.snappable = snappable;
  if (!IsWindow(resize.window)) return;
  LONG_PTR current = GetWindowLongPtrW(resize.window, GWL_STYLE);
  if (!resize.snapStyleManaged) {
    resize.originalSnapStyleBits = current & kNativeSnapStyleMask;
    resize.snapStyleManaged = true;
  }
  LONG_PTR targetBits = snappable ? kNativeSnapStyleMask : resize.originalSnapStyleBits;
  LONG_PTR next = (current & ~kNativeSnapStyleMask) | targetBits;
  if (next == current) return;
  SetWindowLongPtrW(resize.window, GWL_STYLE, next);
  // 通知窗口管理器重算非客户区（由 WM_NCCALCSIZE 吃掉系统边框）并启用/收回 Aero Snap 能力，不改变窗口坐标与焦点。
  SetWindowPos(resize.window, nullptr, 0, 0, 0, 0,
      SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOOWNERZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
}

static void adjustMaximizedClientRect(HWND window, RECT& rect) noexcept {
  // 跨显示器最大化触发 WM_NCCALCSIZE 时窗口坐标尚未更新，优先按拟议 rect 解析目标显示器。
  HMONITOR monitor = !IsRectEmpty(&rect)
      ? MonitorFromRect(&rect, MONITOR_DEFAULTTONEAREST)
      : nullptr;
  if (!monitor) monitor = MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST);
  MONITORINFO info{};
  info.cbSize = sizeof(info);
  if (!monitor || !GetMonitorInfoW(monitor, &info)) return;
  rect = info.rcWork;
  // 自动隐藏任务栏贴边且工作区等于整屏时，为任务栏所在边让出 1px，避免最大化窗口挡住自动呼出热区。
  APPBARDATA stateData{};
  stateData.cbSize = sizeof(stateData);
  if ((SHAppBarMessage(ABM_GETSTATE, &stateData) & ABS_AUTOHIDE) == 0) return;
  APPBARDATA posData{};
  posData.cbSize = sizeof(posData);
  if (!SHAppBarMessage(ABM_GETTASKBARPOS, &posData)) return;
  if (MonitorFromRect(&posData.rc, MONITOR_DEFAULTTONEAREST) != monitor) return;
  if (posData.uEdge == ABE_BOTTOM && info.rcWork.bottom == info.rcMonitor.bottom) rect.bottom -= 1;
  else if (posData.uEdge == ABE_TOP && info.rcWork.top == info.rcMonitor.top) rect.top += 1;
  else if (posData.uEdge == ABE_LEFT && info.rcWork.left == info.rcMonitor.left) rect.left += 1;
  else if (posData.uEdge == ABE_RIGHT && info.rcWork.right == info.rcMonitor.right) rect.right -= 1;
}

static void resetDwmBackdropAttributes(const State& state, HWND window) noexcept {
  if (IsWindow(window)) {
    BOOL host = FALSE;
    DwmSetWindowAttribute(window, DWMWA_USE_HOSTBACKDROPBRUSH, &host, sizeof(host));
    MARGINS zeroMargins{0, 0, 0, 0};
    DwmExtendFrameIntoClientArea(window, &zeroMargins);
  }
  restoreDwmDefaultRoundingIfUnused(state, window);
}

static bool attachResizeChild(HWND child, ResizeWindow& resize) noexcept {
  wchar_t name[64]{};
  DWORD process = 0;
  DWORD thread = GetWindowThreadProcessId(child, &process);
  if (process != GetCurrentProcessId() || thread != GetCurrentThreadId() || !IsChild(resize.window, child)
      || !GetClassNameW(child, name, 64) || wcscmp(name, L"Chrome_RenderWidgetHostHWND") != 0) return true;
  try {
    auto [entry, inserted] = resize.children.insert(child);
    if (inserted && !SetWindowSubclass(child, resizeChildProcedure, resizeSubclassId, reinterpret_cast<DWORD_PTR>(&resize))) {
      resize.children.erase(entry);
      return false;
    }
    return true;
  } catch (...) { return false; }
}

static bool attachResizeChildren(ResizeWindow& resize) noexcept {
  struct Inspection { ResizeWindow* resize; bool succeeded; } inspection{&resize, true};
  EnumChildWindows(resize.window, [](HWND child, LPARAM data) -> BOOL {
    auto inspection = reinterpret_cast<Inspection*>(data);
    inspection->succeeded = attachResizeChild(child, *inspection->resize);
    return inspection->succeeded ? TRUE : FALSE;
  }, reinterpret_cast<LPARAM>(&inspection));
  return inspection.succeeded;
}

static LRESULT resizeHit(HWND window, LPARAM position, const ResizeWindow& resize) noexcept {
  if (!resize.enabled || resize.radius == 0 || IsZoomed(window) || IsIconic(window)) return HTNOWHERE;
  RECT bounds{};
  if (!GetWindowRect(window, &bounds)) return HTNOWHERE;
  double width = bounds.right - bounds.left, height = bounds.bottom - bounds.top;
  double x = GET_X_LPARAM(position) - bounds.left + 0.5;
  double y = GET_Y_LPARAM(position) - bounds.top + 0.5;
  if (x < 0 || y < 0 || x >= width || y >= height) return HTNOWHERE;
  // 使用同步更新的缩放因子，避免拖拽缩放瞬间物理宽度与滞后 logicalWidth 错配导致热区畸变。
  double scale = resize.scale;
  // 直边采用 3 DIP 窄缩放带保留 5 DIP 外缘留白用于窗口拖动；26 DIP 圆角按 5 DIP 圆弧带命中，避免侵占内部浮岛。
  double edge = 3.0 * scale;
  double cornerEdge = 5.0 * scale;
  double radius = resize.radius * scale;
  double cornerSpan = std::max(radius, 26.0 * scale);
  bool inCornerArcX = x < radius || x >= width - radius;
  bool inCornerArcY = y < radius || y >= height - radius;
  if (inCornerArcX && inCornerArcY) {
    bool left = x < radius;
    bool top = y < radius;
    double dx = x - (left ? radius : width - radius);
    double dy = y - (top ? radius : height - radius);
    double distance = radius - std::hypot(dx, dy);
    if (distance >= -scale && distance <= cornerEdge) {
      return top ? (left ? HTTOPLEFT : HTTOPRIGHT) : (left ? HTBOTTOMLEFT : HTBOTTOMRIGHT);
    }
    return HTNOWHERE;
  }
  bool nearLeft = x < cornerSpan, nearRight = x >= width - cornerSpan;
  bool nearTop = y < cornerSpan, nearBottom = y >= height - cornerSpan;
  if ((nearLeft || nearRight) && (nearTop || nearBottom) && (x < edge || x >= width - edge || y < edge || y >= height - edge)) {
    return nearTop ? (nearLeft ? HTTOPLEFT : HTTOPRIGHT) : (nearLeft ? HTBOTTOMLEFT : HTBOTTOMRIGHT);
  }
  if (x < edge) return HTLEFT;
  if (x >= width - edge) return HTRIGHT;
  if (y < edge) return HTTOP;
  if (y >= height - edge) return HTBOTTOM;
  return HTNOWHERE;
}

static bool resizeCursor(const ResizeWindow& resize) noexcept {
  if (!resize.enabled || resize.radius == 0 || IsZoomed(resize.window)) return false;
  POINT point{};
  if (!GetCursorPos(&point)) return false;
  auto hit = resizeHit(resize.window, MAKELPARAM(point.x, point.y), resize);
  LPCWSTR cursor = nullptr;
  // 子窗口的光标消息可能仍标为 HTCLIENT；按真实位置选择系统光标。
  switch (hit) {
    case HTLEFT: case HTRIGHT: cursor = IDC_SIZEWE; break;
    case HTTOP: case HTBOTTOM: cursor = IDC_SIZENS; break;
    case HTTOPLEFT: case HTBOTTOMRIGHT: cursor = IDC_SIZENWSE; break;
    case HTTOPRIGHT: case HTBOTTOMLEFT: cursor = IDC_SIZENESW; break;
  }
  if (!cursor) return false;
  SetCursor(LoadCursorW(nullptr, cursor));
  return true;
}

static bool isPhantomNonClientCaptionHit(LRESULT hit) noexcept {
  return hit == HTMINBUTTON || hit == HTMAXBUTTON || hit == HTCLOSE || hit == HTHELP
      || hit == HTSYSMENU || hit == HTBORDER;
}

static bool isTopResizeHit(LRESULT hit) noexcept {
  return hit == HTTOP || hit == HTTOPLEFT || hit == HTTOPRIGHT;
}

static LRESULT hitThroughSubclass(HWND window, WPARAM wParam, LPARAM lParam, const ResizeWindow& resize) noexcept {
  auto hit = resizeHit(resize.window, lParam, resize);
  if (hit != HTNOWHERE) return hit;
  hit = DefSubclassProc(window, WM_NCHITTEST, wParam, lParam);
  if (isPhantomNonClientCaptionHit(hit)) {
    // 启用 WS_CAPTION | WS_SYSMENU + DwmExtendFrameIntoClientArea 后，DwmDefWindowProc 会抢占右上角
    // 隐形系统按钮区与左上角系统菜单区；真实 HTML 按钮已由子窗口以 HTCLIENT 截留，
    // 落到顶层父窗口的伪非客户区命中直接归还给 HTCAPTION 承接原生拖动与双击最大化。
    return (resize.snappable && !IsIconic(resize.window)) ? HTCAPTION : HTCLIENT;
  }
  if (hit >= HTLEFT && hit <= HTBOTTOMRIGHT) {
    if (IsZoomed(resize.window)) {
      // 最大化态关闭缩放但保留顶边 HTCAPTION，支持 Windows 贴边向下拖出还原。
      return (resize.snappable && isTopResizeHit(hit)) ? HTCAPTION : HTCLIENT;
    }
    // 禁用缩放或全屏时屏蔽 Electron 内置缩放区；普通态已越过自定义 3 DIP 窄缩放边，
    // Electron 内置 5 DIP 缩放边会抢先截走 3..5 DIP 外缘画布留白，归还给 HTCAPTION 以支持边缘拖动窗口。
    if (!resize.enabled || resize.radius == 0 || IsIconic(resize.window)) {
      return HTCLIENT;
    }
    return HTCAPTION;
  }
  return hit;
}

static LRESULT CALLBACK resizeChildProcedure(HWND child, UINT message, WPARAM wParam, LPARAM lParam,
    UINT_PTR id, DWORD_PTR data) noexcept {
  auto resize = reinterpret_cast<ResizeWindow*>(data);
  if (message == WM_NCDESTROY) {
    RemoveWindowSubclass(child, resizeChildProcedure, id);
    resize->children.erase(child);
    return DefSubclassProc(child, message, wParam, lParam);
  }
  // Chromium 子窗口绕过父 HWND 的命中检测；缩放区与标题栏拖动区均让 Windows 直接交由顶层父窗口处理。
  if (message == WM_NCHITTEST) {
    if (resizeHit(resize->window, lParam, *resize) != HTNOWHERE) return HTTRANSPARENT;
    auto hit = hitThroughSubclass(child, wParam, lParam, *resize);
    if (hit == HTCAPTION) return HTTRANSPARENT;
    return hit;
  }
  if (message == WM_SETCURSOR) {
    if (resizeCursor(*resize)) return TRUE;
    // Electron 无厚边框窗口在 3..5 DIP 标题拖动缝隙里可能被内置缩放逻辑误设成 IDC_NO；HTCAPTION 统一使用标准箭头。
    if (LOWORD(lParam) == HTCAPTION) {
      SetCursor(LoadCursorW(nullptr, IDC_ARROW));
      return TRUE;
    }
  }
  // 内容层重新计算鼠标位置时会把系统缩放光标覆盖成箭头；缩放区与标题栏拖动缝隙的悬停均由窗口层拥有，
  // 避免 Electron 在无厚边框内置 3..5 DIP 区域里经由 WM_NCMOUSEMOVE 将光标覆写成 IDC_NO。
  if ((message == WM_MOUSEMOVE || message == WM_NCMOUSEMOVE) && !GetCapture()) {
    if (resizeCursor(*resize)) return 0;
    if (message == WM_NCMOUSEMOVE && wParam == HTCAPTION) {
      SetCursor(LoadCursorW(nullptr, IDC_ARROW));
      return 0;
    }
  }
  return DefSubclassProc(child, message, wParam, lParam);
}

static LRESULT CALLBACK resizeProcedure(HWND window, UINT message, WPARAM wParam, LPARAM lParam,
    UINT_PTR id, DWORD_PTR data) noexcept {
  auto resize = reinterpret_cast<ResizeWindow*>(data);
  if (message == WM_NCDESTROY) {
    auto owner = resize->owner;
    // 窗口进入最终销毁阶段，不再在析构里回写样式位或触发 SWP_FRAMECHANGED。
    resize->snapStyleManaged = false;
    RemoveWindowSubclass(window, resizeProcedure, id);
    owner->resizeWindows.erase(window);
    owner->backgrounds.erase(window);
    return DefSubclassProc(window, message, wParam, lParam);
  }
  if (message == WM_NCCALCSIZE) {
    LONG_PTR style = GetWindowLongPtrW(window, GWL_STYLE);
    if ((style & (WS_THICKFRAME | WS_CAPTION)) != 0) {
      // 保留原生厚边框样式以启用 Windows Aero Snap，同时让客户区铺满整窗；最大化态按监视器工作区收边防止 8px 溢出。
      if (wParam != FALSE) {
        if (lParam != 0) {
          auto* params = reinterpret_cast<NCCALCSIZE_PARAMS*>(lParam);
          if (IsZoomed(window)) adjustMaximizedClientRect(window, params->rgrc[0]);
        }
      } else if (lParam != 0) {
        auto* rect = reinterpret_cast<RECT*>(lParam);
        if (IsZoomed(window)) adjustMaximizedClientRect(window, *rect);
      }
      return 0;
    }
  }
  if (message == WM_PARENTNOTIFY && LOWORD(wParam) == WM_CREATE) attachResizeChild(reinterpret_cast<HWND>(lParam), *resize);
  // Chromium 子窗口带 WS_EX_NOPARENTNOTIFY 且在最小化还原后会重建，需在窗口还原/显隐及空集合命中时补挂子类化。
  if ((message == WM_SIZE && wParam != SIZE_MINIMIZED) || (message == WM_SHOWWINDOW && wParam != FALSE)) {
    attachResizeChildren(*resize);
  }
  if (message == WM_NCHITTEST) {
    if (resize->children.empty()) attachResizeChildren(*resize);
    return hitThroughSubclass(window, wParam, lParam, *resize);
  }
  if (message == WM_SETCURSOR) {
    if (resizeCursor(*resize)) return TRUE;
    if (LOWORD(lParam) == HTCAPTION) {
      SetCursor(LoadCursorW(nullptr, IDC_ARROW));
      return TRUE;
    }
  }
  if ((message == WM_MOUSEMOVE || message == WM_NCMOUSEMOVE) && !GetCapture()) {
    if (resizeCursor(*resize)) return 0;
    if (message == WM_NCMOUSEMOVE && wParam == HTCAPTION) {
      SetCursor(LoadCursorW(nullptr, IDC_ARROW));
      return 0;
    }
  }
  return DefSubclassProc(window, message, wParam, lParam);
}

ResizeWindow::~ResizeWindow() noexcept {
  if (snapStyleManaged && IsWindow(window)) {
    LONG_PTR current = GetWindowLongPtrW(window, GWL_STYLE);
    LONG_PTR restored = (current & ~kNativeSnapStyleMask) | originalSnapStyleBits;
    if (restored != current) {
      SetWindowLongPtrW(window, GWL_STYLE, restored);
      SetWindowPos(window, nullptr, 0, 0, 0, 0,
          SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOOWNERZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
    }
  }
  for (auto child : children) RemoveWindowSubclass(child, resizeChildProcedure, resizeSubclassId);
  RemoveWindowSubclass(window, resizeProcedure, resizeSubclassId);
}

static HWND parseHandle(napi_env env, napi_value value) {
  void* bytes = nullptr;
  size_t length = 0;
  if (CALL(napi_get_buffer_info, env, value, &bytes, &length) != napi_ok || length != sizeof(HWND)) {
    throw std::runtime_error("窗口句柄格式不正确");
  }
  return *static_cast<HWND*>(bytes);
}

static void requireOwnedWindow(HWND window) {
  DWORD process = 0;
  DWORD thread = GetWindowThreadProcessId(window, &process);
  if (!IsWindow(window) || process != GetCurrentProcessId() || thread != GetCurrentThreadId()) {
    throw std::runtime_error("窗口不属于当前主进程线程");
  }
}

static State* arguments(napi_env env, napi_callback_info info, size_t count, napi_value* values) {
  size_t length = count;
  void* data = nullptr;
  if (CALL(napi_get_cb_info, env, info, &length, values, nullptr, &data) != napi_ok || length != count || !data) {
    throw std::runtime_error("原生背景参数不正确");
  }
  return static_cast<State*>(data);
}

static napi_value undefined(napi_env env) {
  napi_value result;
  CALL(napi_get_undefined, env, &result);
  return result;
}

static napi_value fail(napi_env env, const std::string& message) {
  CALL(napi_throw_error, env, nullptr, message.c_str());
  return nullptr;
}

static void parseResizeMode(napi_env env, napi_value value, HWND window, bool& enabled, bool& snappable) {
  napi_valuetype type = napi_undefined;
  if (CALL(napi_typeof, env, value, &type) != napi_ok) {
    throw std::runtime_error("窗口缩放参数无效");
  }
  if (type == napi_boolean) {
    if (CALL(napi_get_value_bool, env, value, &enabled) != napi_ok) {
      throw std::runtime_error("窗口缩放参数无效");
    }
    snappable = enabled || IsZoomed(window);
    return;
  }
  if (type == napi_object) {
    napi_value resizeValue = nullptr;
    napi_value snapValue = nullptr;
    if (CALL(napi_get_named_property, env, value, "resize", &resizeValue) != napi_ok
        || CALL(napi_get_named_property, env, value, "snap", &snapValue) != napi_ok
        || CALL(napi_get_value_bool, env, resizeValue, &enabled) != napi_ok
        || CALL(napi_get_value_bool, env, snapValue, &snappable) != napi_ok) {
      throw std::runtime_error("窗口缩放参数无效");
    }
    return;
  }
  throw std::runtime_error("窗口缩放参数无效");
}

static napi_value updateResize(napi_env env, napi_callback_info info) {
  try {
    napi_value values[4];
    auto state = arguments(env, info, 4, values);
    HWND window = parseHandle(env, values[0]);
    requireOwnedWindow(window);
    double radius = 0, logicalWidth = 0;
    if (CALL(napi_get_value_double, env, values[1], &radius) != napi_ok
        || CALL(napi_get_value_double, env, values[2], &logicalWidth) != napi_ok
        || !std::isfinite(radius) || radius < 0 || radius > 64
        || !std::isfinite(logicalWidth) || logicalWidth <= 0 || logicalWidth > 100000) {
      throw std::runtime_error("窗口缩放参数无效");
    }
    bool enabled = false;
    bool snappable = false;
    parseResizeMode(env, values[3], window, enabled, snappable);
    RECT client{};
    double scale = 1.0;
    if (GetClientRect(window, &client) && client.right > client.left) {
      scale = std::clamp(static_cast<double>(client.right - client.left) / logicalWidth, 0.5, 4.0);
    } else {
      scale = std::clamp(static_cast<double>(GetDpiForWindow(window)) / 96.0, 0.5, 4.0);
    }
    auto found = state->resizeWindows.find(window);
    if (found == state->resizeWindows.end()) {
      auto resize = std::make_unique<ResizeWindow>(state, window, radius, logicalWidth, scale, enabled, snappable);
      found = state->resizeWindows.emplace(window, std::move(resize)).first;
      if (!SetWindowSubclass(window, resizeProcedure, resizeSubclassId, reinterpret_cast<DWORD_PTR>(found->second.get()))) {
        state->resizeWindows.erase(found);
        throw std::runtime_error("无法安装窗口缩放命中检测");
      }
    }
    auto& resize = *found->second;
    resize.radius = radius;
    resize.logicalWidth = logicalWidth;
    resize.scale = scale;
    resize.enabled = enabled;
    syncNativeSnapStyle(resize, snappable);
    suppressDwmDefaultRounding(window);
    if (!attachResizeChildren(resize)) throw std::runtime_error("无法同步 Chromium 窗口缩放命中检测");
    return undefined(env);
  } catch (const std::exception& error) { return fail(env, error.what()); }
}

static napi_value disposeResize(napi_env env, napi_callback_info info) {
  try {
    napi_value value;
    auto state = arguments(env, info, 1, &value);
    HWND window = parseHandle(env, value);
    if (state->resizeWindows.erase(window) > 0) {
      restoreDwmDefaultRoundingIfUnused(*state, window);
    }
    return undefined(env);
  } catch (const std::exception& error) { return fail(env, error.what()); }
}

static napi_value resizeCount(napi_env env, napi_callback_info info) {
  try {
    auto state = arguments(env, info, 0, nullptr);
    napi_value result;
    CALL(napi_create_uint32, env, static_cast<uint32_t>(state->resizeWindows.size()), &result);
    return result;
  } catch (const std::exception& error) { return fail(env, error.what()); }
}

static napi_value resizeChildCount(napi_env env, napi_callback_info info) {
  try {
    auto state = arguments(env, info, 0, nullptr);
    uint32_t count = 0;
    for (auto& entry : state->resizeWindows) count += static_cast<uint32_t>(entry.second->children.size());
    napi_value result;
    CALL(napi_create_uint32, env, count, &result);
    return result;
  } catch (const std::exception& error) { return fail(env, error.what()); }
}

static napi_value update(napi_env env, napi_callback_info info) {
  State* state = nullptr;
  HWND window = nullptr;
  bool updatingBackground = false;
  try {
    napi_value values[3];
    state = arguments(env, info, 3, values);
    window = parseHandle(env, values[0]);
    requireOwnedWindow(window);
    double radius = 0, logicalWidth = 0;
    if (CALL(napi_get_value_double, env, values[1], &radius) != napi_ok
        || CALL(napi_get_value_double, env, values[2], &logicalWidth) != napi_ok
        || !std::isfinite(radius) || radius < 0 || radius > 64
        || !std::isfinite(logicalWidth) || logicalWidth <= 0 || logicalWidth > 100000) {
      throw std::runtime_error("窗口圆角或尺寸无效");
    }
    RECT bounds{};
    if (!GetClientRect(window, &bounds)) throw std::runtime_error("无法读取原生窗口尺寸");
    if (bounds.right <= bounds.left || bounds.bottom <= bounds.top) return undefined(env);
    updatingBackground = true;
    auto found = state->backgrounds.find(window);
    if (found == state->backgrounds.end()) {
      if (!DispatcherQueue::GetForCurrentThread()) {
        DispatcherQueueOptions options{sizeof(DispatcherQueueOptions), DQTYPE_THREAD_CURRENT, DQTAT_COM_NONE};
        winrt::check_hresult(CreateDispatcherQueueController(options,
          reinterpret_cast<ABI::Windows::System::IDispatcherQueueController**>(winrt::put_abi(state->queue))));
      }
      auto background = std::make_unique<Background>();
      background->compositor = Compositor();
      auto interop = background->compositor.as<ABI::Windows::UI::Composition::Desktop::ICompositorDesktopInterop>();
      // 与 Chromium 共用 HWND，底层视觉负责 26 DIP 抗锯齿圆角裁剪与后景透明合成，不创建第二个窗口。
      winrt::check_hresult(interop->CreateDesktopWindowTarget(window, false,
        reinterpret_cast<ABI::Windows::UI::Composition::Desktop::IDesktopWindowTarget**>(winrt::put_abi(background->target))));
      background->sprite = background->compositor.CreateSpriteVisual();
      background->geometry = background->compositor.CreateRoundedRectangleGeometry();
      background->sprite.Clip(background->compositor.CreateGeometricClip(background->geometry));
      background->sprite.Brush(background->compositor.CreateHostBackdropBrush());
      background->target.Root(background->sprite);
      found = state->backgrounds.emplace(window, std::move(background)).first;
    }
    auto& background = *found->second;
    float width = static_cast<float>(bounds.right - bounds.left);
    float height = static_cast<float>(bounds.bottom - bounds.top);
    // 按实际像素与 Electron DIP 的比例换算，兼容分数缩放、强制缩放与跨显示器移动。
    float corner = static_cast<float>(radius * width / logicalWidth);
    background.sprite.Size({width, height});
    background.geometry.Size({width, height});
    background.geometry.CornerRadius({corner, corner});
    suppressDwmDefaultRounding(window);
    BOOL host = TRUE;
    int none = DWMSBT_NONE;
    winrt::check_hresult(DwmSetWindowAttribute(window, DWMWA_USE_HOSTBACKDROPBRUSH, &host, sizeof(host)));
    // 保持 Electron 透明绘制能力并关闭系统不受自定义圆角约束的整窗背景材质，旧版系统不支持该属性时忽略 E_INVALIDARG。
    HRESULT backdropHr = DwmSetWindowAttribute(window, DWMWA_SYSTEMBACKDROP_TYPE, &none, sizeof(none));
    if (FAILED(backdropHr) && backdropHr != E_INVALIDARG) winrt::check_hresult(backdropHr);
    MARGINS margins{-1, -1, -1, -1};
    winrt::check_hresult(DwmExtendFrameIntoClientArea(window, &margins));
    napi_value geometry;
    if (CALL(napi_create_object, env, &geometry) != napi_ok) throw std::runtime_error("无法描述原生窗口几何");
    for (auto [name, number] : {std::pair{"width", static_cast<double>(width)},
         std::pair{"height", static_cast<double>(height)}, std::pair{"radius", static_cast<double>(corner)}}) {
      napi_value value;
      if (CALL(napi_create_double, env, number, &value) != napi_ok
          || CALL(napi_set_named_property, env, geometry, name, value) != napi_ok) {
        throw std::runtime_error("无法描述原生窗口几何");
      }
    }
    return geometry;
  } catch (const winrt::hresult_error& error) {
    if (updatingBackground) {
      state->backgrounds.erase(window);
      resetDwmBackdropAttributes(*state, window);
    }
    return fail(env, "原生背景合成失败：" + winrt::to_string(error.message()));
  } catch (const std::exception& error) {
    if (updatingBackground) {
      state->backgrounds.erase(window);
      resetDwmBackdropAttributes(*state, window);
    }
    return fail(env, error.what());
  }
}

static napi_value dispose(napi_env env, napi_callback_info info) {
  try {
    napi_value value;
    auto state = arguments(env, info, 1, &value);
    HWND window = parseHandle(env, value);
    // closed 事件触发时 HWND 已失效；仍按已登记的归属释放全部视觉资源。
    auto found = state->backgrounds.find(window);
    if (found != state->backgrounds.end()) {
      state->backgrounds.erase(found);
      resetDwmBackdropAttributes(*state, window);
    }
    return undefined(env);
  } catch (const std::exception& error) { return fail(env, error.what()); }
}

static napi_value activeCount(napi_env env, napi_callback_info info) {
  try {
    auto state = arguments(env, info, 0, nullptr);
    napi_value result;
    CALL(napi_create_uint32, env, static_cast<uint32_t>(state->backgrounds.size()), &result);
    return result;
  } catch (const std::exception& error) { return fail(env, error.what()); }
}

NAPI_MODULE_INIT() {
  try {
    auto state = std::make_unique<State>();
    State* raw = state.get();
    if (CALL(napi_add_env_cleanup_hook, env, [](void* data) { delete static_cast<State*>(data); }, raw) != napi_ok) {
      throw std::runtime_error("无法注册原生背景清理钩子");
    }
    state.release();
    for (auto [name, callback] : {std::pair{"update", update}, {"dispose", dispose}, {"activeCount", activeCount},
         {"updateResize", updateResize}, {"disposeResize", disposeResize}, {"resizeCount", resizeCount},
         {"resizeChildCount", resizeChildCount}}) {
      napi_value function;
      CALL(napi_create_function, env, name, NAPI_AUTO_LENGTH, callback, raw, &function);
      CALL(napi_set_named_property, env, exports, name, function);
    }
    return exports;
  } catch (const std::exception& error) {
    return fail(env, error.what());
  } catch (...) {
    return fail(env, "原生背景模块初始化失败");
  }
}
