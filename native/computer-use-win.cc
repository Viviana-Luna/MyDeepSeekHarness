/**
 * Windows 系统级 Computer Use 原生 Node-API 扩展（运行在 Electron 主进程与 libuv 工作线程）：
 * 基于 Win32 SendInput、EnumWindows、DWM 与 WIC 提供：
 * - 进程提权态检查、可见窗口 Z 序枚举（过滤隐藏/DWM Cloaked 窗口）与跨线程焦点激活；
 * - 同步/异步 PrintWindow + DWM 扩展边框裁剪 + WIC 高质量缩放与 PNG 编码；
 * - 虚拟桌面归一化绝对鼠标移动、点击/拖拽/滚轮、扩展虚拟键码与 UTF-16 代理对原子输入；
 * - 全路径 GetCurrentProcessId() 硬防自锁门禁，禁止操控或截取 MyDSH 自身窗口。
 *
 * 拥有并负责释放的资源：
 * - Win32 内核句柄、GDI 内存 DC / DIB 位图 / 选中对象、COM/WIC 接口指针与线程输入挂载
 *   均通过 RAII 守卫确定性释放；
 * - 异步窗口截帧的堆分配上下文在 libuv 完成回调或入队失败路径中统一清理。
 */
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#include <windows.h>
#include <dwmapi.h>
#include <objbase.h>
#include <wincodec.h>
#include <node_api.h>
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <iterator>
#include <limits>
#include <string>
#include <vector>

#ifndef PW_RENDERFULLCONTENT
#define PW_RENDERFULLCONTENT 0x00000002
#endif

