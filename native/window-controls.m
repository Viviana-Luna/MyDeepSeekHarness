/**
 * macOS 原生窗口控制 Node-API 扩展（运行在 Electron 主进程主线程）：
 * 提供标准红绿灯按钮锚定布局、目录/文件选择 NSOpenPanel 定向取消、进程内 Command+Q 长按状态监听
 * 以及连续超椭圆窗口圆角（kCACornerCurveContinuous）同步。
 *
 * 拥有并负责释放的资源：
 * - 绑定在 NSWindow 上的关联布局/圆角观察者（随显式释放或窗口销毁自动移除通知监听）；
 * - 进程级 Command+Q 本地事件监听、应用失活通知、napi_ref 与 napi_async_context
 *   （由 uninstallCommandQMonitor、重复安装或 napi_add_env_cleanup_hook 统一释放）。
 */
#import <AppKit/AppKit.h>
#import <QuartzCore/QuartzCore.h>
#import <objc/runtime.h>
#include <math.h>
#include <node_api.h>
#include <string.h>

// macOS 标准红绿灯按钮间距（pt）：兼容传统 12pt 与新系统 14pt 按钮尺寸。
static const CGFloat kTrafficLightSpacing = 8.0;
static const double kMaxCornerRadiusPt = 64.0;
static const double kCornerRadiusEpsilon = 0.01;

// ============================================================================
// 通用 N-API 参数校验与窗口句柄解析
// ============================================================================

static napi_value MakeUndefined(napi_env env) {
  napi_value out = NULL;
  napi_get_undefined(env, &out);
  return out;
}

static void PutDoubleProperty(napi_env env, napi_value target, const char *name, double value) {
  napi_value num = NULL;
  napi_create_double(env, value, &num);
  napi_set_named_property(env, target, name, num);
}

static NSWindow *ResolveWindowFromBuffer(napi_env env, napi_value bufferVal) {
  void *rawBytes = NULL;
  size_t byteLen = 0;
  if (![NSThread isMainThread] ||
      napi_get_buffer_info(env, bufferVal, &rawBytes, &byteLen) != napi_ok ||
      byteLen != sizeof(void *)) {
    napi_throw_type_error(env, NULL, "原生窗口控件需要主线程提供有效的窗口句柄。");
    return nil;
  }
  void *targetViewPtr = NULL;
  memcpy(&targetViewPtr, rawBytes, sizeof(targetViewPtr));
  // 仅与本进程 NSApp.windows 现有 contentView 指针逐一比对，绝不直接解引用外部传入地址。
  if (targetViewPtr != NULL) {
    for (NSWindow *candidate in NSApp.windows) {
      if ((__bridge void *)candidate.contentView == targetViewPtr) {
        return candidate;
      }
    }
  }
  napi_throw_error(env, NULL, "原生窗口句柄已失效。");
  return nil;
}

static NSWindow *RequireSingleWindowArgument(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value arg = NULL;
  if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) != napi_ok || argc != 1) {
    napi_throw_type_error(env, NULL, "原生窗口控件需要主线程提供有效的窗口句柄。");
    return nil;
  }
  return ResolveWindowFromBuffer(env, arg);
}

static BOOL IsWindowFullScreen(NSWindow *window) {
  return window != nil && (window.styleMask & NSWindowStyleMaskFullScreen) != 0;
}

// ============================================================================
// 标准红绿灯按钮锚定布局与读取
// ============================================================================

static BOOL IsOwnedStandardButton(NSButton *button, NSWindow *window) {
  return button != nil && button.superview != nil && button.superview.window == window;
}

static NSArray<NSButton *> *CollectStandardButtons(NSWindow *window) {
  NSButton *closeBtn = [window standardWindowButton:NSWindowCloseButton];
  NSButton *miniBtn = [window standardWindowButton:NSWindowMiniaturizeButton];
  NSButton *zoomBtn = [window standardWindowButton:NSWindowZoomButton];
  if (!IsOwnedStandardButton(closeBtn, window) ||
      !IsOwnedStandardButton(miniBtn, window) ||
      !IsOwnedStandardButton(zoomBtn, window)) {
    return @[];
  }
  return @[closeBtn, miniBtn, zoomBtn];
}

