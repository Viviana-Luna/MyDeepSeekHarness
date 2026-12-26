#import <AppKit/AppKit.h>
#import <QuartzCore/QuartzCore.h>
#import <objc/runtime.h>
#include <math.h>
#include <node_api.h>
#include <string.h>

// 对齐 macOS 标准红绿灯间距（经典系统 12pt+8pt=20pt，macOS 27 14pt+8pt=22pt）。
static const CGFloat kTrafficLightGap = 8.0;

static NSWindow *WindowFromValue(napi_env env, napi_value handle) {
  void *data = NULL;
  size_t length = 0;
  if (![NSThread isMainThread]
      || napi_get_buffer_info(env, handle, &data, &length) != napi_ok
      || length != sizeof(void *)) {
    napi_throw_type_error(env, NULL, "原生窗口控件需要主线程提供有效的窗口句柄。");
    return nil;
  }
  void *view = NULL;
  memcpy(&view, data, sizeof(view));
  // 仅匹配本进程现存窗口，不解引用调用方提供的指针。
  for (NSWindow *window in NSApp.windows) {
    if (view && (__bridge void *)window.contentView == view) return window;
  }
  napi_throw_error(env, NULL, "原生窗口句柄已失效。");
  return nil;
}

static NSWindow *WindowFromHandle(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value handle;
  if (napi_get_cb_info(env, info, &argc, &handle, NULL, NULL) != napi_ok || argc != 1) {
    napi_throw_type_error(env, NULL, "原生窗口控件需要主线程提供有效的窗口句柄。");
    return nil;
  }
  return WindowFromValue(env, handle);
}

static BOOL ButtonBelongsToWindow(NSButton *button, NSWindow *window) {
  return button != nil && button.superview != nil && button.superview.window == window;
}

static NSArray<NSButton *> *WindowButtons(NSWindow *window) {
  NSButton *close = [window standardWindowButton:NSWindowCloseButton];
  NSButton *minimize = [window standardWindowButton:NSWindowMiniaturizeButton];
  NSButton *zoom = [window standardWindowButton:NSWindowZoomButton];
  if (!ButtonBelongsToWindow(close, window)
      || !ButtonBelongsToWindow(minimize, window)
      || !ButtonBelongsToWindow(zoom, window)) {
    return @[];
  }
  return @[close, minimize, zoom];
}

static BOOL ReadCurrentTopLeft(NSWindow *window, NSPoint *outPoint) {
  NSButton *first = WindowButtons(window).firstObject;
  if (!first) return NO;
  NSRect frame = [first.superview convertRect:first.frame toView:nil];
  *outPoint = NSMakePoint(NSMinX(frame), NSHeight(window.frame) - NSMaxY(frame));
  return YES;
}

@interface DSHCompactWindowButtons : NSObject {
  __weak NSWindow *_window;
  BOOL _adjusting;
  NSPoint _topLeft;
}
- (instancetype)initWithWindow:(NSWindow *)window anchor:(NSPoint)topLeft;
- (void)setAnchor:(NSPoint)topLeft;
- (void)layout:(NSNotification *)notification;
@end