namespace {

// 与 src/main/automation/computer-use-native.ts 保持一致的修饰键位掩码。
constexpr uint32_t kModBitAlt = 1u << 0;
constexpr uint32_t kModBitControl = 1u << 1;
constexpr uint32_t kModBitMeta = 1u << 2;
constexpr uint32_t kModBitShift = 1u << 3;
constexpr double kMaxSafeJsInteger = 9007199254740991.0;
constexpr int32_t kDefaultMaxLongEdge = 1280;
constexpr ULONGLONG kMaxEncodedPngBytes = 32ULL * 1024ULL * 1024ULL;

// ============================================================================
// 动态 Node-API 宿主函数表（不链接 node.lib，运行时从宿主进程解析）
// ============================================================================

struct HostNapiTable {
  decltype(&napi_get_boolean) get_boolean = nullptr;
  decltype(&napi_get_null) get_null = nullptr;
  decltype(&napi_create_object) create_object = nullptr;
  decltype(&napi_create_array) create_array = nullptr;
  decltype(&napi_create_double) create_double = nullptr;
  decltype(&napi_create_string_utf8) create_string_utf8 = nullptr;
  decltype(&napi_create_buffer_copy) create_buffer_copy = nullptr;
  decltype(&napi_create_promise) create_promise = nullptr;
  decltype(&napi_resolve_deferred) resolve_deferred = nullptr;
  decltype(&napi_create_async_work) create_async_work = nullptr;
  decltype(&napi_queue_async_work) queue_async_work = nullptr;
  decltype(&napi_delete_async_work) delete_async_work = nullptr;
  decltype(&napi_set_named_property) set_named_property = nullptr;
  decltype(&napi_set_element) set_element = nullptr;
  decltype(&napi_get_cb_info) get_cb_info = nullptr;
  decltype(&napi_get_value_double) get_value_double = nullptr;
  decltype(&napi_get_value_int32) get_value_int32 = nullptr;
  decltype(&napi_get_value_string_utf16) get_value_string_utf16 = nullptr;
  decltype(&napi_define_properties) define_properties = nullptr;
  bool ready = false;
};

HostNapiTable gNapi{};

template <typename FnPtr>
bool resolveHostSymbol(HMODULE hostModule, const char* symbolName, FnPtr* outPtr) noexcept {
  FARPROC address = GetProcAddress(hostModule, symbolName);
  if (address == nullptr) return false;
  *outPtr = reinterpret_cast<FnPtr>(address);
  return true;
}

bool initializeHostNapiTable() noexcept {
  if (gNapi.ready) return true;
  HMODULE hostModule = GetModuleHandleW(nullptr);
  if (hostModule == nullptr) return false;
  const bool loaded =
      resolveHostSymbol(hostModule, "napi_get_boolean", &gNapi.get_boolean) &&
      resolveHostSymbol(hostModule, "napi_get_null", &gNapi.get_null) &&
      resolveHostSymbol(hostModule, "napi_create_object", &gNapi.create_object) &&
      resolveHostSymbol(hostModule, "napi_create_array", &gNapi.create_array) &&
      resolveHostSymbol(hostModule, "napi_create_double", &gNapi.create_double) &&
      resolveHostSymbol(hostModule, "napi_create_string_utf8", &gNapi.create_string_utf8) &&
      resolveHostSymbol(hostModule, "napi_create_buffer_copy", &gNapi.create_buffer_copy) &&
      resolveHostSymbol(hostModule, "napi_create_promise", &gNapi.create_promise) &&
      resolveHostSymbol(hostModule, "napi_resolve_deferred", &gNapi.resolve_deferred) &&
      resolveHostSymbol(hostModule, "napi_create_async_work", &gNapi.create_async_work) &&
      resolveHostSymbol(hostModule, "napi_queue_async_work", &gNapi.queue_async_work) &&
      resolveHostSymbol(hostModule, "napi_delete_async_work", &gNapi.delete_async_work) &&
      resolveHostSymbol(hostModule, "napi_set_named_property", &gNapi.set_named_property) &&
      resolveHostSymbol(hostModule, "napi_set_element", &gNapi.set_element) &&
      resolveHostSymbol(hostModule, "napi_get_cb_info", &gNapi.get_cb_info) &&
      resolveHostSymbol(hostModule, "napi_get_value_double", &gNapi.get_value_double) &&
      resolveHostSymbol(hostModule, "napi_get_value_int32", &gNapi.get_value_int32) &&
      resolveHostSymbol(hostModule, "napi_get_value_string_utf16", &gNapi.get_value_string_utf16) &&
      resolveHostSymbol(hostModule, "napi_define_properties", &gNapi.define_properties);
  gNapi.ready = loaded;
  return loaded;
}

// ============================================================================
// RAII 资源守卫（内核句柄、GDI、COM/WIC、线程输入与键鼠状态）
// ============================================================================

struct ScopedHandle {
  HANDLE handle = nullptr;
  ScopedHandle() = default;
  explicit ScopedHandle(HANDLE h) noexcept : handle(h) {}
  ScopedHandle(const ScopedHandle&) = delete;
  ScopedHandle& operator=(const ScopedHandle&) = delete;
  ~ScopedHandle() noexcept {
    if (handle != nullptr && handle != INVALID_HANDLE_VALUE) CloseHandle(handle);
  }
  explicit operator bool() const noexcept {
    return handle != nullptr && handle != INVALID_HANDLE_VALUE;
  }
};

struct ScopedMemoryDc {
  HDC dc = nullptr;
  explicit ScopedMemoryDc(HDC h) noexcept : dc(h) {}
  ScopedMemoryDc(const ScopedMemoryDc&) = delete;
  ScopedMemoryDc& operator=(const ScopedMemoryDc&) = delete;
  ~ScopedMemoryDc() noexcept {
    if (dc != nullptr) DeleteDC(dc);
  }
  explicit operator bool() const noexcept { return dc != nullptr; }
};

struct ScopedBitmap {
  HBITMAP bitmap = nullptr;
  explicit ScopedBitmap(HBITMAP h) noexcept : bitmap(h) {}
  ScopedBitmap(const ScopedBitmap&) = delete;
  ScopedBitmap& operator=(const ScopedBitmap&) = delete;
  ~ScopedBitmap() noexcept {
    if (bitmap != nullptr) DeleteObject(bitmap);
  }
  explicit operator bool() const noexcept { return bitmap != nullptr; }
};

struct ScopedDcSelection {
  HDC dc = nullptr;
  HGDIOBJ previous = nullptr;
  ScopedDcSelection(HDC targetDc, HGDIOBJ object) noexcept
      : dc(targetDc), previous(SelectObject(targetDc, object)) {}
  ScopedDcSelection(const ScopedDcSelection&) = delete;
  ScopedDcSelection& operator=(const ScopedDcSelection&) = delete;
  ~ScopedDcSelection() noexcept {
    if (dc != nullptr && previous != nullptr && previous != HGDI_ERROR) {
      SelectObject(dc, previous);
    }
  }
};

template <typename T>
struct ComPtr {
  T* ptr = nullptr;
  ComPtr() = default;
  ComPtr(const ComPtr&) = delete;
  ComPtr& operator=(const ComPtr&) = delete;
  ~ComPtr() noexcept {
    if (ptr != nullptr) ptr->Release();
  }
  T** put() noexcept { return &ptr; }
  T* get() const noexcept { return ptr; }
  T* operator->() const noexcept { return ptr; }
  explicit operator bool() const noexcept { return ptr != nullptr; }
};

struct ScopedComSession {
  bool initialized = false;
  ScopedComSession() noexcept {
    const HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    initialized = SUCCEEDED(hr);
  }
  ScopedComSession(const ScopedComSession&) = delete;
  ScopedComSession& operator=(const ScopedComSession&) = delete;
  ~ScopedComSession() noexcept {
    if (initialized) CoUninitialize();
  }
};

struct ScopedThreadInputLink {
  DWORD fromTid = 0;
  DWORD toTid = 0;
  bool attached = false;
  ScopedThreadInputLink(DWORD currentTid, DWORD foreignTid) noexcept
      : fromTid(currentTid), toTid(foreignTid) {
    if (foreignTid != 0 && foreignTid != currentTid) {
      attached = AttachThreadInput(currentTid, foreignTid, TRUE) != FALSE;
    }
  }
  ScopedThreadInputLink(const ScopedThreadInputLink&) = delete;
  ScopedThreadInputLink& operator=(const ScopedThreadInputLink&) = delete;
  ~ScopedThreadInputLink() noexcept {
    if (attached) AttachThreadInput(fromTid, toTid, FALSE);
  }
};

struct ScopedLeftButtonHold {
  bool active = false;
  explicit ScopedLeftButtonHold(bool isDown) noexcept : active(isDown) {}
  ScopedLeftButtonHold(const ScopedLeftButtonHold&) = delete;
  ScopedLeftButtonHold& operator=(const ScopedLeftButtonHold&) = delete;
  ~ScopedLeftButtonHold() noexcept {
    if (!active) return;
    INPUT release{};
    release.type = INPUT_MOUSE;
    release.mi.dwFlags = MOUSEEVENTF_LEFTUP;
    SendInput(1, &release, sizeof(release));
  }
  void dismiss() noexcept { active = false; }
};

// ============================================================================
// N-API 基础值读写与文本编码辅助
// ============================================================================

napi_value makeJsBool(napi_env env, bool flag) noexcept {
  napi_value out = nullptr;
  gNapi.get_boolean(env, flag, &out);
  return out;
}

napi_value makeJsNull(napi_env env) noexcept {
  napi_value out = nullptr;
  gNapi.get_null(env, &out);
  return out;
}

void setJsBool(napi_env env, napi_value obj, const char* key, bool flag) noexcept {
  gNapi.set_named_property(env, obj, key, makeJsBool(env, flag));
}

void setJsDouble(napi_env env, napi_value obj, const char* key, double value) noexcept {
  napi_value num = nullptr;
  gNapi.create_double(env, value, &num);
  gNapi.set_named_property(env, obj, key, num);
}

void setJsUtf8(napi_env env, napi_value obj, const char* key, const std::string& text) noexcept {
  napi_value str = nullptr;
  gNapi.create_string_utf8(env, text.c_str(), text.size(), &str);
  gNapi.set_named_property(env, obj, key, str);
}

bool readFiniteDouble(napi_env env, napi_value val, double* out) noexcept {
  double num = 0.0;
  if (gNapi.get_value_double(env, val, &num) != napi_ok || !std::isfinite(num)) return false;
  *out = num;
  return true;
}

bool readInt32(napi_env env, napi_value val, int32_t* out) noexcept {
  return gNapi.get_value_int32(env, val, out) == napi_ok;
}

int32_t negateInt32Safely(int32_t value) noexcept {
  if (value == std::numeric_limits<int32_t>::min()) return std::numeric_limits<int32_t>::max();
  return -value;
}

LONG clampDoubleToLong(double value) noexcept {
  constexpr double kMinLong = static_cast<double>(std::numeric_limits<LONG>::min());
  constexpr double kMaxLong = static_cast<double>(std::numeric_limits<LONG>::max());
  return static_cast<LONG>(std::llround(std::clamp(value, kMinLong, kMaxLong)));
}

std::string convertWideToUtf8(const std::wstring& wide) {
  if (wide.empty()) return {};
  const int requiredBytes = WideCharToMultiByte(
      CP_UTF8, 0, wide.c_str(), static_cast<int>(wide.size()), nullptr, 0, nullptr, nullptr);
  if (requiredBytes <= 0) return {};
  std::string utf8(static_cast<size_t>(requiredBytes), '\0');
  WideCharToMultiByte(CP_UTF8,
                      0,
                      wide.c_str(),
                      static_cast<int>(wide.size()),
                      utf8.data(),
                      requiredBytes,
                      nullptr,
                      nullptr);
  return utf8;
}

// ============================================================================
// 进程权限、窗口归属解析与防自锁守卫
// ============================================================================

bool isCurrentProcessElevated() noexcept {
  HANDLE rawToken = nullptr;
  if (OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &rawToken) == FALSE) return false;
  ScopedHandle token(rawToken);
  TOKEN_ELEVATION elevation{};
  DWORD returnedLen = sizeof(elevation);
  return GetTokenInformation(
             token.handle, TokenElevation, &elevation, sizeof(elevation), &returnedLen) != FALSE &&
         elevation.TokenIsElevated != 0;
}