static NSRect ReadButtonTopDownRect(NSWindow *window, NSButton *button) {
  NSRect winRect = [button.superview convertRect:button.frame toView:nil];
  CGFloat topY = NSHeight(window.frame) - NSMaxY(winRect);
  return NSMakeRect(NSMinX(winRect), topY, NSWidth(winRect), NSHeight(winRect));
}

static BOOL CaptureCurrentAnchorPoint(NSWindow *window, NSPoint *outTopLeft) {
  NSButton *lead = CollectStandardButtons(window).firstObject;
  if (lead == nil) return NO;
  NSRect rect = ReadButtonTopDownRect(window, lead);
  *outTopLeft = rect.origin;
  return YES;
}

static char kTrafficLightAnchorKey;

@interface MyDSHTrafficLightAnchor : NSObject {
  __weak NSWindow *_window;
  NSPoint _topLeftAnchor;
  BOOL _relayoutInProgress;
}
- (instancetype)initWithWindow:(NSWindow *)window anchor:(NSPoint)topLeft;
- (void)updateAnchor:(NSPoint)topLeft;
- (void)relayoutButtons:(NSNotification *)notification;
@end

@implementation MyDSHTrafficLightAnchor

- (instancetype)initWithWindow:(NSWindow *)window anchor:(NSPoint)topLeft {
  self = [super init];
  if (self == nil) return nil;
  _window = window;
  // 按窗口左上角坐标系保存锚点，避免系统 sheet 挂载/重建标题栏容器后按钮相对坐标偏移。
  _topLeftAnchor = topLeft;
  NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
  for (NSButton *btn in CollectStandardButtons(window)) {
    btn.postsFrameChangedNotifications = YES;
    [center addObserver:self
               selector:@selector(relayoutButtons:)
                   name:NSViewFrameDidChangeNotification
                 object:btn];
  }
  // AppKit 在显示切换、外观变化或全屏退出后可能重排标题栏控件，需同步复核锚点。
  [center addObserver:self
             selector:@selector(relayoutButtons:)
                 name:NSWindowDidUpdateNotification
               object:window];
  [self relayoutButtons:nil];
  return self;
}

- (void)updateAnchor:(NSPoint)topLeft {
  _topLeftAnchor = topLeft;
  [self relayoutButtons:nil];
}

- (void)relayoutButtons:(NSNotification *)notification {
  (void)notification;
  NSWindow *win = _window;
  if (win == nil || _relayoutInProgress || IsWindowFullScreen(win)) return;
  NSArray<NSButton *> *buttons = CollectStandardButtons(win);
  if (buttons.count != 3) return;
  _relayoutInProgress = YES;
  @try {
    CGFloat cursorX = _topLeftAnchor.x;
    CGFloat winHeight = NSHeight(win.frame);
    for (NSButton *btn in buttons) {
      if (!IsOwnedStandardButton(btn, win)) break;
      CGFloat btnW = NSWidth(btn.frame);
      CGFloat btnH = NSHeight(btn.frame);
      NSRect winTarget = NSMakeRect(cursorX, winHeight - _topLeftAnchor.y - btnH, btnW, btnH);
      NSPoint localOrigin = [btn.superview convertRect:winTarget fromView:nil].origin;
      if (!NSEqualPoints(btn.frame.origin, localOrigin)) {
        [btn setFrameOrigin:localOrigin];
      }
      cursorX += btnW + kTrafficLightSpacing;
    }
  } @finally {
    _relayoutInProgress = NO;
  }
}

- (void)dealloc {
  [NSNotificationCenter.defaultCenter removeObserver:self];
}

@end