@implementation DSHCompactWindowButtons
- (instancetype)initWithWindow:(NSWindow *)window anchor:(NSPoint)topLeft {
  if ((self = [super init])) {
    _window = window;
    // 使用窗口坐标固定锚点；系统 sheet 会重建或移动按钮所在的标题栏容器。
    _topLeft = topLeft;
    NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
    for (NSButton *button in WindowButtons(window)) {
      button.postsFrameChangedNotifications = YES;
      [center addObserver:self selector:@selector(layout:)
                     name:NSViewFrameDidChangeNotification object:button];
    }
    // AppKit 可在显示、换肤或全屏切换时重建按钮布局。
    [center addObserver:self selector:@selector(layout:)
                   name:NSWindowDidUpdateNotification object:window];
    [self layout:nil];
  }
  return self;
}
- (void)setAnchor:(NSPoint)topLeft {
  _topLeft = topLeft;
  [self layout:nil];
}
- (void)layout:(NSNotification *)notification {
  (void)notification;
  NSWindow *window = _window;
  if (!window || _adjusting || (window.styleMask & NSWindowStyleMaskFullScreen)) return;
  NSArray<NSButton *> *buttons = WindowButtons(window);
  if (buttons.count != 3) return;
  _adjusting = YES;
  @try {
    CGFloat x = _topLeft.x;
    for (NSButton *button in buttons) {
      if (!ButtonBelongsToWindow(button, window)) break;
      NSRect target = NSMakeRect(x, NSHeight(window.frame) - _topLeft.y - NSHeight(button.frame),
                                NSWidth(button.frame), NSHeight(button.frame));
      NSPoint origin = [button.superview convertRect:target fromView:nil].origin;
      if (!NSEqualPoints(button.frame.origin, origin)) {
        [button setFrameOrigin:origin];
      }
      x += NSWidth(button.frame) + kTrafficLightGap;
    }
  } @finally {
    _adjusting = NO;
  }
}
- (void)dealloc {
  [NSNotificationCenter.defaultCenter removeObserver:self];
}
@end