std::string queryProcessFileName(DWORD pid) {
  ScopedHandle proc(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid));
  if (!proc) return {};
  wchar_t pathBuffer[MAX_PATH * 2]{};
  DWORD charCount = static_cast<DWORD>(std::size(pathBuffer));
  if (QueryFullProcessImageNameW(proc.handle, 0, pathBuffer, &charCount) == FALSE) return {};
  const std::wstring fullPath(pathBuffer, charCount);
  const size_t sepPos = fullPath.find_last_of(L"\\/");
  const std::wstring fileName = sepPos == std::wstring::npos ? fullPath : fullPath.substr(sepPos + 1);
  return convertWideToUtf8(fileName);
}

bool isWindowCloaked(HWND hwnd) noexcept {
  DWORD cloakedState = 0;
  const HRESULT hr = DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &cloakedState, sizeof(cloakedState));
  return SUCCEEDED(hr) && cloakedState != 0;
}

HWND decodeValidHwnd(double encodedId) noexcept {
  if (!std::isfinite(encodedId) || encodedId <= 0.0 || encodedId > kMaxSafeJsInteger) {
    return nullptr;
  }
  HWND candidate = reinterpret_cast<HWND>(static_cast<uintptr_t>(encodedId));
  return IsWindow(candidate) != FALSE ? candidate : nullptr;
}

DWORD queryRootPidAtPoint(double x, double y) noexcept {
  const POINT screenPt{clampDoubleToLong(x), clampDoubleToLong(y)};
  HWND hit = WindowFromPoint(screenPt);
  if (hit == nullptr) return 0;
  HWND root = GetAncestor(hit, GA_ROOT);
  HWND effective = root != nullptr ? root : hit;
  DWORD pid = 0;
  GetWindowThreadProcessId(effective, &pid);
  return pid;
}

DWORD queryForegroundPid() noexcept {
  HWND fg = GetForegroundWindow();
  if (fg == nullptr) return 0;
  DWORD pid = 0;
  GetWindowThreadProcessId(fg, &pid);
  return pid;
}

struct PidWindowSearch {
  DWORD wantedPid = 0;
  HWND matched = nullptr;
};

BOOL CALLBACK findVisibleWindowForPid(HWND hwnd, LPARAM param) noexcept {
  if (IsWindowVisible(hwnd) == FALSE || isWindowCloaked(hwnd)) return TRUE;
  auto* search = reinterpret_cast<PidWindowSearch*>(param);
  DWORD ownerPid = 0;
  GetWindowThreadProcessId(hwnd, &ownerPid);
  if (ownerPid == search->wantedPid && GetWindowTextLengthW(hwnd) > 0) {
    search->matched = hwnd;
    return FALSE;
  }
  return TRUE;
}

bool promoteTargetWindowToForeground(DWORD targetPid, double targetWindowId) noexcept {
  const DWORD selfPid = GetCurrentProcessId();
  if (targetPid == selfPid) return false;

  HWND target = decodeValidHwnd(targetWindowId);
  if (target != nullptr) {
    DWORD hwndPid = 0;
    GetWindowThreadProcessId(target, &hwndPid);
    if (hwndPid == selfPid) return false;
    if (targetPid > 0 && hwndPid != targetPid) target = nullptr;
  }
  if (target == nullptr && targetPid > 0) {
    PidWindowSearch search{targetPid, nullptr};
    EnumWindows(findVisibleWindowForPid, reinterpret_cast<LPARAM>(&search));
    target = search.matched;
  }
  if (target == nullptr) return false;

  if (IsIconic(target) != FALSE) ShowWindow(target, SW_RESTORE);
  if (SetForegroundWindow(target) != FALSE) return true;

  // Windows 前台锁限制后台进程直接抢焦点；短暂挂载前台线程输入队列完成切换并立即解绑。
  HWND currentFg = GetForegroundWindow();
  const DWORD fgTid = currentFg != nullptr ? GetWindowThreadProcessId(currentFg, nullptr) : 0;
  const ScopedThreadInputLink threadLink(GetCurrentThreadId(), fgTid);
  BringWindowToTop(target);
  const bool activated = SetForegroundWindow(target) != FALSE;
  return activated || GetForegroundWindow() == target;
}

bool guardPointerTargetSafe(double x, double y, DWORD targetPid, double targetWindowId) noexcept {
  const DWORD selfPid = GetCurrentProcessId();
  if (targetPid == selfPid) return false;
  DWORD topPid = queryRootPidAtPoint(x, y);
  if (topPid == selfPid || (targetPid > 0 && topPid != targetPid && topPid != 0)) {
    if (targetPid > 0 || targetWindowId > 0.0) {
      promoteTargetWindowToForeground(targetPid, targetWindowId);
      Sleep(35);
      topPid = queryRootPidAtPoint(x, y);
    }
  }
  if (topPid == selfPid) return false;
  return targetPid == 0 || topPid == targetPid || topPid == 0;
}

bool guardKeyboardTargetSafe(DWORD targetPid) noexcept {
  const DWORD selfPid = GetCurrentProcessId();
  if (targetPid == selfPid) return false;
  DWORD fgPid = queryForegroundPid();
  if (targetPid > 0 && fgPid != targetPid) {
    promoteTargetWindowToForeground(targetPid, 0.0);
    Sleep(35);
    fgPid = queryForegroundPid();
  }
  if (fgPid == selfPid) return false;
  return targetPid == 0 || fgPid == targetPid;
}

// ============================================================================
// SendInput 虚拟桌面鼠键合成与修饰键 RAII 守卫
// ============================================================================

void normalizeVirtualDesktopCoords(double x, double y, LONG* outDx, LONG* outDy) noexcept {
  const int originX = GetSystemMetrics(SM_XVIRTUALSCREEN);
  const int originY = GetSystemMetrics(SM_YVIRTUALSCREEN);
  int spanW = GetSystemMetrics(SM_CXVIRTUALSCREEN);
  int spanH = GetSystemMetrics(SM_CYVIRTUALSCREEN);
  if (spanW <= 1) spanW = 1920;
  if (spanH <= 1) spanH = 1080;

  const double normX = std::clamp(
      ((x - static_cast<double>(originX)) * 65535.0) / static_cast<double>(spanW - 1), 0.0,
      65535.0);
  const double normY = std::clamp(
      ((y - static_cast<double>(originY)) * 65535.0) / static_cast<double>(spanH - 1), 0.0,
      65535.0);
  *outDx = static_cast<LONG>(std::llround(normX));
  *outDy = static_cast<LONG>(std::llround(normY));
}