static napi_value ExportCompactTrafficLights(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3] = {NULL, NULL, NULL};
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok ||
      (argc != 1 && argc != 3)) {
    napi_throw_type_error(env, NULL, "红绿灯布局需要提供窗口句柄或窗口句柄与坐标。");
    return NULL;
  }
  NSWindow *win = ResolveWindowFromBuffer(env, argv[0]);
  if (win == nil) return NULL;

  NSPoint anchor = NSZeroPoint;
  BOOL hasAnchor = NO;
  if (argc == 3) {
    double x = 0.0;
    double y = 0.0;
    if (napi_get_value_double(env, argv[1], &x) != napi_ok ||
        napi_get_value_double(env, argv[2], &y) != napi_ok ||
        !isfinite(x) || !isfinite(y) ||
        x < 0.0 || y < 0.0 ||
        x > NSWidth(win.frame) || y > NSHeight(win.frame)) {
      napi_throw_type_error(env, NULL, "红绿灯锚点坐标必须位于窗口有效范围内。");
      return NULL;
    }
    anchor = NSMakePoint((CGFloat)x, (CGFloat)y);
    hasAnchor = YES;
  } else {
    hasAnchor = CaptureCurrentAnchorPoint(win, &anchor);
  }

  MyDSHTrafficLightAnchor *controller = objc_getAssociatedObject(win, &kTrafficLightAnchorKey);
  if (controller == nil) {
    if (hasAnchor && CollectStandardButtons(win).count == 3) {
      controller = [[MyDSHTrafficLightAnchor alloc] initWithWindow:win anchor:anchor];
      objc_setAssociatedObject(
          win, &kTrafficLightAnchorKey, controller, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    }
  } else if (argc == 3) {
    [controller updateAnchor:anchor];
  } else {
    [controller relayoutButtons:nil];
  }
  return MakeUndefined(env);
}

static napi_value ExportReadTrafficLightLayout(napi_env env, napi_callback_info info) {
  NSWindow *win = RequireSingleWindowArgument(env, info);
  if (win == nil) return NULL;
  napi_value array = NULL;
  napi_create_array(env, &array);
  uint32_t idx = 0;
  for (NSButton *btn in CollectStandardButtons(win)) {
    NSRect rect = ReadButtonTopDownRect(win, btn);
    napi_value item = NULL;
    napi_create_object(env, &item);
    PutDoubleProperty(env, item, "x", rect.origin.x);
    PutDoubleProperty(env, item, "y", rect.origin.y);
    PutDoubleProperty(env, item, "width", rect.size.width);
    PutDoubleProperty(env, item, "height", rect.size.height);
    napi_set_element(env, array, idx++, item);
  }
  return array;
}

// ============================================================================
// 目录 / 文件选择 sheet 定向取消
// ============================================================================

static void DismissScopedOpenSheet(NSWindow *window, BOOL wantDirectories, BOOL wantFiles) {
  NSWindow *attached = window.attachedSheet;
  // 按选择器模式严格匹配，防止目录选择超时误取消文件/保存面板，或反向误伤。
  if (![attached isKindOfClass:NSOpenPanel.class]) return;
  NSOpenPanel *panel = (NSOpenPanel *)attached;
  if (panel.canChooseDirectories == wantDirectories && panel.canChooseFiles == wantFiles) {
    [panel cancel:nil];
  }
}

static napi_value ExportCancelDirectorySheet(napi_env env, napi_callback_info info) {
  NSWindow *win = RequireSingleWindowArgument(env, info);
  if (win == nil) return NULL;
  DismissScopedOpenSheet(win, YES, NO);
  return MakeUndefined(env);
}

static napi_value ExportCancelFileSheet(napi_env env, napi_callback_info info) {
  NSWindow *win = RequireSingleWindowArgument(env, info);
  if (win == nil) return NULL;
  DismissScopedOpenSheet(win, NO, YES);
  return MakeUndefined(env);
}

// ============================================================================
// 进程内 Command+Q 长按退出状态监听
// ============================================================================

static BOOL HasOnlyCommandModifier(NSEventModifierFlags flags) {
  const NSEventModifierFlags mask = NSEventModifierFlagCommand | NSEventModifierFlagShift |
                                    NSEventModifierFlagOption | NSEventModifierFlagControl;
  return (flags & mask) == NSEventModifierFlagCommand;
}

static BOOL IsLetterQEvent(NSEvent *event) {
  NSString *chars = event.charactersIgnoringModifiers;
  return chars != nil && [chars.lowercaseString isEqualToString:@"q"];
}