static napi_value Compact(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok
      || (argc != 1 && argc != 3)) {
    napi_throw_type_error(env, NULL, "红绿灯布局需要提供窗口句柄或窗口句柄与坐标。");
    return NULL;
  }
  NSWindow *window = WindowFromValue(env, argv[0]);
  if (!window) return NULL;
  NSPoint anchor = NSZeroPoint;
  BOOL hasAnchor = NO;
  if (argc == 3) {
    double x = 0;
    double y = 0;
    if (napi_get_value_double(env, argv[1], &x) != napi_ok
        || napi_get_value_double(env, argv[2], &y) != napi_ok
        || !isfinite(x) || !isfinite(y)
        || x < 0 || y < 0
        || x > NSWidth(window.frame) || y > NSHeight(window.frame)) {
      napi_throw_type_error(env, NULL, "红绿灯锚点坐标必须位于窗口有效范围内。");
      return NULL;
    }
    anchor = NSMakePoint((CGFloat)x, (CGFloat)y);
    hasAnchor = YES;
  } else {
    hasAnchor = ReadCurrentTopLeft(window, &anchor);
  }
  static char observerKey;
  DSHCompactWindowButtons *observer = objc_getAssociatedObject(window, &observerKey);
  if (!observer) {
    if (hasAnchor && WindowButtons(window).count == 3) {
      observer = [[DSHCompactWindowButtons alloc] initWithWindow:window anchor:anchor];
      objc_setAssociatedObject(window, &observerKey, observer, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    }
  } else if (argc == 3) {
    [observer setAnchor:anchor];
  } else {
    [observer layout:nil];
  }
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

static napi_value ReadLayout(napi_env env, napi_callback_info info) {
  NSWindow *window = WindowFromHandle(env, info);
  if (!window) return NULL;
  napi_value result;
  napi_create_array(env, &result);
  uint32_t index = 0;
  for (NSButton *button in WindowButtons(window)) {
    NSRect frame = [button.superview convertRect:button.frame toView:nil];
    const char *keys[] = {"x", "y", "width", "height"};
    double values[] = {NSMinX(frame), NSHeight(window.frame) - NSMaxY(frame),
                       NSWidth(frame), NSHeight(frame)};
    napi_value item;
    napi_create_object(env, &item);
    for (size_t i = 0; i < 4; i++) {
      napi_value value;
      napi_create_double(env, values[i], &value);
      napi_set_named_property(env, item, keys[i], value);
    }
    napi_set_element(env, result, index++, item);
  }
  return result;
}

static napi_value CancelDirectorySheet(napi_env env, napi_callback_info info) {
  NSWindow *window = WindowFromHandle(env, info);
  if (!window) return NULL;
  NSWindow *sheet = window.attachedSheet;
  // 系统能力请求只拥有目录选择，不得连带取消图片附件或保存对话框。
  if ([sheet isKindOfClass:NSOpenPanel.class]) {
    NSOpenPanel *panel = (NSOpenPanel *)sheet;
    if (panel.canChooseDirectories && !panel.canChooseFiles) [panel cancel:nil];
  }
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

static napi_value CancelFileSheet(napi_env env, napi_callback_info info) {
  NSWindow *window = WindowFromHandle(env, info);
  if (!window) return NULL;
  NSWindow *sheet = window.attachedSheet;
  // 仅取消连接模块当前发起的纯文件选择 sheet，不影响目录选择或保存对话框。
  if ([sheet isKindOfClass:NSOpenPanel.class]) {
    NSOpenPanel *panel = (NSOpenPanel *)sheet;
    if (panel.canChooseFiles && !panel.canChooseDirectories) [panel cancel:nil];
  }
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

static BOOL IsPlainCommandModifier(NSEventModifierFlags flags) {
  NSEventModifierFlags relevant = NSEventModifierFlagCommand
      | NSEventModifierFlagShift
      | NSEventModifierFlagOption
      | NSEventModifierFlagControl;
  return (flags & relevant) == NSEventModifierFlagCommand;
}

static BOOL IsQKeyEvent(NSEvent *event) {
  NSString *chars = event.charactersIgnoringModifiers;
  return chars != nil && [chars.lowercaseString isEqualToString:@"q"];
}

@interface DSHCommandQMonitor : NSObject {
  napi_env _env;
  napi_ref _callbackRef;
  napi_async_context _asyncContext;
  BOOL _cleanupHookRegistered;
  id _eventMonitor;
  id _resignObserver;
  BOOL _holding;
  unsigned short _heldKeyCode;
}
- (instancetype)initWithEnv:(napi_env)env callback:(napi_value)callback;
- (BOOL)invokePhase:(const char *)phase;
- (void)stopFromCleanupHook:(BOOL)fromCleanupHook;
- (void)stop;
@end

static DSHCommandQMonitor *gCommandQMonitor = nil;

static void OnEnvCleanupCommandQMonitor(void *arg) {
  DSHCommandQMonitor *monitor = (__bridge DSHCommandQMonitor *)arg;
  if (monitor != nil) {
    [monitor stopFromCleanupHook:YES];
    if (gCommandQMonitor == monitor) gCommandQMonitor = nil;
  }
}

@implementation DSHCommandQMonitor
- (instancetype)initWithEnv:(napi_env)env callback:(napi_value)callback {
  if ((self = [super init])) {
    _env = env;
    if (napi_create_reference(env, callback, 1, &_callbackRef) != napi_ok) {
      _env = NULL;
      _callbackRef = NULL;
      return nil;
    }
    napi_value resourceName = NULL;
    if (napi_create_string_utf8(env, "mydsh.command_q_monitor", NAPI_AUTO_LENGTH, &resourceName)
            != napi_ok
        || napi_async_init(env, NULL, resourceName, &_asyncContext) != napi_ok) {
      _asyncContext = NULL;
      napi_delete_reference(env, _callbackRef);
      _callbackRef = NULL;
      _env = NULL;
      return nil;
    }
    if (napi_add_env_cleanup_hook(env, OnEnvCleanupCommandQMonitor, (__bridge void *)self)
        == napi_ok) {
      _cleanupHookRegistered = YES;
    }
    __weak DSHCommandQMonitor *weakSelf = self;
    NSEventMask mask = NSEventMaskKeyDown | NSEventMaskKeyUp | NSEventMaskFlagsChanged;
    _eventMonitor = [NSEvent addLocalMonitorForEventsMatchingMask:mask
                                                          handler:^NSEvent *(NSEvent *event) {
      DSHCommandQMonitor *strongSelf = weakSelf;
      if (!strongSelf) return event;
      switch (event.type) {
        case NSEventTypeKeyDown: {
          if (!IsPlainCommandModifier(event.modifierFlags) || !IsQKeyEvent(event)) return event;
          if (!strongSelf->_holding) {
            if ([strongSelf invokePhase:"down"]) {
              strongSelf->_holding = YES;
              strongSelf->_heldKeyCode = event.keyCode;
              return nil;
            }
            return event;
          }
          [strongSelf invokePhase:"repeat"];
          return nil;
        }
        case NSEventTypeKeyUp: {
          if (strongSelf->_holding
              && (event.keyCode == strongSelf->_heldKeyCode || IsQKeyEvent(event))) {
            strongSelf->_holding = NO;
            [strongSelf invokePhase:"up"];
            return nil;
          }
          return event;
        }
        case NSEventTypeFlagsChanged: {
          if (strongSelf->_holding && (event.modifierFlags & NSEventModifierFlagCommand) == 0) {
            strongSelf->_holding = NO;
            [strongSelf invokePhase:"cancel"];
          }
          return event;
        }
        default:
          return event;
      }
    }];
    _resignObserver = [NSNotificationCenter.defaultCenter
        addObserverForName:NSApplicationDidResignActiveNotification
                    object:NSApp
                     queue:NSOperationQueue.mainQueue
                usingBlock:^(__unused NSNotification *note) {
                  DSHCommandQMonitor *strongSelf = weakSelf;
                  if (!strongSelf || !strongSelf->_holding) return;
                  strongSelf->_holding = NO;
                  [strongSelf invokePhase:"cancel"];
                }];
  }
  return self;
}

- (BOOL)invokePhase:(const char *)phase {
  if (_env == NULL || _callbackRef == NULL || _asyncContext == NULL) return NO;
  napi_handle_scope scope = NULL;
  if (napi_open_handle_scope(_env, &scope) != napi_ok || scope == NULL) return NO;
  BOOL handled = NO;
  napi_value callback = NULL;
  napi_value global = NULL;
  napi_value arg = NULL;
  napi_value result = NULL;
  if (napi_get_reference_value(_env, _callbackRef, &callback) == napi_ok
      && napi_get_global(_env, &global) == napi_ok
      && napi_create_string_utf8(_env, phase, NAPI_AUTO_LENGTH, &arg) == napi_ok) {
    // 使用 napi_make_callback 确保 AppKit 事件回调后正常冲刷 V8 微任务队列与异步钩子上下文。
    napi_status callStatus =
        napi_make_callback(_env, _asyncContext, global, callback, 1, &arg, &result);
    if (callStatus == napi_pending_exception) {
      napi_value ignored = NULL;
      napi_get_and_clear_last_exception(_env, &ignored);
    } else if (callStatus == napi_ok && result != NULL) {
      bool value = false;
      if (napi_get_value_bool(_env, result, &value) == napi_ok) {
        handled = value ? YES : NO;
      }
    }
  }
  napi_close_handle_scope(_env, scope);
  return handled;
}

- (void)stopFromCleanupHook:(BOOL)fromCleanupHook {
  _holding = NO;
  if (_eventMonitor != nil) {
    [NSEvent removeMonitor:_eventMonitor];
    _eventMonitor = nil;
  }
  if (_resignObserver != nil) {
    [NSNotificationCenter.defaultCenter removeObserver:_resignObserver];
    _resignObserver = nil;
  }
  napi_env env = _env;
  napi_ref callbackRef = _callbackRef;
  napi_async_context asyncContext = _asyncContext;
  BOOL cleanupHookRegistered = _cleanupHookRegistered;
  _env = NULL;
  _callbackRef = NULL;
  _asyncContext = NULL;
  _cleanupHookRegistered = NO;
  if (env != NULL) {
    if (cleanupHookRegistered && !fromCleanupHook) {
      napi_remove_env_cleanup_hook(env, OnEnvCleanupCommandQMonitor, (__bridge void *)self);
    }
    if (asyncContext != NULL) {
      napi_async_destroy(env, asyncContext);
    }
    if (callbackRef != NULL) {
      napi_delete_reference(env, callbackRef);
    }
  }
}

- (void)stop {
  [self stopFromCleanupHook:NO];
}

- (void)dealloc {
  [self stop];
}
@end

static napi_value InstallCommandQMonitor(napi_env env, napi_callback_info info) {
  if (![NSThread isMainThread]) {
    napi_throw_error(env, NULL, "安装 Command+Q 监听器必须在主线程执行。");
    return NULL;
  }
  size_t argc = 1;
  napi_value argv[1];
  napi_valuetype type = napi_undefined;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok
      || argc != 1
      || napi_typeof(env, argv[0], &type) != napi_ok
      || type != napi_function) {
    napi_throw_type_error(env, NULL, "安装 Command+Q 监听器需要提供回调函数。");
    return NULL;
  }
  if (gCommandQMonitor != nil) {
    [gCommandQMonitor stop];
    gCommandQMonitor = nil;
  }
  DSHCommandQMonitor *monitor = [[DSHCommandQMonitor alloc] initWithEnv:env callback:argv[0]];
  if (monitor == nil) {
    napi_throw_error(env, NULL, "无法创建 Command+Q 监听器。");
    return NULL;
  }
  gCommandQMonitor = monitor;
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

static napi_value UninstallCommandQMonitor(napi_env env, napi_callback_info info) {
  (void)info;
  if (![NSThread isMainThread]) {
    napi_throw_error(env, NULL, "卸载 Command+Q 监听器必须在主线程执行。");
    return NULL;
  }
  if (gCommandQMonitor != nil) {
    [gCommandQMonitor stop];
    gCommandQMonitor = nil;
  }
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

static char gCornerRadiusKey;

@interface DSHWindowCornerRadius : NSObject {
  __weak NSWindow *_window;
  CGFloat _radius;
}
- (instancetype)initWithWindow:(NSWindow *)window radius:(CGFloat)radius;
- (void)setRadius:(CGFloat)radius;
- (void)apply:(NSNotification *)notification;
- (void)detach;
@end

@implementation DSHWindowCornerRadius
- (instancetype)initWithWindow:(NSWindow *)window radius:(CGFloat)radius {
  if ((self = [super init])) {
    _window = window;
    _radius = radius;
    NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
    for (NSNotificationName name in @[
           NSWindowDidEnterFullScreenNotification,
           NSWindowWillExitFullScreenNotification,
           NSWindowDidExitFullScreenNotification,
           NSWindowDidResizeNotification,
           NSWindowDidUpdateNotification,
         ]) {
      [center addObserver:self selector:@selector(apply:) name:name object:window];
    }
    [self apply:nil];
  }
  return self;
}

- (void)setRadius:(CGFloat)radius {
  _radius = radius;
  [self apply:nil];
}

- (void)apply:(NSNotification *)notification {
  (void)notification;
  NSWindow *window = _window;
  if (!window) return;
  NSView *contentView = window.contentView;
  if (!contentView) return;
  BOOL isFullScreen = (window.styleMask & NSWindowStyleMaskFullScreen) != 0;
  CGFloat effective = isFullScreen ? 0.0 : _radius;
  if (effective > 0.0 && !contentView.wantsLayer) {
    contentView.wantsLayer = YES;
  }
  CALayer *layer = contentView.layer;
  if (!layer) return;
  BOOL changed = NO;
  if (fabs(layer.cornerRadius - effective) > 0.01) {
    layer.cornerRadius = effective;
    changed = YES;
  }
  if (effective > 0.0 && ![layer.cornerCurve isEqualToString:kCACornerCurveContinuous]) {
    layer.cornerCurve = kCACornerCurveContinuous;
    changed = YES;
  }
  BOOL shouldMask = effective > 0.0;
  if (layer.masksToBounds != shouldMask) {
    layer.masksToBounds = shouldMask;
    changed = YES;
  }
  if (changed) {
    [window invalidateShadow];
  }
}

- (void)detach {
  [NSNotificationCenter.defaultCenter removeObserver:self];
  NSWindow *window = _window;
  _radius = 0.0;
  if (window && window.contentView.layer) {
    CALayer *layer = window.contentView.layer;
    BOOL changed = layer.cornerRadius != 0.0 || layer.masksToBounds;
    layer.cornerRadius = 0.0;
    layer.masksToBounds = NO;
    if (changed) [window invalidateShadow];
  }
  _window = nil;
}

- (void)dealloc {
  [NSNotificationCenter.defaultCenter removeObserver:self];
}
@end

static napi_value SetCornerRadius(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc != 2) {
    napi_throw_type_error(env, NULL, "设置窗口圆角需要提供窗口句柄与半径数值。");
    return NULL;
  }
  NSWindow *window = WindowFromValue(env, argv[0]);
  if (!window) return NULL;
  double radius = 0.0;
  if (napi_get_value_double(env, argv[1], &radius) != napi_ok
      || !isfinite(radius) || radius < 0.0 || radius > 64.0) {
    napi_throw_type_error(env, NULL, "窗口圆角半径必须位于 0 到 64 pt 之间。");
    return NULL;
  }
  DSHWindowCornerRadius *controller = objc_getAssociatedObject(window, &gCornerRadiusKey);
  if (!controller) {
    controller = [[DSHWindowCornerRadius alloc] initWithWindow:window radius:(CGFloat)radius];
    objc_setAssociatedObject(window, &gCornerRadiusKey, controller, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
  } else {
    [controller setRadius:(CGFloat)radius];
  }
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

static napi_value DisposeCornerRadius(napi_env env, napi_callback_info info) {
  NSWindow *window = WindowFromHandle(env, info);
  if (!window) return NULL;
  DSHWindowCornerRadius *controller = objc_getAssociatedObject(window, &gCornerRadiusKey);
  if (controller) {
    [controller detach];
    objc_setAssociatedObject(window, &gCornerRadiusKey, nil, OBJC_ASSOCIATION_ASSIGN);
  }
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

static napi_value ReadCornerRadius(napi_env env, napi_callback_info info) {
  NSWindow *window = WindowFromHandle(env, info);
  if (!window) return NULL;
  CALayer *layer = window.contentView.layer;
  double radius = (layer && layer.masksToBounds) ? (double)layer.cornerRadius : 0.0;
  napi_value result;
  napi_create_double(env, radius, &result);
  return result;
}

static napi_value Init(napi_env env, napi_value exports) {
  napi_property_descriptor methods[] = {
    {"compact", NULL, Compact, NULL, NULL, NULL, napi_default, NULL},
    {"readLayout", NULL, ReadLayout, NULL, NULL, NULL, napi_default, NULL},
    {"cancelDirectorySheet", NULL, CancelDirectorySheet, NULL, NULL, NULL, napi_default, NULL},
    {"cancelFileSheet", NULL, CancelFileSheet, NULL, NULL, NULL, napi_default, NULL},
    {"installCommandQMonitor", NULL, InstallCommandQMonitor, NULL, NULL, NULL, napi_default, NULL},
    {"uninstallCommandQMonitor", NULL, UninstallCommandQMonitor, NULL, NULL, NULL, napi_default, NULL},
    {"setCornerRadius", NULL, SetCornerRadius, NULL, NULL, NULL, napi_default, NULL},
    {"disposeCornerRadius", NULL, DisposeCornerRadius, NULL, NULL, NULL, napi_default, NULL},
    {"readCornerRadius", NULL, ReadCornerRadius, NULL, NULL, NULL, napi_default, NULL},
  };
  napi_define_properties(env, exports, 9, methods);
  return exports;
}

NAPI_MODULE(window_controls, Init)