bool dispatchMouseMove(double x, double y) noexcept {
  INPUT ev{};
  ev.type = INPUT_MOUSE;
  normalizeVirtualDesktopCoords(x, y, &ev.mi.dx, &ev.mi.dy);
  ev.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
  return SendInput(1, &ev, sizeof(ev)) == 1;
}

bool isExtendedVirtualKey(WORD vk) noexcept {
  switch (vk) {
    case VK_LEFT:
    case VK_RIGHT:
    case VK_UP:
    case VK_DOWN:
    case VK_HOME:
    case VK_END:
    case VK_PRIOR:
    case VK_NEXT:
    case VK_INSERT:
    case VK_DELETE:
    case VK_RCONTROL:
    case VK_RMENU:
    case VK_LWIN:
    case VK_RWIN:
    case VK_APPS:
    case VK_DIVIDE:
    case VK_NUMLOCK:
      return true;
    default:
      return false;
  }
}

bool dispatchVirtualKey(WORD vk, bool keyUp) noexcept {
  INPUT ev{};
  ev.type = INPUT_KEYBOARD;
  ev.ki.wVk = vk;
  ev.ki.wScan = static_cast<WORD>(MapVirtualKeyW(vk, MAPVK_VK_TO_VSC));
  DWORD flags = keyUp ? KEYEVENTF_KEYUP : 0;
  if (isExtendedVirtualKey(vk)) flags |= KEYEVENTF_EXTENDEDKEY;
  ev.ki.dwFlags = flags;
  return SendInput(1, &ev, sizeof(ev)) == 1;
}

struct ScopedModifierChord {
  std::vector<WORD> pressed;

  explicit ScopedModifierChord(uint32_t mask) {
    if ((mask & kModBitControl) != 0) pressed.push_back(VK_CONTROL);
    if ((mask & kModBitAlt) != 0) pressed.push_back(VK_MENU);
    if ((mask & kModBitShift) != 0) pressed.push_back(VK_SHIFT);
    if ((mask & kModBitMeta) != 0) pressed.push_back(VK_LWIN);
    for (WORD vk : pressed) dispatchVirtualKey(vk, false);
  }
  ScopedModifierChord(const ScopedModifierChord&) = delete;
  ScopedModifierChord& operator=(const ScopedModifierChord&) = delete;
  ~ScopedModifierChord() noexcept {
    for (auto it = pressed.rbegin(); it != pressed.rend(); ++it) {
      dispatchVirtualKey(*it, true);
    }
  }
};

// ============================================================================
// PrintWindow + DWM 边框裁剪 + WIC 异步缩放与 PNG 编码
// ============================================================================

struct CapturedWindowFrame {
  bool ok = false;
  std::vector<uint8_t> png;
  int x = 0;
  int y = 0;
  int width = 0;
  int height = 0;
};

bool encodeBgraToScaledPng(const std::vector<uint8_t>& bgra,
                           int srcWidth,
                           int srcHeight,
                           int32_t maxLongEdge,
                           std::vector<uint8_t>* outPng) {
  ScopedComSession comSession;
  ComPtr<IWICImagingFactory> factory;
  if (FAILED(CoCreateInstance(CLSID_WICImagingFactory,
                              nullptr,
                              CLSCTX_INPROC_SERVER,
                              IID_PPV_ARGS(factory.put()))) ||
      !factory) {
    return false;
  }

  ComPtr<IWICBitmap> sourceBitmap;
  if (FAILED(factory->CreateBitmapFromMemory(static_cast<UINT>(srcWidth),
                                             static_cast<UINT>(srcHeight),
                                             GUID_WICPixelFormat32bppBGRA,
                                             static_cast<UINT>(srcWidth) * 4u,
                                             static_cast<UINT>(bgra.size()),
                                             const_cast<BYTE*>(bgra.data()),
                                             sourceBitmap.put())) ||
      !sourceBitmap) {
    return false;
  }

  const int32_t edgeCap = maxLongEdge > 0 ? std::clamp(maxLongEdge, 320, 2048) : kDefaultMaxLongEdge;
  const int32_t longestEdge = std::max(srcWidth, srcHeight);
  UINT targetW = static_cast<UINT>(srcWidth);
  UINT targetH = static_cast<UINT>(srcHeight);
  IWICBitmapSource* encodeSource = sourceBitmap.get();
  ComPtr<IWICBitmapScaler> scaler;

  if (longestEdge > edgeCap) {
    const double ratio = static_cast<double>(edgeCap) / static_cast<double>(longestEdge);
    targetW = static_cast<UINT>(std::max<long>(1L, std::lround(srcWidth * ratio)));
    targetH = static_cast<UINT>(std::max<long>(1L, std::lround(srcHeight * ratio)));
    if (FAILED(factory->CreateBitmapScaler(scaler.put())) || !scaler) return false;
    if (FAILED(scaler->Initialize(
            sourceBitmap.get(), targetW, targetH, WICBitmapInterpolationModeFant))) {
      return false;
    }
    encodeSource = scaler.get();
  }

  ComPtr<IStream> memStream;
  if (FAILED(CreateStreamOnHGlobal(nullptr, TRUE, memStream.put())) || !memStream) return false;

  ComPtr<IWICBitmapEncoder> encoder;
  if (FAILED(factory->CreateEncoder(GUID_ContainerFormatPng, nullptr, encoder.put())) || !encoder) {
    return false;
  }
  if (FAILED(encoder->Initialize(memStream.get(), WICBitmapEncoderNoCache))) return false;

  ComPtr<IWICBitmapFrameEncode> frameEncode;
  ComPtr<IPropertyBag2> frameProps;
  if (FAILED(encoder->CreateNewFrame(frameEncode.put(), frameProps.put())) || !frameEncode) {
    return false;
  }
  WICPixelFormatGUID pixelFormat = GUID_WICPixelFormat32bppBGRA;
  if (FAILED(frameEncode->Initialize(frameProps.get())) ||
      FAILED(frameEncode->SetSize(targetW, targetH)) ||
      FAILED(frameEncode->SetPixelFormat(&pixelFormat)) ||
      FAILED(frameEncode->WriteSource(encodeSource, nullptr)) ||
      FAILED(frameEncode->Commit()) ||
      FAILED(encoder->Commit())) {
    return false;
  }

  STATSTG streamStat{};
  if (FAILED(memStream->Stat(&streamStat, STATFLAG_NONAME))) return false;
  if (streamStat.cbSize.QuadPart == 0 || streamStat.cbSize.QuadPart > kMaxEncodedPngBytes) {
    return false;
  }
  const ULONG byteLen = static_cast<ULONG>(streamStat.cbSize.QuadPart);
  LARGE_INTEGER seekOrigin{};
  if (FAILED(memStream->Seek(seekOrigin, STREAM_SEEK_SET, nullptr))) return false;
  outPng->resize(byteLen);
  ULONG bytesRead = 0;
  return SUCCEEDED(memStream->Read(outPng->data(), byteLen, &bytesRead)) && bytesRead == byteLen;
}