@interface MyDSHCommandQWatcher : NSObject {
  napi_env _env;
  napi_ref _handlerRef;
  napi_async_context _asyncCtx;
  BOOL _hasCleanupHook;
  id _localMonitor;
  id _resignToken;
  BOOL _holding;
  unsigned short _heldKeyCode;
}
- (instancetype)initWithEnv:(napi_env)env handler:(napi_value)handler;
- (NSEvent *)handleLocalEvent:(NSEvent *)event;
- (void)handleApplicationResignActive;
- (BOOL)dispatchPhaseToJs:(const char *)phase;
- (void)teardownWithEnvCleanup:(BOOL)fromCleanupHook;
@end

static MyDSHCommandQWatcher *gCommandQWatcher = nil;

static void OnNodeEnvCleanupCommandQWatcher(void *arg) {
  MyDSHCommandQWatcher *watcher = (__bridge MyDSHCommandQWatcher *)arg;
  if (watcher == nil) return;
  [watcher teardownWithEnvCleanup:YES];
  if (gCommandQWatcher == watcher) {
    gCommandQWatcher = nil;
  }
}

@implementation MyDSHCommandQWatcher

- (instancetype)initWithEnv:(napi_env)env handler:(napi_value)handler {
  self = [super init];
  if (self == nil) return nil;
  _env = env;

  if (napi_create_reference(env, handler, 1, &_handlerRef) != napi_ok) {
    _env = NULL;
    _handlerRef = NULL;
    return nil;
  }
  napi_value resourceLabel = NULL;
  if (napi_create_string_utf8(env, "mydsh.command_q_monitor", NAPI_AUTO_LENGTH, &resourceLabel) !=
          napi_ok ||
      napi_async_init(env, NULL, resourceLabel, &_asyncCtx) != napi_ok) {
    napi_delete_reference(env, _handlerRef);
    _handlerRef = NULL;
    _asyncCtx = NULL;
    _env = NULL;
    return nil;
  }
  if (napi_add_env_cleanup_hook(env, OnNodeEnvCleanupCommandQWatcher, (__bridge void *)self) ==
      napi_ok) {
    _hasCleanupHook = YES;
  }

  __weak MyDSHCommandQWatcher *weakSelf = self;
  const NSEventMask mask = NSEventMaskKeyDown | NSEventMaskKeyUp | NSEventMaskFlagsChanged;
  _localMonitor = [NSEvent
      addLocalMonitorForEventsMatchingMask:mask
                                   handler:^NSEvent *(NSEvent *event) {
                                     MyDSHCommandQWatcher *strongSelf = weakSelf;
                                     return strongSelf != nil ? [strongSelf handleLocalEvent:event]
                                                              : event;
                                   }];
  _resignToken = [NSNotificationCenter.defaultCenter
      addObserverForName:NSApplicationDidResignActiveNotification
                  object:NSApp
                   queue:NSOperationQueue.mainQueue
              usingBlock:^(__unused NSNotification *note) {
                MyDSHCommandQWatcher *strongSelf = weakSelf;
                if (strongSelf != nil) [strongSelf handleApplicationResignActive];
              }];
  return self;
}

- (NSEvent *)handleLocalEvent:(NSEvent *)event {
  switch (event.type) {
    case NSEventTypeKeyDown: {
      if (!HasOnlyCommandModifier(event.modifierFlags) || !IsLetterQEvent(event)) {
        return event;
      }
      if (!_holding) {
        if (![self dispatchPhaseToJs:"down"]) return event;
        _holding = YES;
        _heldKeyCode = event.keyCode;
        return nil;
      }
      [self dispatchPhaseToJs:"repeat"];
      return nil;
    }
    case NSEventTypeKeyUp: {
      if (_holding && (event.keyCode == _heldKeyCode || IsLetterQEvent(event))) {
        _holding = NO;
        [self dispatchPhaseToJs:"up"];
        return nil;
      }
      return event;
    }
    case NSEventTypeFlagsChanged: {
      if (_holding && (event.modifierFlags & NSEventModifierFlagCommand) == 0) {
        _holding = NO;
        [self dispatchPhaseToJs:"cancel"];
      }
      return event;
    }
    default:
      return event;
  }
}