CapturedWindowFrame captureWindowFrameBlocking(double encodedWindowId, int32_t maxLongEdge) {
  try {
    HWND hwnd = decodeValidHwnd(encodedWindowId);
    if (hwnd == nullptr || IsWindowVisible(hwnd) == FALSE || IsIconic(hwnd) != FALSE ||
        isWindowCloaked(hwnd)) {
      return {};
    }
    DWORD ownerPid = 0;
    GetWindowThreadProcessId(hwnd, &ownerPid);
    if (ownerPid == 0 || ownerPid == GetCurrentProcessId()) return {};

    RECT fullRect{};
    if (GetWindowRect(hwnd, &fullRect) == FALSE) return {};
    const int fullW = fullRect.right - fullRect.left;
    const int fullH = fullRect.bottom - fullRect.top;
    if (fullW < 16 || fullH < 16 || fullW > 16384 || fullH > 16384) return {};

    RECT visibleRect = fullRect;
    if (FAILED(DwmGetWindowAttribute(
            hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &visibleRect, sizeof(visibleRect)))) {
      visibleRect = fullRect;
    }
    const int cropX = std::clamp<int>(visibleRect.left - fullRect.left, 0, fullW - 1);
    const int cropY = std::clamp<int>(visibleRect.top - fullRect.top, 0, fullH - 1);
    const int cropW = std::clamp<int>(visibleRect.right - visibleRect.left, 1, fullW - cropX);
    const int cropH = std::clamp<int>(visibleRect.bottom - visibleRect.top, 1, fullH - cropY);
    if (cropW < 8 || cropH < 8) return {};

    std::vector<uint8_t> croppedBgra;
    bool hasVisiblePixels = false;
    {
      ScopedMemoryDc memDc(CreateCompatibleDC(nullptr));
      if (!memDc) return {};

      BITMAPINFO bmi{};
      bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
      bmi.bmiHeader.biWidth = fullW;
      bmi.bmiHeader.biHeight = -fullH;
      bmi.bmiHeader.biPlanes = 1;
      bmi.bmiHeader.biBitCount = 32;
      bmi.bmiHeader.biCompression = BI_RGB;

      void* dibBits = nullptr;
      ScopedBitmap dibBitmap(
          CreateDIBSection(memDc.dc, &bmi, DIB_RGB_COLORS, &dibBits, nullptr, 0));
      if (!dibBitmap || dibBits == nullptr) return {};

      const ScopedDcSelection selected(memDc.dc, dibBitmap.bitmap);
      BOOL printed = PrintWindow(hwnd, memDc.dc, PW_RENDERFULLCONTENT);
      if (printed == FALSE) printed = PrintWindow(hwnd, memDc.dc, 0);
      if (printed == FALSE) return {};

      const size_t srcStride = static_cast<size_t>(fullW) * 4u;
      const size_t dstStride = static_cast<size_t>(cropW) * 4u;
      croppedBgra.resize(static_cast<size_t>(cropH) * dstStride);
      const auto* srcBase = static_cast<const uint8_t*>(dibBits);

      for (int row = 0; row < cropH; ++row) {
        const uint8_t* srcRow =
            srcBase + static_cast<size_t>(cropY + row) * srcStride + static_cast<size_t>(cropX) * 4u;
        uint8_t* dstRow = croppedBgra.data() + static_cast<size_t>(row) * dstStride;
        std::memcpy(dstRow, srcRow, dstStride);
        for (size_t offset = 0; offset < dstStride; offset += 4u) {
          if ((dstRow[offset] | dstRow[offset + 1] | dstRow[offset + 2]) != 0) {
            hasVisiblePixels = true;
          }
          // PrintWindow 输出的 DIB Alpha 通道可能为 0，统一补全不透明 Alpha 避免 PNG 透明空帧。
          dstRow[offset + 3] = 0xFF;
        }
      }
    }
    if (!hasVisiblePixels) return {};

    CapturedWindowFrame frame{};
    if (!encodeBgraToScaledPng(croppedBgra, cropW, cropH, maxLongEdge, &frame.png) ||
        frame.png.empty()) {
      return {};
    }
    frame.ok = true;
    frame.x = fullRect.left + cropX;
    frame.y = fullRect.top + cropY;
    frame.width = cropW;
    frame.height = cropH;
    return frame;
  } catch (...) {
    return {};
  }
}

napi_value buildCaptureJsObject(napi_env env, const CapturedWindowFrame& frame) noexcept {
  if (!frame.ok || frame.png.empty()) return makeJsNull(env);
  void* copiedData = nullptr;
  napi_value pngBuf = nullptr;
  if (gNapi.create_buffer_copy(env, frame.png.size(), frame.png.data(), &copiedData, &pngBuf) !=
          napi_ok ||
      pngBuf == nullptr) {
    return makeJsNull(env);
  }
  napi_value bounds = nullptr;
  gNapi.create_object(env, &bounds);
  setJsDouble(env, bounds, "x", static_cast<double>(frame.x));
  setJsDouble(env, bounds, "y", static_cast<double>(frame.y));
  setJsDouble(env, bounds, "width", static_cast<double>(frame.width));
  setJsDouble(env, bounds, "height", static_cast<double>(frame.height));

  napi_value result = nullptr;
  gNapi.create_object(env, &result);
  gNapi.set_named_property(env, result, "png", pngBuf);
  gNapi.set_named_property(env, result, "bounds", bounds);
  return result;
}

bool parseCaptureArguments(
    napi_env env, napi_callback_info info, double* outWindowId, int32_t* outMaxLongEdge) noexcept {
  size_t argc = 2;
  napi_value argv[2]{};
  if (gNapi.get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 1 ||
      !readFiniteDouble(env, argv[0], outWindowId)) {
    return false;
  }
  *outMaxLongEdge = kDefaultMaxLongEdge;
  if (argc >= 2) {
    int32_t edge = kDefaultMaxLongEdge;
    if (readInt32(env, argv[1], &edge) && edge > 0) *outMaxLongEdge = edge;
  }
  return true;
}

struct CaptureAsyncJob {
  double windowId = 0.0;
  int32_t maxLongEdge = kDefaultMaxLongEdge;
  CapturedWindowFrame output{};
  napi_deferred deferred = nullptr;
  napi_async_work work = nullptr;
};

void executeCaptureAsync(napi_env, void* rawData) {
  auto* job = static_cast<CaptureAsyncJob*>(rawData);
  job->output = captureWindowFrameBlocking(job->windowId, job->maxLongEdge);
}

void completeCaptureAsync(napi_env env, napi_status status, void* rawData) {
  auto* job = static_cast<CaptureAsyncJob*>(rawData);
  if (status != napi_cancelled) {
    napi_value resolved =
        status == napi_ok ? buildCaptureJsObject(env, job->output) : makeJsNull(env);
    gNapi.resolve_deferred(env, job->deferred, resolved);
  }
  gNapi.delete_async_work(env, job->work);
  delete job;
}

// ============================================================================
// N-API 导出入口实现
// ============================================================================

struct VisibleWindowEntry {
  uintptr_t hwnd = 0;
  DWORD pid = 0;
  std::string appName;
  std::string title;
  RECT bounds{};
  bool isFrontmost = false;
};

BOOL CALLBACK collectVisibleWindows(HWND hwnd, LPARAM param) noexcept {
  try {
    if (IsWindowVisible(hwnd) == FALSE || IsIconic(hwnd) != FALSE || isWindowCloaked(hwnd)) {
      return TRUE;
    }
    const int titleLen = GetWindowTextLengthW(hwnd);
    if (titleLen <= 0) return TRUE;

    RECT bounds{};
    if (FAILED(DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &bounds, sizeof(bounds)))) {
      if (GetWindowRect(hwnd, &bounds) == FALSE) return TRUE;
    }
    if ((bounds.right - bounds.left) < 16 || (bounds.bottom - bounds.top) < 16) return TRUE;

    std::wstring wideTitle(static_cast<size_t>(titleLen) + 1u, L'\0');
    const int written = GetWindowTextW(hwnd, wideTitle.data(), titleLen + 1);
    if (written <= 0) return TRUE;
    wideTitle.resize(static_cast<size_t>(written));

    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    auto* outList = reinterpret_cast<std::vector<VisibleWindowEntry>*>(param);
    outList->push_back(VisibleWindowEntry{
        reinterpret_cast<uintptr_t>(hwnd),
        pid,
        queryProcessFileName(pid),
        convertWideToUtf8(wideTitle),
        bounds,
        hwnd == GetForegroundWindow(),
    });
  } catch (...) {
  }
  return TRUE;
}

napi_value exportCheckPermissions(napi_env env, napi_callback_info) {
  napi_value obj = nullptr;
  gNapi.create_object(env, &obj);
  setJsBool(env, obj, "accessibility", true);
  setJsBool(env, obj, "screenRecording", true);
  setJsBool(env, obj, "elevated", isCurrentProcessElevated());
  return obj;
}

napi_value exportListWindows(napi_env env, napi_callback_info) {
  napi_value array = nullptr;
  gNapi.create_array(env, &array);
  try {
    std::vector<VisibleWindowEntry> entries;
    EnumWindows(collectVisibleWindows, reinterpret_cast<LPARAM>(&entries));
    uint32_t outIndex = 0;
    for (const auto& entry : entries) {
      napi_value item = nullptr;
      gNapi.create_object(env, &item);
      setJsDouble(env, item, "windowId", static_cast<double>(entry.hwnd));
      setJsDouble(env, item, "pid", static_cast<double>(entry.pid));
      setJsUtf8(env, item, "appName", entry.appName);
      setJsUtf8(env, item, "bundleId", entry.appName);
      setJsUtf8(env, item, "title", entry.title);
      setJsDouble(env, item, "layer", 0.0);
      setJsBool(env, item, "isFrontmost", entry.isFrontmost);

      napi_value boundsObj = nullptr;
      gNapi.create_object(env, &boundsObj);
      setJsDouble(env, boundsObj, "x", static_cast<double>(entry.bounds.left));
      setJsDouble(env, boundsObj, "y", static_cast<double>(entry.bounds.top));
      setJsDouble(env, boundsObj, "width", static_cast<double>(entry.bounds.right - entry.bounds.left));
      setJsDouble(env, boundsObj, "height", static_cast<double>(entry.bounds.bottom - entry.bounds.top));
      gNapi.set_named_property(env, item, "bounds", boundsObj);

      gNapi.set_element(env, array, outIndex++, item);
    }
  } catch (...) {
    return array;
  }
  return array;
}

napi_value exportFocusWindow(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2]{};
  if (gNapi.get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 1) {
    return makeJsBool(env, false);
  }
  int32_t pid = 0;
  readInt32(env, argv[0], &pid);
  double wid = 0.0;
  if (argc >= 2) readFiniteDouble(env, argv[1], &wid);
  if (pid <= 0 && wid <= 0.0) return makeJsBool(env, false);
  const DWORD pidArg = pid > 0 ? static_cast<DWORD>(pid) : 0;
  return makeJsBool(env, promoteTargetWindowToForeground(pidArg, wid));
}

napi_value exportCaptureWindowPng(napi_env env, napi_callback_info info) {
  double windowId = 0.0;
  int32_t maxLongEdge = kDefaultMaxLongEdge;
  if (!parseCaptureArguments(env, info, &windowId, &maxLongEdge)) return makeJsNull(env);
  return buildCaptureJsObject(env, captureWindowFrameBlocking(windowId, maxLongEdge));
}

napi_value exportCaptureWindowPngAsync(napi_env env, napi_callback_info info) {
  napi_deferred deferred = nullptr;
  napi_value promise = nullptr;
  if (gNapi.create_promise(env, &deferred, &promise) != napi_ok || promise == nullptr) {
    return makeJsNull(env);
  }
  double windowId = 0.0;
  int32_t maxLongEdge = kDefaultMaxLongEdge;
  if (!parseCaptureArguments(env, info, &windowId, &maxLongEdge)) {
    gNapi.resolve_deferred(env, deferred, makeJsNull(env));
    return promise;
  }

  auto* job = new CaptureAsyncJob{};
  job->windowId = windowId;
  job->maxLongEdge = maxLongEdge;
  job->deferred = deferred;

  napi_value workName = nullptr;
  if (gNapi.create_string_utf8(env, "mydsh:captureWindowPng", NAPI_AUTO_LENGTH, &workName) !=
          napi_ok ||
      gNapi.create_async_work(
          env, nullptr, workName, executeCaptureAsync, completeCaptureAsync, job, &job->work) !=
          napi_ok ||
      gNapi.queue_async_work(env, job->work) != napi_ok) {
    if (job->work != nullptr) gNapi.delete_async_work(env, job->work);
    delete job;
    gNapi.resolve_deferred(env, deferred, makeJsNull(env));
  }
  return promise;
}

napi_value exportGetUiTree(napi_env env, napi_callback_info) {
  napi_value empty = nullptr;
  gNapi.create_array(env, &empty);
  return empty;
}

napi_value exportAxUnsupported(napi_env env, napi_callback_info) {
  return makeJsBool(env, false);
}

napi_value exportGetCursorPosition(napi_env env, napi_callback_info) {
  POINT pos{};
  GetCursorPos(&pos);
  napi_value obj = nullptr;
  gNapi.create_object(env, &obj);
  setJsDouble(env, obj, "x", static_cast<double>(pos.x));
  setJsDouble(env, obj, "y", static_cast<double>(pos.y));
  return obj;
}