- (void)handleApplicationResignActive {
  if (!_holding) return;
  _holding = NO;
  [self dispatchPhaseToJs:"cancel"];
}

- (BOOL)dispatchPhaseToJs:(const char *)phase {
  if (_env == NULL || _handlerRef == NULL || _asyncCtx == NULL) return NO;
  napi_handle_scope scope = NULL;
  if (napi_open_handle_scope(_env, &scope) != napi_ok || scope == NULL) return NO;

  BOOL consumed = NO;
  napi_value fn = NULL;
  napi_value globalObj = NULL;
  napi_value phaseArg = NULL;
  napi_value jsRet = NULL;
  if (napi_get_reference_value(_env, _handlerRef, &fn) == napi_ok &&
      napi_get_global(_env, &globalObj) == napi_ok &&
      napi_create_string_utf8(_env, phase, NAPI_AUTO_LENGTH, &phaseArg) == napi_ok) {
    // AppKit 原生事件回调不在 JS 调用栈内，使用 napi_make_callback 确保微任务队列与异步上下文被正确冲刷。
    napi_status st = napi_make_callback(_env, _asyncCtx, globalObj, fn, 1, &phaseArg, &jsRet);
    if (st == napi_pending_exception) {
      napi_value ignored = NULL;
      napi_get_and_clear_last_exception(_env, &ignored);
    } else if (st == napi_ok && jsRet != NULL) {
      bool flag = false;
      if (napi_get_value_bool(_env, jsRet, &flag) == napi_ok) {
        consumed = flag ? YES : NO;
      }
    }
  }
  napi_close_handle_scope(_env, scope);
  return consumed;
}

- (void)teardownWithEnvCleanup:(BOOL)fromCleanupHook {
  _holding = NO;
  if (_localMonitor != nil) {
    [NSEvent removeMonitor:_localMonitor];
    _localMonitor = nil;
  }
  if (_resignToken != nil) {
    [NSNotificationCenter.defaultCenter removeObserver:_resignToken];
    _resignToken = nil;
  }
  napi_env env = _env;
  napi_ref handlerRef = _handlerRef;
  napi_async_context asyncCtx = _asyncCtx;
  BOOL hasHook = _hasCleanupHook;
  _env = NULL;
  _handlerRef = NULL;
  _asyncCtx = NULL;
  _hasCleanupHook = NO;

  if (env != NULL) {
    if (hasHook && !fromCleanupHook) {
      napi_remove_env_cleanup_hook(env, OnNodeEnvCleanupCommandQWatcher, (__bridge void *)self);
    }
    if (asyncCtx != NULL) napi_async_destroy(env, asyncCtx);
    if (handlerRef != NULL) napi_delete_reference(env, handlerRef);
  }
}

- (void)dealloc {
  [self teardownWithEnvCleanup:NO];
}

@end

static napi_value ExportInstallCommandQMonitor(napi_env env, napi_callback_info info) {
  if (![NSThread isMainThread]) {
    napi_throw_error(env, NULL, "安装 Command+Q 监听器必须在主线程执行。");
    return NULL;
  }
  size_t argc = 1;
  napi_value arg = NULL;
  napi_valuetype argType = napi_undefined;
  if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) != napi_ok || argc != 1 ||
      napi_typeof(env, arg, &argType) != napi_ok || argType != napi_function) {
    napi_throw_type_error(env, NULL, "安装 Command+Q 监听器需要提供回调函数。");
    return NULL;
  }
  if (gCommandQWatcher != nil) {
    [gCommandQWatcher teardownWithEnvCleanup:NO];
    gCommandQWatcher = nil;
  }
  MyDSHCommandQWatcher *watcher = [[MyDSHCommandQWatcher alloc] initWithEnv:env handler:arg];
  if (watcher == nil) {
    napi_throw_error(env, NULL, "无法创建 Command+Q 监听器。");
    return NULL;
  }
  gCommandQWatcher = watcher;
  return MakeUndefined(env);
}