napi_value exportMouseMove(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2]{};
  double x = 0.0;
  double y = 0.0;
  if (gNapi.get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 2 ||
      !readFiniteDouble(env, argv[0], &x) || !readFiniteDouble(env, argv[1], &y)) {
    return makeJsBool(env, false);
  }
  return makeJsBool(env, dispatchMouseMove(x, y));
}

napi_value exportMouseClick(napi_env env, napi_callback_info info) {
  try {
    size_t argc = 8;
    napi_value argv[8]{};
    double x = 0.0;
    double y = 0.0;
    double targetWid = 0.0;
    int32_t buttonCode = 0;
    int32_t clickCount = 1;
    int32_t modMask = 0;
    int32_t targetPid = 0;
    if (gNapi.get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 2 ||
        !readFiniteDouble(env, argv[0], &x) || !readFiniteDouble(env, argv[1], &y)) {
      return makeJsBool(env, false);
    }
    if (argc >= 3) readInt32(env, argv[2], &buttonCode);
    if (argc >= 4) readInt32(env, argv[3], &clickCount);
    if (argc >= 5) readInt32(env, argv[4], &modMask);
    if (argc >= 6) readInt32(env, argv[5], &targetPid);
    if (argc >= 7) readFiniteDouble(env, argv[6], &targetWid);
    clickCount = std::clamp(clickCount, 1, 3);

    const DWORD pidGuard = targetPid > 0 ? static_cast<DWORD>(targetPid) : 0;
    if (!guardPointerTargetSafe(x, y, pidGuard, targetWid)) return makeJsBool(env, false);

    DWORD downFlag = MOUSEEVENTF_LEFTDOWN;
    DWORD upFlag = MOUSEEVENTF_LEFTUP;
    if (buttonCode == 1) {
      downFlag = MOUSEEVENTF_RIGHTDOWN;
      upFlag = MOUSEEVENTF_RIGHTUP;
    } else if (buttonCode == 2) {
      downFlag = MOUSEEVENTF_MIDDLEDOWN;
      upFlag = MOUSEEVENTF_MIDDLEUP;
    }

    const ScopedModifierChord heldMods(static_cast<uint32_t>(modMask));
    bool ok = dispatchMouseMove(x, y);
    for (int32_t idx = 0; idx < clickCount && ok; ++idx) {
      INPUT pair[2]{};
      pair[0].type = INPUT_MOUSE;
      pair[0].mi.dwFlags = downFlag;
      pair[1].type = INPUT_MOUSE;
      pair[1].mi.dwFlags = upFlag;
      if (SendInput(2, pair, sizeof(INPUT)) != 2) ok = false;
      if (idx + 1 < clickCount) Sleep(25);
    }
    return makeJsBool(env, ok);
  } catch (...) {
    return makeJsBool(env, false);
  }
}

napi_value exportMouseDrag(napi_env env, napi_callback_info info) {
  try {
    size_t argc = 8;
    napi_value argv[8]{};
    double fromX = 0.0;
    double fromY = 0.0;
    double toX = 0.0;
    double toY = 0.0;
    double targetWid = 0.0;
    int32_t steps = 12;
    int32_t targetPid = 0;
    if (gNapi.get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 4 ||
        !readFiniteDouble(env, argv[0], &fromX) || !readFiniteDouble(env, argv[1], &fromY) ||
        !readFiniteDouble(env, argv[2], &toX) || !readFiniteDouble(env, argv[3], &toY)) {
      return makeJsBool(env, false);
    }
    if (argc >= 5) readInt32(env, argv[4], &steps);
    if (argc >= 6) readInt32(env, argv[5], &targetPid);
    if (argc >= 7) readFiniteDouble(env, argv[6], &targetWid);
    steps = std::clamp(steps, 2, 30);

    const DWORD pidGuard = targetPid > 0 ? static_cast<DWORD>(targetPid) : 0;
    if (!guardPointerTargetSafe(fromX, fromY, pidGuard, targetWid)) return makeJsBool(env, false);
    if (queryRootPidAtPoint(toX, toY) == GetCurrentProcessId()) return makeJsBool(env, false);

    if (!dispatchMouseMove(fromX, fromY)) return makeJsBool(env, false);
    INPUT press{};
    press.type = INPUT_MOUSE;
    press.mi.dwFlags = MOUSEEVENTF_LEFTDOWN;
    if (SendInput(1, &press, sizeof(press)) != 1) return makeJsBool(env, false);

    ScopedLeftButtonHold holdGuard(true);
    bool movedAll = true;
    for (int32_t step = 1; step <= steps && movedAll; ++step) {
      const double t = static_cast<double>(step) / static_cast<double>(steps);
      if (!dispatchMouseMove(fromX + (toX - fromX) * t, fromY + (toY - fromY) * t)) {
        movedAll = false;
      }
      Sleep(8);
    }
    INPUT release{};
    release.type = INPUT_MOUSE;
    release.mi.dwFlags = MOUSEEVENTF_LEFTUP;
    const bool released = SendInput(1, &release, sizeof(release)) == 1;
    holdGuard.dismiss();
    return makeJsBool(env, movedAll && released);
  } catch (...) {
    return makeJsBool(env, false);
  }
}

napi_value exportMouseScroll(napi_env env, napi_callback_info info) {
  try {
    size_t argc = 7;
    napi_value argv[7]{};
    double x = 0.0;
    double y = 0.0;
    double targetWid = 0.0;
    int32_t dx = 0;
    int32_t dy = 0;
    int32_t targetPid = 0;
    if (gNapi.get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 4 ||
        !readFiniteDouble(env, argv[0], &x) || !readFiniteDouble(env, argv[1], &y) ||
        !readInt32(env, argv[2], &dx) || !readInt32(env, argv[3], &dy)) {
      return makeJsBool(env, false);
    }
    if (argc >= 5) readInt32(env, argv[4], &targetPid);
    if (argc >= 6) readFiniteDouble(env, argv[5], &targetWid);

    const DWORD pidGuard = targetPid > 0 ? static_cast<DWORD>(targetPid) : 0;
    if (!guardPointerTargetSafe(x, y, pidGuard, targetWid)) return makeJsBool(env, false);

    bool ok = dispatchMouseMove(x, y);
    if (ok && dy != 0) {
      INPUT vertical{};
      vertical.type = INPUT_MOUSE;
      vertical.mi.dwFlags = MOUSEEVENTF_WHEEL;
      vertical.mi.mouseData = static_cast<DWORD>(negateInt32Safely(dy));
      if (SendInput(1, &vertical, sizeof(vertical)) != 1) ok = false;
    }
    if (ok && dx != 0) {
      INPUT horizontal{};
      horizontal.type = INPUT_MOUSE;
      horizontal.mi.dwFlags = MOUSEEVENTF_HWHEEL;
      horizontal.mi.mouseData = static_cast<DWORD>(dx);
      if (SendInput(1, &horizontal, sizeof(horizontal)) != 1) ok = false;
    }
    return makeJsBool(env, ok);
  } catch (...) {
    return makeJsBool(env, false);
  }
}