static napi_value ExportUninstallCommandQMonitor(napi_env env, napi_callback_info info) {
  (void)info;
  if (![NSThread isMainThread]) {
    napi_throw_error(env, NULL, "卸载 Command+Q 监听器必须在主线程执行。");
    return NULL;
  }
  if (gCommandQWatcher != nil) {
    [gCommandQWatcher teardownWithEnvCleanup:NO];
    gCommandQWatcher = nil;
  }
  return MakeUndefined(env);
}

// ============================================================================
// 连续超椭圆窗口圆角管理（kCACornerCurveContinuous）
// ============================================================================

static char kCornerRadiusKeeperKey;

@interface MyDSHCornerRadiusKeeper : NSObject {
  __weak NSWindow *_window;
  CGFloat _normalRadius;
}
- (instancetype)initWithWindow:(NSWindow *)window radius:(CGFloat)radius;
- (void)updateTargetRadius:(CGFloat)radius;
- (void)syncLayerWithForcedShadowRefresh:(BOOL)forceShadow;
- (void)onWindowNotification:(NSNotification *)notification;
- (void)detachAndClear;
@end

@implementation MyDSHCornerRadiusKeeper

- (instancetype)initWithWindow:(NSWindow *)window radius:(CGFloat)radius {
  self = [super init];
  if (self == nil) return nil;
  _window = window;
  _normalRadius = radius;

  NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
  NSArray<NSNotificationName> *events = @[
    NSWindowDidEnterFullScreenNotification,
    NSWindowWillExitFullScreenNotification,
    NSWindowDidExitFullScreenNotification,
    NSWindowDidResizeNotification,
    NSWindowDidUpdateNotification,
  ];
  for (NSNotificationName eventName in events) {
    [center addObserver:self selector:@selector(onWindowNotification:) name:eventName object:window];
  }
  [self syncLayerWithForcedShadowRefresh:NO];
  return self;
}

- (void)updateTargetRadius:(CGFloat)radius {
  // 全屏态中上层同步传入的 0 仅用于卸除当前圆角，保留非全屏目标半径以便退出全屏后立刻恢复。
  if (radius > 0.0 || !IsWindowFullScreen(_window)) {
    _normalRadius = radius;
  }
  [self syncLayerWithForcedShadowRefresh:NO];
}

- (void)syncLayerWithForcedShadowRefresh:(BOOL)forceShadow {
  NSWindow *win = _window;
  if (win == nil) return;
  NSView *content = win.contentView;
  if (content == nil) return;

  CGFloat effective = IsWindowFullScreen(win) ? 0.0 : _normalRadius;
  BOOL shouldClip = effective > 0.0;
  if (shouldClip && !content.wantsLayer) {
    content.wantsLayer = YES;
  }
  CALayer *layer = content.layer;
  if (layer == nil) return;

  BOOL mutated = NO;
  if (fabs(layer.cornerRadius - effective) > kCornerRadiusEpsilon) {
    layer.cornerRadius = effective;
    mutated = YES;
  }
  if (shouldClip && ![layer.cornerCurve isEqualToString:kCACornerCurveContinuous]) {
    layer.cornerCurve = kCACornerCurveContinuous;
    mutated = YES;
  }
  if (layer.masksToBounds != shouldClip) {
    layer.masksToBounds = shouldClip;
    mutated = YES;
  }
  if (mutated || forceShadow) {
    [win invalidateShadow];
  }
}

- (void)onWindowNotification:(NSNotification *)notification {
  BOOL exitedFullScreen =
      notification != nil &&
      [notification.name isEqualToString:NSWindowDidExitFullScreenNotification];
  [self syncLayerWithForcedShadowRefresh:exitedFullScreen];
  if (exitedFullScreen) {
    // Electron 在同一退出全屏通知轮次里会重写 styleMask，延后一拍在主队列复核圆角并重算阴影轮廓。
    __weak MyDSHCornerRadiusKeeper *weakSelf = self;
    dispatch_async(dispatch_get_main_queue(), ^{
      MyDSHCornerRadiusKeeper *strongSelf = weakSelf;
      if (strongSelf != nil) [strongSelf syncLayerWithForcedShadowRefresh:YES];
    });
  }
}