napi_value exportKeyTap(napi_env env, napi_callback_info info) {
  try {
    size_t argc = 4;
    napi_value argv[4]{};
    int32_t vk = 0;
    int32_t modMask = 0;
    int32_t targetPid = 0;
    if (gNapi.get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 1 ||
        !readInt32(env, argv[0], &vk) || vk <= 0 || vk > 255) {
      return makeJsBool(env, false);
    }
    if (argc >= 2) readInt32(env, argv[1], &modMask);
    if (argc >= 3) readInt32(env, argv[2], &targetPid);

    const DWORD pidGuard = targetPid > 0 ? static_cast<DWORD>(targetPid) : 0;
    if (!guardKeyboardTargetSafe(pidGuard)) return makeJsBool(env, false);

    const ScopedModifierChord heldMods(static_cast<uint32_t>(modMask));
    const WORD keyWord = static_cast<WORD>(vk);
    bool ok = dispatchVirtualKey(keyWord, false);
    Sleep(12);
    if (!dispatchVirtualKey(keyWord, true)) ok = false;
    return makeJsBool(env, ok);
  } catch (...) {
    return makeJsBool(env, false);
  }
}

bool dispatchUnicodeUnit(char16_t codeUnit) noexcept {
  INPUT pair[2]{};
  pair[0].type = INPUT_KEYBOARD;
  pair[0].ki.wScan = static_cast<WORD>(codeUnit);
  pair[0].ki.dwFlags = KEYEVENTF_UNICODE;
  pair[1].type = INPUT_KEYBOARD;
  pair[1].ki.wScan = static_cast<WORD>(codeUnit);
  pair[1].ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
  return SendInput(2, pair, sizeof(INPUT)) == 2;
}

bool dispatchUtf16SurrogatePair(char16_t highUnit, char16_t lowUnit) noexcept {
  // 非 BMP 字符由 UTF-16 高低代理对组成，必须在单次 SendInput 批次中原子送出。
  INPUT quad[4]{};
  quad[0].type = INPUT_KEYBOARD;
  quad[0].ki.wScan = static_cast<WORD>(highUnit);
  quad[0].ki.dwFlags = KEYEVENTF_UNICODE;
  quad[1].type = INPUT_KEYBOARD;
  quad[1].ki.wScan = static_cast<WORD>(lowUnit);
  quad[1].ki.dwFlags = KEYEVENTF_UNICODE;
  quad[2].type = INPUT_KEYBOARD;
  quad[2].ki.wScan = static_cast<WORD>(highUnit);
  quad[2].ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
  quad[3].type = INPUT_KEYBOARD;
  quad[3].ki.wScan = static_cast<WORD>(lowUnit);
  quad[3].ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
  return SendInput(4, quad, sizeof(INPUT)) == 4;
}

napi_value exportTypeText(napi_env env, napi_callback_info info) {
  try {
    size_t argc = 3;
    napi_value argv[3]{};
    if (gNapi.get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 1) {
      return makeJsBool(env, false);
    }
    int32_t targetPid = 0;
    if (argc >= 2) readInt32(env, argv[1], &targetPid);
    const DWORD pidGuard = targetPid > 0 ? static_cast<DWORD>(targetPid) : 0;
    if (!guardKeyboardTargetSafe(pidGuard)) return makeJsBool(env, false);

    size_t utf16Len = 0;
    if (gNapi.get_value_string_utf16(env, argv[0], nullptr, 0, &utf16Len) != napi_ok) {
      return makeJsBool(env, false);
    }
    if (utf16Len == 0) return makeJsBool(env, true);

    std::vector<char16_t> buffer(utf16Len + 1u, 0);
    if (gNapi.get_value_string_utf16(env, argv[0], buffer.data(), utf16Len + 1u, &utf16Len) !=
        napi_ok) {
      return makeJsBool(env, false);
    }

    bool ok = true;
    for (size_t idx = 0; idx < utf16Len && ok; ++idx) {
      const char16_t ch = buffer[idx];
      if (ch == u'\r' || ch == u'\n') {
        if (ch == u'\r' && idx + 1u < utf16Len && buffer[idx + 1u] == u'\n') ++idx;
        ok = dispatchVirtualKey(VK_RETURN, false);
        Sleep(8);
        if (!dispatchVirtualKey(VK_RETURN, true)) ok = false;
        continue;
      }
      const bool isHighSurrogate = ch >= 0xD800 && ch <= 0xDBFF;
      if (isHighSurrogate && idx + 1u < utf16Len && buffer[idx + 1u] >= 0xDC00 &&
          buffer[idx + 1u] <= 0xDFFF) {
        ok = dispatchUtf16SurrogatePair(ch, buffer[++idx]);
        continue;
      }
      ok = dispatchUnicodeUnit(ch);
    }
    return makeJsBool(env, ok);
  } catch (...) {
    return makeJsBool(env, false);
  }
}

napi_value exportReleaseAllModifiers(napi_env env, napi_callback_info) {
  static constexpr std::array<WORD, 8> kModifierKeys = {
      VK_LSHIFT, VK_RSHIFT, VK_LCONTROL, VK_RCONTROL, VK_LMENU, VK_RMENU, VK_LWIN, VK_RWIN,
  };
  for (WORD vk : kModifierKeys) dispatchVirtualKey(vk, true);
  return makeJsBool(env, true);
}

}  // namespace

NAPI_MODULE_INIT() {
  if (!initializeHostNapiTable()) return nullptr;
  const napi_property_descriptor methods[] = {
      {"checkPermissions", nullptr, exportCheckPermissions, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"requestPermissions", nullptr, exportCheckPermissions, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"listWindows", nullptr, exportListWindows, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"focusWindow", nullptr, exportFocusWindow, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"captureWindowPng", nullptr, exportCaptureWindowPng, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"captureWindowPngAsync", nullptr, exportCaptureWindowPngAsync, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"getUiTree", nullptr, exportGetUiTree, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"axPressAt", nullptr, exportAxUnsupported, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"axSetTextAt", nullptr, exportAxUnsupported, nullptr, nullptr, nullptr, napi_default,
       nullptr},
      {"getCursorPosition", nullptr, exportGetCursorPosition, nullptr, nullptr, nullptr,
       napi_default, nullptr},
      {"mouseMove", nullptr, exportMouseMove, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"mouseClick", nullptr, exportMouseClick, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"mouseDrag", nullptr, exportMouseDrag, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"mouseScroll", nullptr, exportMouseScroll, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"keyTap", nullptr, exportKeyTap, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"typeText", nullptr, exportTypeText, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"releaseAllModifiers", nullptr, exportReleaseAllModifiers, nullptr, nullptr, nullptr,
       napi_default, nullptr},
  };
  gNapi.define_properties(env, exports, std::size(methods), methods);
  return exports;
}