- (void)detachAndClear {
  [NSNotificationCenter.defaultCenter removeObserver:self];
  NSWindow *win = _window;
  _normalRadius = 0.0;
  if (win != nil) {
    CALayer *layer = win.contentView.layer;
    if (layer != nil) {
      BOOL hadClipping = layer.cornerRadius != 0.0 || layer.masksToBounds;
      layer.cornerRadius = 0.0;
      layer.masksToBounds = NO;
      if (hadClipping) [win invalidateShadow];
    }
  }
  _window = nil;
}

- (void)dealloc {
  [NSNotificationCenter.defaultCenter removeObserver:self];
}

@end

static napi_value ExportSetCornerRadius(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2] = {NULL, NULL};
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc != 2) {
    napi_throw_type_error(env, NULL, "设置窗口圆角需要提供窗口句柄与半径数值。");
    return NULL;
  }
  NSWindow *win = ResolveWindowFromBuffer(env, argv[0]);
  if (win == nil) return NULL;

  double radius = 0.0;
  if (napi_get_value_double(env, argv[1], &radius) != napi_ok ||
      !isfinite(radius) || radius < 0.0 || radius > kMaxCornerRadiusPt) {
    napi_throw_type_error(env, NULL, "窗口圆角半径必须位于 0 到 64 pt 之间。");
    return NULL;
  }

  MyDSHCornerRadiusKeeper *keeper = objc_getAssociatedObject(win, &kCornerRadiusKeeperKey);
  if (keeper == nil) {
    keeper = [[MyDSHCornerRadiusKeeper alloc] initWithWindow:win radius:(CGFloat)radius];
    objc_setAssociatedObject(
        win, &kCornerRadiusKeeperKey, keeper, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
  } else {
    [keeper updateTargetRadius:(CGFloat)radius];
  }
  return MakeUndefined(env);
}

static napi_value ExportDisposeCornerRadius(napi_env env, napi_callback_info info) {
  NSWindow *win = RequireSingleWindowArgument(env, info);
  if (win == nil) return NULL;
  MyDSHCornerRadiusKeeper *keeper = objc_getAssociatedObject(win, &kCornerRadiusKeeperKey);
  if (keeper != nil) {
    [keeper detachAndClear];
    objc_setAssociatedObject(win, &kCornerRadiusKeeperKey, nil, OBJC_ASSOCIATION_ASSIGN);
  }
  return MakeUndefined(env);
}

static napi_value ExportReadCornerRadius(napi_env env, napi_callback_info info) {
  NSWindow *win = RequireSingleWindowArgument(env, info);
  if (win == nil) return NULL;
  CALayer *layer = win.contentView.layer;
  double radius = (layer != nil && layer.masksToBounds) ? (double)layer.cornerRadius : 0.0;
  napi_value out = NULL;
  napi_create_double(env, radius, &out);
  return out;
}

// ============================================================================
// 模块导出注册
// ============================================================================

static napi_value RegisterWindowControlsModule(napi_env env, napi_value exports) {
  const napi_property_descriptor methods[] = {
      {"compact", NULL, ExportCompactTrafficLights, NULL, NULL, NULL, napi_default, NULL},
      {"readLayout", NULL, ExportReadTrafficLightLayout, NULL, NULL, NULL, napi_default, NULL},
      {"cancelDirectorySheet", NULL, ExportCancelDirectorySheet, NULL, NULL, NULL, napi_default,
       NULL},
      {"cancelFileSheet", NULL, ExportCancelFileSheet, NULL, NULL, NULL, napi_default, NULL},
      {"installCommandQMonitor", NULL, ExportInstallCommandQMonitor, NULL, NULL, NULL, napi_default,
       NULL},
      {"uninstallCommandQMonitor", NULL, ExportUninstallCommandQMonitor, NULL, NULL, NULL,
       napi_default, NULL},
      {"setCornerRadius", NULL, ExportSetCornerRadius, NULL, NULL, NULL, napi_default, NULL},
      {"disposeCornerRadius", NULL, ExportDisposeCornerRadius, NULL, NULL, NULL, napi_default,
       NULL},
      {"readCornerRadius", NULL, ExportReadCornerRadius, NULL, NULL, NULL, napi_default, NULL},
  };
  napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods);
  return exports;
}

NAPI_MODULE(window_controls, RegisterWindowControlsModule)
