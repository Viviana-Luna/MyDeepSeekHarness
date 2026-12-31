/**
 * macOS 系统级 Computer Use 原生 Node-API 扩展（运行在 Electron 主进程与 libuv 工作线程）：
 * 基于 ScreenCaptureKit、Accessibility (AXUIElement)、CoreGraphics 与 AppKit 提供：
 * - 辅助功能/屏幕录制权限检查与授权弹窗触发；
 * - Z 序可见窗口枚举与去阴影独立窗口 PNG 异步截帧（macOS 14+ 弱链接 ScreenCaptureKit）；
 * - 有界预算（120ms / 240 节点）异步 AX 语义树采集、AXPress 直达与验证式 AXValue 写入；
 * - 后台工作线程 HID 键鼠事件合成、焦点微激活复原及 getpid() 硬防自锁门禁。
 *
 * 拥有并负责释放的资源：
 * - 每次异步调用分配的请求结构体、UTF-8 文本缓冲区、PNG 编码缓冲与采集节点数组
 *   （均在 N-API async work 完成回调或入队失败路径中确定性释放）；
 * - 所有 CoreFoundation / CoreGraphics / Accessibility 对象均遵循 Create/Copy 规则配对 CFRelease。
 */
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <CoreGraphics/CoreGraphics.h>
#import <ImageIO/ImageIO.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#include <math.h>
#include <node_api.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

// 与 src/main/automation/computer-use-native.ts 保持一致的修饰键位掩码定义。
static const uint32_t kModBitAlt = 1u << 0;
static const uint32_t kModBitControl = 1u << 1;
static const uint32_t kModBitMeta = 1u << 2;
static const uint32_t kModBitShift = 1u << 3;

static const int32_t kDefaultMaxLongEdge = 1280;
static const int32_t kMinMaxLongEdge = 320;
static const int32_t kDefaultUiMaxNodes = 60;
static const size_t kUiTreeMaxVisited = 240;
static const int kUiTreeMaxDepth = 8;
static const NSUInteger kUiTreeMaxChildrenPerNode = 40;
static const uint64_t kUiTreeBudgetNs = 120ULL * 1000000ULL;

// ============================================================================
// N-API 基础值读写与通用工具
// ============================================================================

static CGEventFlags EventFlagsFromMask(uint32_t mask) {
  CGEventFlags flags = 0;
  if (mask & kModBitAlt) flags |= kCGEventFlagMaskAlternate;
  if (mask & kModBitControl) flags |= kCGEventFlagMaskControl;
  if (mask & kModBitMeta) flags |= kCGEventFlagMaskCommand;
  if (mask & kModBitShift) flags |= kCGEventFlagMaskShift;
  return flags;
}

static int32_t NegateInt32Safely(int32_t value) {
  return value == INT32_MIN ? INT32_MAX : -value;
}

static int32_t ClampInt32(int32_t value, int32_t low, int32_t high) {
  if (value < low) return low;
  if (value > high) return high;
  return value;
}

static NSString *ClipStringAtGraphemeBoundary(NSString *text, NSUInteger maxChars) {
  if (text == nil || text.length <= maxChars) return text ?: @"";
  NSRange seqRange = [text rangeOfComposedCharacterSequenceAtIndex:maxChars];
  NSUInteger cutIndex = seqRange.location <= maxChars ? seqRange.location : maxChars;
  return [text substringToIndex:cutIndex];
}

static char *CopyUtf8FromNsString(NSString *text) {
  const char *raw = text != nil ? text.UTF8String : "";
  return strdup(raw != NULL ? raw : "");
}

static bool ReadFiniteDoubleArg(napi_env env, napi_value val, double *out) {
  double num = 0.0;
  if (napi_get_value_double(env, val, &num) != napi_ok || !isfinite(num)) return false;
  *out = num;
  return true;
}

static bool ReadInt32Arg(napi_env env, napi_value val, int32_t *out) {
  return napi_get_value_int32(env, val, out) == napi_ok;
}

static bool ReadBoolArg(napi_env env, napi_value val, bool *out) {
  return napi_get_value_bool(env, val, out) == napi_ok;
}

static napi_value MakeJsBool(napi_env env, bool value) {
  napi_value result = NULL;
  napi_get_boolean(env, value, &result);
  return result;
}

static napi_value MakeJsNull(napi_env env) {
  napi_value result = NULL;
  napi_get_null(env, &result);
  return result;
}

static napi_value MakeJsUtf8(napi_env env, const char *utf8) {
  napi_value result = NULL;
  napi_create_string_utf8(env, utf8 != NULL ? utf8 : "", NAPI_AUTO_LENGTH, &result);
  return result;
}

static napi_value MakeJsNsString(napi_env env, NSString *str) {
  const char *utf8 = str != nil ? str.UTF8String : "";
  return MakeJsUtf8(env, utf8);
}

static void SetJsDouble(napi_env env, napi_value obj, const char *key, double value) {
  napi_value num = NULL;
  napi_create_double(env, value, &num);
  napi_set_named_property(env, obj, key, num);
}

static void SetJsBool(napi_env env, napi_value obj, const char *key, bool value) {
  napi_set_named_property(env, obj, key, MakeJsBool(env, value));
}

static void SetJsNsString(napi_env env, napi_value obj, const char *key, NSString *value) {
  napi_set_named_property(env, obj, key, MakeJsNsString(env, value));
}

static napi_value MakeJsRect(napi_env env, CGRect rect) {
  napi_value obj = NULL;
  napi_create_object(env, &obj);
  SetJsDouble(env, obj, "x", rect.origin.x);
  SetJsDouble(env, obj, "y", rect.origin.y);
  SetJsDouble(env, obj, "width", rect.size.width);
  SetJsDouble(env, obj, "height", rect.size.height);
  return obj;
}

// ============================================================================
// 窗口层级拓扑、焦点切换与防自锁守卫
// ============================================================================

static bool IsInteractiveWindowLayer(int layer) {
  // 纳入普通层(0)、模态/安全授权浮窗层(3..19, 如 SecurityAgent)及交互浮层(101, 如急停胶囊)；
  // 排除负层桌面、Dock(20)/菜单栏(24)/状态栏(25)与穿透虚拟光标层(1000)。
  if (layer == 0 || layer == 101) return true;
  return layer >= 3 && layer <= 19;
}

static CGPoint ReadSystemCursorPoint(void) {
  CGEventRef probe = CGEventCreate(NULL);
  CGPoint loc = probe != NULL ? CGEventGetLocation(probe) : CGPointZero;
  if (probe != NULL) CFRelease(probe);
  return loc;
}

static void WarpCursorBack(CGPoint pt) {
  CGWarpMouseCursorPosition(pt);
  CGAssociateMouseAndMouseCursorPosition(true);
}

// 优先通过线程安全的 AX 系统级 IPC 查询实时前台 PID，规避工作线程直接同步 AppKit 的缓存滞后与死锁。
static pid_t QueryFrontmostPid(void) {
  if (AXIsProcessTrusted()) {
    AXUIElementRef systemWide = AXUIElementCreateSystemWide();
    if (systemWide != NULL) {
      AXUIElementSetMessagingTimeout(systemWide, 0.05f);
      CFTypeRef focusedApp = NULL;
      pid_t axPid = 0;
      if (AXUIElementCopyAttributeValue(systemWide, kAXFocusedApplicationAttribute, &focusedApp) ==
              kAXErrorSuccess &&
          focusedApp != NULL) {
        if (CFGetTypeID(focusedApp) == AXUIElementGetTypeID()) {
          AXUIElementGetPid((AXUIElementRef)focusedApp, &axPid);
        }
        CFRelease(focusedApp);
      }
      CFRelease(systemWide);
      if (axPid > 0) return axPid;
    }
  }
  @autoreleasepool {
    @try {
      return NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier;
    } @catch (NSException *ex) {
      (void)ex;
      return 0;
    }
  }
}

static pid_t QueryTopmostWindowPidAt(CGPoint pt) {
  @autoreleasepool {
    @try {
      CFArrayRef rawList = CGWindowListCopyWindowInfo(
          kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID);
      if (rawList == NULL) return 0;
      NSArray *entries = (__bridge_transfer NSArray *)rawList;
      for (NSDictionary *entry in entries) {
        NSNumber *layerNum = entry[(__bridge NSString *)kCGWindowLayer];
        const int layer = layerNum != nil ? layerNum.intValue : 0;
        if (!IsInteractiveWindowLayer(layer)) continue;

        NSNumber *alphaNum = entry[(__bridge NSString *)kCGWindowAlpha];
        if (alphaNum != nil && alphaNum.doubleValue <= 0.01) continue;

        NSDictionary *boundsDict = entry[(__bridge NSString *)kCGWindowBounds];
        CGRect rect = CGRectZero;
        if (boundsDict == nil ||
            !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)boundsDict, &rect)) {
          continue;
        }
        if (rect.size.width < 16.0 || rect.size.height < 16.0) continue;
        if (pt.x >= rect.origin.x && pt.x <= rect.origin.x + rect.size.width &&
            pt.y >= rect.origin.y && pt.y <= rect.origin.y + rect.size.height) {
          NSNumber *pidNum = entry[(__bridge NSString *)kCGWindowOwnerPID];
          return pidNum != nil ? (pid_t)pidNum.intValue : 0;
        }
      }
    } @catch (NSException *ex) {
      (void)ex;
    }
  }
  return 0;
}

static void ActivateApplicationOnMain(pid_t pid) {
  @autoreleasepool {
    @try {
      NSRunningApplication *app =
          [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
      if (app == nil) return;
      if (@available(macOS 14.0, *)) {
        if (pid == getpid()) {
          [NSApp activate];
        } else {
          // macOS 14+ 协作激活：主动向目标应用移交焦点，防止系统忽略后台切前台调用。
          [NSApp yieldActivationToApplication:app];
          [app activateWithOptions:NSApplicationActivateAllWindows];
        }
      } else {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
        [app activateWithOptions:(NSApplicationActivateAllWindows |
                                  NSApplicationActivateIgnoringOtherApps)];
#pragma clang diagnostic pop
      }
    } @catch (NSException *ex) {
      (void)ex;
    }
  }
}

static void PromoteApplicationViaAx(pid_t pid) {
  if (pid <= 0 || !AXIsProcessTrusted()) return;
  AXUIElementRef appRef = AXUIElementCreateApplication(pid);
  if (appRef == NULL) return;
  AXUIElementSetMessagingTimeout(appRef, 0.06f);
  AXUIElementSetAttributeValue(appRef, kAXFrontmostAttribute, kCFBooleanTrue);
  CFRelease(appRef);
}

// 异步投递主队列激活请求，防止工作线程使用 dispatch_sync 在退出期与主线程互锁。
static void RequestActivatePidAsync(pid_t pid) {
  if (pid <= 0) return;
  if ([NSThread isMainThread]) {
    ActivateApplicationOnMain(pid);
    if (pid != getpid()) PromoteApplicationViaAx(pid);
    return;
  }
  dispatch_async(dispatch_get_main_queue(), ^{
    ActivateApplicationOnMain(pid);
  });
  PromoteApplicationViaAx(pid);
}

static bool WaitForFrontmostPid(pid_t expectedPid, int maxWaitMs) {
  if (expectedPid <= 0) return false;
  for (int elapsed = 0; elapsed < maxWaitMs; elapsed += 12) {
    if (QueryFrontmostPid() == expectedPid) return true;
    usleep(12000);
  }
  return QueryFrontmostPid() == expectedPid;
}

static bool IsPointSafeForTarget(CGPoint pt, pid_t targetPid) {
  const pid_t selfPid = getpid();
  const pid_t topPid = QueryTopmostWindowPidAt(pt);
  return topPid != selfPid && (targetPid <= 0 || topPid == targetPid || topPid == 0);
}

static bool WaitForPointSafe(CGPoint pt, pid_t targetPid, int maxWaitMs) {
  for (int elapsed = 0; elapsed < maxWaitMs; elapsed += 12) {
    if (IsPointSafeForTarget(pt, targetPid)) return true;
    usleep(12000);
  }
  return IsPointSafeForTarget(pt, targetPid);
}

// ============================================================================
// Accessibility 辅助与窗口定位
// ============================================================================

static NSString *CopyAxString(AXUIElementRef elem, CFStringRef attr) {
  CFTypeRef raw = NULL;
  if (AXUIElementCopyAttributeValue(elem, attr, &raw) != kAXErrorSuccess || raw == NULL) {
    return nil;
  }
  NSString *out = nil;
  if (CFGetTypeID(raw) == CFStringGetTypeID()) {
    out = [(__bridge NSString *)raw copy];
  }
  CFRelease(raw);
  return out;
}

static bool ReadAxBounds(AXUIElementRef elem, CGRect *outRect) {
  CFTypeRef posRef = NULL;
  CFTypeRef sizeRef = NULL;
  if (AXUIElementCopyAttributeValue(elem, kAXPositionAttribute, &posRef) != kAXErrorSuccess ||
      posRef == NULL) {
    return false;
  }
  if (AXUIElementCopyAttributeValue(elem, kAXSizeAttribute, &sizeRef) != kAXErrorSuccess ||
      sizeRef == NULL) {
    CFRelease(posRef);
    return false;
  }
  CGPoint origin = CGPointZero;
  CGSize size = CGSizeZero;
  const bool valid = (CFGetTypeID(posRef) == AXValueGetTypeID()) &&
                     (CFGetTypeID(sizeRef) == AXValueGetTypeID()) &&
                     AXValueGetValue((AXValueRef)posRef, kAXValueTypeCGPoint, &origin) &&
                     AXValueGetValue((AXValueRef)sizeRef, kAXValueTypeCGSize, &size);
  CFRelease(posRef);
  CFRelease(sizeRef);
  if (!valid || size.width < 2.0 || size.height < 2.0) return false;
  *outRect = CGRectMake(origin.x, origin.y, size.width, size.height);
  return true;
}

static bool ElementSupportsAxAction(AXUIElementRef elem, CFStringRef actionName) {
  CFArrayRef actions = NULL;
  if (AXUIElementCopyActionNames(elem, &actions) != kAXErrorSuccess || actions == NULL) {
    return false;
  }
  bool matched = false;
  const CFIndex count = CFArrayGetCount(actions);
  for (CFIndex i = 0; i < count; i++) {
    CFStringRef name = (CFStringRef)CFArrayGetValueAtIndex(actions, i);
    if (name != NULL && CFEqual(name, actionName)) {
      matched = true;
      break;
    }
  }
  CFRelease(actions);
  return matched;
}

static bool IsSecureAxRole(NSString *role, NSString *subrole) {
  return [role isEqualToString:@"AXSecureTextField"] ||
         [subrole isEqualToString:@"AXSecureTextField"];
}

static bool IsEditableAxRole(NSString *role, NSString *subrole) {
  if (IsSecureAxRole(role, subrole)) return false;
  return [role isEqualToString:@"AXTextField"] || [role isEqualToString:@"AXTextArea"] ||
         [role isEqualToString:@"AXComboBox"] || [role isEqualToString:@"AXSearchField"] ||
         [subrole isEqualToString:@"AXSearchField"];
}

static bool IsDirectPressableAxRole(NSString *role) {
  return [role isEqualToString:@"AXButton"] || [role isEqualToString:@"AXLink"] ||
         [role isEqualToString:@"AXCheckBox"] || [role isEqualToString:@"AXRadioButton"] ||
         [role isEqualToString:@"AXPopUpButton"] || [role isEqualToString:@"AXMenuButton"] ||
         [role isEqualToString:@"AXMenuItem"] || [role isEqualToString:@"AXTabButton"] ||
         [role isEqualToString:@"AXSwitch"] || [role isEqualToString:@"AXDisclosureTriangle"] ||
         [role isEqualToString:@"AXIncrementor"];
}

static void EnableAxTreeForElectronOrWebApps(AXUIElementRef appRef) {
  AXUIElementSetAttributeValue(appRef, CFSTR("AXManualAccessibility"), kCFBooleanTrue);
  AXUIElementSetAttributeValue(appRef, CFSTR("AXEnhancedUserInterface"), kCFBooleanTrue);
}

static bool LookupCgWindowBounds(int32_t windowId, CGRect *outRect) {
  if (windowId <= 0) return false;
  CFArrayRef raw =
      CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow, (CGWindowID)windowId);
  if (raw == NULL) return false;
  bool found = false;
  @autoreleasepool {
    @try {
      NSArray *list = (__bridge_transfer NSArray *)raw;
      if (list.count > 0) {
        NSDictionary *boundsDict = list[0][(__bridge NSString *)kCGWindowBounds];
        if (boundsDict != nil &&
            CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)boundsDict, outRect)) {
          found = true;
        }
      }
    } @catch (NSException *ex) {
      (void)ex;
    }
  }
  return found;
}

static AXUIElementRef CopyMatchingAxWindow(
    AXUIElementRef appRef, CGRect expectedBounds, bool hasExpectedBounds) {
  CFTypeRef listRef = NULL;
  if (AXUIElementCopyAttributeValue(appRef, kAXWindowsAttribute, &listRef) != kAXErrorSuccess ||
      listRef == NULL) {
    return NULL;
  }
  if (CFGetTypeID(listRef) != CFArrayGetTypeID()) {
    CFRelease(listRef);
    return NULL;
  }
  CFArrayRef windows = (CFArrayRef)listRef;
  const CFIndex count = CFArrayGetCount(windows);
  AXUIElementRef best = NULL;
  double bestDistance = 1e18;
  for (CFIndex i = 0; i < count; i++) {
    CFTypeRef item = CFArrayGetValueAtIndex(windows, i);
    if (item == NULL || CFGetTypeID(item) != AXUIElementGetTypeID()) continue;
    AXUIElementRef candidate = (AXUIElementRef)item;
    if (!hasExpectedBounds) {
      best = (AXUIElementRef)CFRetain(candidate);
      break;
    }
    CGRect candidateRect = CGRectZero;
    if (!ReadAxBounds(candidate, &candidateRect)) continue;
    const double distance = fabs(candidateRect.origin.x - expectedBounds.origin.x) +
                            fabs(candidateRect.origin.y - expectedBounds.origin.y) +
                            fabs(candidateRect.size.width - expectedBounds.size.width) +
                            fabs(candidateRect.size.height - expectedBounds.size.height);
    if (distance < bestDistance) {
      bestDistance = distance;
      if (best != NULL) CFRelease(best);
      best = (AXUIElementRef)CFRetain(candidate);
    }
  }
  CFRelease(listRef);
  return best;
}

static void RaiseTargetAxWindow(int32_t pid, int32_t windowId) {
  if (pid <= 0 || pid == getpid()) return;
  CGRect cgBounds = CGRectZero;
  const bool hasBounds = LookupCgWindowBounds(windowId, &cgBounds);
  AXUIElementRef appRef = AXUIElementCreateApplication((pid_t)pid);
  if (appRef == NULL) return;
  AXUIElementSetMessagingTimeout(appRef, 0.06f);
  AXUIElementRef winRef = CopyMatchingAxWindow(appRef, cgBounds, hasBounds);
  if (winRef != NULL) {
    AXUIElementPerformAction(winRef, kAXRaiseAction);
    CFRelease(winRef);
  }
  CFRelease(appRef);
}

// ============================================================================
// ScreenCaptureKit 独立去阴影窗口截帧（macOS 14+ 弱链接）
// ============================================================================

@interface MyDSHWindowCaptureBox : NSObject
@property(nonatomic, strong) NSData *pngData;
@property(nonatomic, assign) CGRect frame;
@end

@implementation MyDSHWindowCaptureBox
@end

typedef struct {
  int32_t windowId;
  int32_t maxLongEdge;
  uint8_t *pngBytes;
  size_t pngLen;
  CGRect frame;
  bool ok;
  napi_deferred deferred;
  napi_async_work work;
} WindowCaptureJob;

static NSData *EncodeCgImageAsPng(CGImageRef image) {
  if (image == NULL) return nil;
  NSMutableData *encoded = [NSMutableData data];
  CGImageDestinationRef dest = CGImageDestinationCreateWithData(
      (__bridge CFMutableDataRef)encoded, (__bridge CFStringRef)UTTypePNG.identifier, 1, NULL);
  if (dest == NULL) return nil;
  CGImageDestinationAddImage(dest, image, NULL);
  const bool finalized = CGImageDestinationFinalize(dest);
  CFRelease(dest);
  return finalized ? [encoded copy] : nil;
}

static void ExecuteWindowCaptureBlocking(WindowCaptureJob *job) {
  job->ok = false;
  job->pngBytes = NULL;
  job->pngLen = 0;
  if (job->windowId <= 0 || !CGPreflightScreenCaptureAccess()) return;

  if (@available(macOS 14.0, *)) {
    @autoreleasepool {
      @try {
        dispatch_semaphore_t done = dispatch_semaphore_create(0);
        MyDSHWindowCaptureBox *box = [[MyDSHWindowCaptureBox alloc] init];
        const int32_t wantedId = job->windowId;
        const double edgeLimit = job->maxLongEdge >= kMinMaxLongEdge
                                     ? (double)job->maxLongEdge
                                     : (double)kDefaultMaxLongEdge;

        [SCShareableContent
            getShareableContentExcludingDesktopWindows:YES
                                   onScreenWindowsOnly:NO
                                     completionHandler:^(SCShareableContent *content, NSError *err) {
                                       @try {
                                         if (err != nil || content == nil) {
                                           dispatch_semaphore_signal(done);
                                           return;
                                         }
                                         SCWindow *matched = nil;
                                         for (SCWindow *candidate in content.windows) {
                                           if ((int32_t)candidate.windowID == wantedId) {
                                             matched = candidate;
                                             break;
                                           }
                                         }
                                         if (matched == nil || matched.frame.size.width < 8.0 ||
                                             matched.frame.size.height < 8.0) {
                                           dispatch_semaphore_signal(done);
                                           return;
                                         }
                                         const CGRect targetFrame = matched.frame;
                                         SCContentFilter *filter = [[SCContentFilter alloc]
                                             initWithDesktopIndependentWindow:matched];
                                         SCStreamConfiguration *cfg =
                                             [[SCStreamConfiguration alloc] init];
                                         double scale = 1.5;
                                         const double longest = fmax(targetFrame.size.width * scale,
                                                                     targetFrame.size.height * scale);
                                         if (longest > edgeLimit) scale *= edgeLimit / longest;
                                         cfg.width = (size_t)fmax(
                                             16.0, llround(targetFrame.size.width * scale));
                                         cfg.height = (size_t)fmax(
                                             16.0, llround(targetFrame.size.height * scale));
                                         cfg.scalesToFit = YES;
                                         cfg.showsCursor = NO;
                                         cfg.ignoreShadowsSingleWindow = YES;
                                         cfg.captureResolution = SCCaptureResolutionBest;

                                         [SCScreenshotManager
                                             captureImageWithFilter:filter
                                                      configuration:cfg
                                                  completionHandler:^(CGImageRef image,
                                                                      NSError *capErr) {
                                                    @try {
                                                      if (capErr == nil && image != NULL) {
                                                        NSData *png = EncodeCgImageAsPng(image);
                                                        if (png != nil && png.length > 0) {
                                                          @synchronized(box) {
                                                            box.pngData = png;
                                                            box.frame = targetFrame;
                                                          }
                                                        }
                                                      }
                                                    } @catch (NSException *innerEx) {
                                                      (void)innerEx;
                                                    }
                                                    dispatch_semaphore_signal(done);
                                                  }];
                                       } @catch (NSException *outerEx) {
                                         (void)outerEx;
                                         dispatch_semaphore_signal(done);
                                       }
                                     }];

        const dispatch_time_t timeout =
            dispatch_time(DISPATCH_TIME_NOW, (int64_t)(3 * NSEC_PER_SEC));
        if (dispatch_semaphore_wait(done, timeout) == 0) {
          NSData *capturedPng = nil;
          CGRect capturedFrame = CGRectZero;
          @synchronized(box) {
            capturedPng = box.pngData;
            capturedFrame = box.frame;
          }
          if (capturedPng != nil && capturedPng.length > 0) {
            job->pngBytes = (uint8_t *)malloc(capturedPng.length);
            if (job->pngBytes != NULL) {
              memcpy(job->pngBytes, capturedPng.bytes, capturedPng.length);
              job->pngLen = capturedPng.length;
              job->frame = capturedFrame;
              job->ok = true;
            }
          }
        }
      } @catch (NSException *ex) {
        (void)ex;
      }
    }
  }
}

static napi_value BuildCaptureJsResult(napi_env env, const WindowCaptureJob *job) {
  if (!job->ok || job->pngBytes == NULL || job->pngLen == 0) return MakeJsNull(env);
  void *copied = NULL;
  napi_value nodeBuf = NULL;
  if (napi_create_buffer_copy(env, job->pngLen, job->pngBytes, &copied, &nodeBuf) != napi_ok ||
      nodeBuf == NULL) {
    return MakeJsNull(env);
  }
  napi_value out = NULL;
  napi_create_object(env, &out);
  napi_set_named_property(env, out, "png", nodeBuf);
  napi_set_named_property(env, out, "bounds", MakeJsRect(env, job->frame));
  return out;
}

static void RunCaptureAsyncExecute(napi_env env, void *data) {
  (void)env;
  ExecuteWindowCaptureBlocking((WindowCaptureJob *)data);
}

static void RunCaptureAsyncComplete(napi_env env, napi_status status, void *data) {
  WindowCaptureJob *job = (WindowCaptureJob *)data;
  if (status != napi_cancelled) {
    napi_value result = status == napi_ok ? BuildCaptureJsResult(env, job) : MakeJsNull(env);
    napi_resolve_deferred(env, job->deferred, result);
  }
  napi_delete_async_work(env, job->work);
  free(job->pngBytes);
  free(job);
}

// ============================================================================
// 有界预算 AX 语义树采集与控件直达（AXPress / AXValue）
// ============================================================================

typedef struct {
  char *role;
  char *title;
  char *value;
  bool editable;
  bool pressable;
  CGRect bounds;
} UiNodeSnapshot;

typedef struct {
  int32_t pid;
  int32_t windowId;
  int32_t maxNodes;
  UiNodeSnapshot *nodes;
  size_t count;
  napi_deferred deferred;
  napi_async_work work;
} UiTreeJob;

static void FreeUiNodeSnapshots(UiNodeSnapshot *nodes, size_t count) {
  if (nodes == NULL) return;
  for (size_t i = 0; i < count; i++) {
    free(nodes[i].role);
    free(nodes[i].title);
    free(nodes[i].value);
  }
  free(nodes);
}

static NSString *ResolveAxDisplayTitle(
    AXUIElementRef elem, NSString *valueStr, bool editable) {
  NSString *label = CopyAxString(elem, kAXTitleAttribute);
  if (label.length == 0) label = CopyAxString(elem, kAXDescriptionAttribute);
  if (label.length == 0) label = CopyAxString(elem, kAXHelpAttribute);
  if (label.length == 0 && valueStr.length > 0 && !editable) label = valueStr;
  label = [label stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet]
              ?: @"";
  return ClipStringAtGraphemeBoundary(label, 80);
}

static void ExecuteUiTreeBlocking(UiTreeJob *job) {
  job->nodes = NULL;
  job->count = 0;
  if (job->pid <= 0 || job->pid == getpid() || !AXIsProcessTrusted()) return;
  const int32_t maxNodes = ClampInt32(job->maxNodes, 10, 100);
  job->nodes = (UiNodeSnapshot *)calloc((size_t)maxNodes, sizeof(UiNodeSnapshot));
  if (job->nodes == NULL) return;

  @autoreleasepool {
    @try {
      AXUIElementRef appRef = AXUIElementCreateApplication((pid_t)job->pid);
      if (appRef == NULL) return;
      AXUIElementSetMessagingTimeout(appRef, 0.06f);
      EnableAxTreeForElectronOrWebApps(appRef);

      CGRect cgBounds = CGRectZero;
      const bool hasCgBounds = LookupCgWindowBounds(job->windowId, &cgBounds);
      AXUIElementRef rootWin = CopyMatchingAxWindow(appRef, cgBounds, hasCgBounds);
      CFRelease(appRef);
      if (rootWin == NULL) return;

      CGRect winRect = CGRectZero;
      bool hasWinRect = ReadAxBounds(rootWin, &winRect);
      if (!hasWinRect && hasCgBounds) {
        winRect = cgBounds;
        hasWinRect = true;
      }

      NSMutableArray *queue = [NSMutableArray arrayWithObject:(__bridge id)rootWin];
      NSMutableArray<NSNumber *> *depths = [NSMutableArray arrayWithObject:@0];
      CFRelease(rootWin);

      const uint64_t deadlineNs = clock_gettime_nsec_np(CLOCK_UPTIME_RAW) + kUiTreeBudgetNs;
      size_t cursor = 0;
      size_t visited = 0;

      while (cursor < queue.count && (int32_t)job->count < maxNodes &&
             visited < kUiTreeMaxVisited) {
        if ((visited & 7u) == 0 && clock_gettime_nsec_np(CLOCK_UPTIME_RAW) >= deadlineNs) break;
        CFTypeRef rawNode = (__bridge CFTypeRef)queue[cursor];
        const int depth = depths[cursor].intValue;
        cursor += 1;
        visited += 1;
        if (rawNode == NULL || CFGetTypeID(rawNode) != AXUIElementGetTypeID()) continue;
        AXUIElementRef elem = (AXUIElementRef)rawNode;

        NSString *role = CopyAxString(elem, kAXRoleAttribute) ?: @"";
        NSString *subrole = CopyAxString(elem, kAXSubroleAttribute) ?: @"";
        const bool secure = IsSecureAxRole(role, subrole);
        const bool editable = IsEditableAxRole(role, subrole);
        const bool directPress = !secure && IsDirectPressableAxRole(role);
        const bool pressable = directPress || (!secure && ElementSupportsAxAction(elem, kAXPressAction));

        CGRect bounds = CGRectZero;
        const bool hasBounds = ReadAxBounds(elem, &bounds);
        const bool intersectsWindow = !hasWinRect || (hasBounds && CGRectIntersectsRect(winRect, bounds));

        if (hasBounds && intersectsWindow && (editable || pressable)) {
          NSString *rawVal = secure ? @"" : (CopyAxString(elem, kAXValueAttribute) ?: @"");
          NSString *title = ResolveAxDisplayTitle(elem, rawVal, editable);
          NSString *clippedVal = ClipStringAtGraphemeBoundary(rawVal, 60);

          if ((editable || directPress || title.length > 0) &&
              bounds.size.width < 1200.0 && bounds.size.height < 600.0) {
            UiNodeSnapshot *slot = &job->nodes[job->count++];
            slot->role = CopyUtf8FromNsString(role);
            slot->title = CopyUtf8FromNsString(title);
            slot->value = CopyUtf8FromNsString(editable ? clippedVal : @"");
            slot->editable = editable;
            slot->pressable = pressable;
            slot->bounds = bounds;
          }
        }

        if (depth >= kUiTreeMaxDepth) continue;
        CFTypeRef childrenRef = NULL;
        if (AXUIElementCopyAttributeValue(elem, kAXChildrenAttribute, &childrenRef) ==
                kAXErrorSuccess &&
            childrenRef != NULL) {
          if (CFGetTypeID(childrenRef) == CFArrayGetTypeID()) {
            NSArray *children = (__bridge NSArray *)childrenRef;
            const NSUInteger limit =
                children.count > kUiTreeMaxChildrenPerNode ? kUiTreeMaxChildrenPerNode : children.count;
            for (NSUInteger i = 0; i < limit; i++) {
              id child = children[i];
              if (child != nil && CFGetTypeID((__bridge CFTypeRef)child) == AXUIElementGetTypeID()) {
                [queue addObject:child];
                [depths addObject:@(depth + 1)];
              }
            }
          }
          CFRelease(childrenRef);
        }
      }
    } @catch (NSException *ex) {
      (void)ex;
    }
  }
}

static napi_value BuildUiTreeJsArray(napi_env env, const UiNodeSnapshot *nodes, size_t count) {
  napi_value array = NULL;
  napi_create_array_with_length(env, count, &array);
  for (size_t i = 0; i < count; i++) {
    napi_value item = NULL;
    napi_create_object(env, &item);
    napi_set_named_property(env, item, "role", MakeJsUtf8(env, nodes[i].role));
    napi_set_named_property(env, item, "title", MakeJsUtf8(env, nodes[i].title));
    napi_set_named_property(env, item, "value", MakeJsUtf8(env, nodes[i].value));
    SetJsBool(env, item, "editable", nodes[i].editable);
    SetJsBool(env, item, "pressable", nodes[i].pressable);
    napi_set_named_property(env, item, "bounds", MakeJsRect(env, nodes[i].bounds));
    napi_set_element(env, array, (uint32_t)i, item);
  }
  return array;
}

static void RunUiTreeAsyncExecute(napi_env env, void *data) {
  (void)env;
  ExecuteUiTreeBlocking((UiTreeJob *)data);
}

static void RunUiTreeAsyncComplete(napi_env env, napi_status status, void *data) {
  UiTreeJob *job = (UiTreeJob *)data;
  if (status != napi_cancelled) {
    napi_value arr = status == napi_ok ? BuildUiTreeJsArray(env, job->nodes, job->count)
                                       : BuildUiTreeJsArray(env, NULL, 0);
    napi_resolve_deferred(env, job->deferred, arr);
  }
  napi_delete_async_work(env, job->work);
  FreeUiNodeSnapshots(job->nodes, job->count);
  free(job);
}

static bool ExecuteAxPressBlocking(int32_t pid, double x, double y) {
  if (pid <= 0 || pid == getpid() || !AXIsProcessTrusted()) return false;
  @autoreleasepool {
    @try {
      AXUIElementRef appRef = AXUIElementCreateApplication((pid_t)pid);
      if (appRef == NULL) return false;
      AXUIElementSetMessagingTimeout(appRef, 0.08f);
      EnableAxTreeForElectronOrWebApps(appRef);

      AXUIElementRef current = NULL;
      const AXError hitErr = AXUIElementCopyElementAtPosition(appRef, (float)x, (float)y, &current);
      CFRelease(appRef);
      if (hitErr != kAXErrorSuccess || current == NULL) return false;

      for (int depth = 0; depth < 3 && current != NULL; depth++) {
        NSString *role = CopyAxString(current, kAXRoleAttribute) ?: @"";
        NSString *subrole = CopyAxString(current, kAXSubroleAttribute) ?: @"";
        if (IsSecureAxRole(role, subrole) || IsEditableAxRole(role, subrole)) {
          CFRelease(current);
          return false;
        }
        if (IsDirectPressableAxRole(role) && ElementSupportsAxAction(current, kAXPressAction)) {
          const bool pressed = AXUIElementPerformAction(current, kAXPressAction) == kAXErrorSuccess;
          CFRelease(current);
          return pressed;
        }
        CFTypeRef parentRef = NULL;
        const AXError parentErr =
            AXUIElementCopyAttributeValue(current, kAXParentAttribute, &parentRef);
        CFRelease(current);
        if (parentErr == kAXErrorSuccess && parentRef != NULL &&
            CFGetTypeID(parentRef) == AXUIElementGetTypeID()) {
          current = (AXUIElementRef)parentRef;
        } else {
          if (parentRef != NULL) CFRelease(parentRef);
          current = NULL;
        }
      }
      if (current != NULL) CFRelease(current);
      return false;
    } @catch (NSException *ex) {
      (void)ex;
      return false;
    }
  }
}

static bool ExecuteAxSetTextBlocking(
    int32_t pid, double x, double y, const char *utf8Text, size_t utf8Len) {
  if (pid <= 0 || pid == getpid() || utf8Text == NULL || !AXIsProcessTrusted()) return false;
  @autoreleasepool {
    @try {
      NSString *text = [[NSString alloc] initWithBytes:utf8Text
                                                length:utf8Len
                                              encoding:NSUTF8StringEncoding];
      if (text == nil) return false;
      AXUIElementRef appRef = AXUIElementCreateApplication((pid_t)pid);
      if (appRef == NULL) return false;
      AXUIElementSetMessagingTimeout(appRef, 0.08f);
      EnableAxTreeForElectronOrWebApps(appRef);

      AXUIElementRef target = NULL;
      // 使用 isfinite 判断显式坐标是否有效，兼容副屏负坐标 (x < 0 或 y < 0)。
      if (isfinite(x) && isfinite(y)) {
        AXUIElementCopyElementAtPosition(appRef, (float)x, (float)y, &target);
      }
      if (target == NULL) {
        CFTypeRef focusedRef = NULL;
        if (AXUIElementCopyAttributeValue(appRef, kAXFocusedUIElementAttribute, &focusedRef) ==
                kAXErrorSuccess &&
            focusedRef != NULL) {
          if (CFGetTypeID(focusedRef) == AXUIElementGetTypeID()) {
            target = (AXUIElementRef)focusedRef;
          } else {
            CFRelease(focusedRef);
          }
        }
      }
      CFRelease(appRef);
      if (target == NULL) return false;

      NSString *role = CopyAxString(target, kAXRoleAttribute) ?: @"";
      NSString *subrole = CopyAxString(target, kAXSubroleAttribute) ?: @"";
      Boolean settable = false;
      if (!IsEditableAxRole(role, subrole) ||
          AXUIElementIsAttributeSettable(target, kAXValueAttribute, &settable) != kAXErrorSuccess ||
          !settable) {
        CFRelease(target);
        return false;
      }
      AXUIElementSetAttributeValue(target, kAXFocusedAttribute, kCFBooleanTrue);
      bool verified = false;
      if (AXUIElementSetAttributeValue(target, kAXValueAttribute, (__bridge CFTypeRef)text) ==
          kAXErrorSuccess) {
        NSString *readBack = CopyAxString(target, kAXValueAttribute);
        verified = (readBack != nil && [readBack isEqualToString:text]);
      }
      CFRelease(target);
      return verified;
    } @catch (NSException *ex) {
      (void)ex;
      return false;
    }
  }
}

// ============================================================================
// CoreGraphics HID 投递、焦点事务守卫与统一异步作业队列
// ============================================================================

static CGEventSourceRef CreateZeroSuppressionSource(void) {
  CGEventSourceRef source = CGEventSourceCreate(kCGEventSourceStateHIDSystemState);
  if (source != NULL) CGEventSourceSetLocalEventsSuppressionInterval(source, 0.0);
  return source;
}

static void PostTimestampedHidEvent(CGEventRef event) {
  if (event == NULL) return;
  CGEventSetTimestamp(event, clock_gettime_nsec_np(CLOCK_UPTIME_RAW));
  CGEventPost(kCGHIDEventTap, event);
}

typedef struct {
  CGPoint savedCursor;
  pid_t previousFrontPid;
  bool switchedFocus;
} FocusTransaction;

static FocusTransaction BeginFocusTransaction(
    int32_t targetPid, int32_t targetWindowId, bool allowActivate, int waitFrontMs) {
  FocusTransaction tx = {
      .savedCursor = ReadSystemCursorPoint(),
      .previousFrontPid = QueryFrontmostPid(),
      .switchedFocus = false,
  };
  if (allowActivate && targetPid > 0 && (pid_t)targetPid != tx.previousFrontPid) {
    RequestActivatePidAsync((pid_t)targetPid);
    if (targetWindowId > 0) RaiseTargetAxWindow(targetPid, targetWindowId);
    tx.switchedFocus = WaitForFrontmostPid((pid_t)targetPid, waitFrontMs);
  }
  return tx;
}

static void FinishFocusTransaction(
    const FocusTransaction *tx, bool restoreCursor, bool restoreFocus, useconds_t settleUs) {
  if (restoreCursor || (restoreFocus && tx->switchedFocus && tx->previousFrontPid > 0)) {
    if (settleUs > 0) usleep(settleUs);
  }
  if (restoreCursor) WarpCursorBack(tx->savedCursor);
  if (restoreFocus && tx->switchedFocus && tx->previousFrontPid > 0) {
    RequestActivatePidAsync(tx->previousFrontPid);
  }
}

typedef enum {
  kInputOpAxPress,
  kInputOpAxSetText,
  kInputOpMouseClick,
  kInputOpMouseDrag,
  kInputOpMouseScroll,
  kInputOpKeyTap,
} InputOperationKind;

typedef struct {
  InputOperationKind kind;
  double x;
  double y;
  double toX;
  double toY;
  int32_t paramA;
  int32_t paramB;
  int32_t paramC;
  int32_t targetPid;
  int32_t targetWindowId;
  bool flag;
  char *utf8Text;
  size_t utf8Len;
  bool succeeded;
  napi_deferred deferred;
  napi_async_work work;
} InputOperationJob;

static bool ExecuteMouseClickBlocking(const InputOperationJob *job) {
  if (job->targetPid == getpid()) return false;
  const int32_t buttonCode = job->paramA;
  const int32_t clickCount = ClampInt32(job->paramB, 1, 3);
  const CGEventFlags flags = EventFlagsFromMask((uint32_t)job->paramC);

  CGEventType downType = kCGEventLeftMouseDown;
  CGEventType upType = kCGEventLeftMouseUp;
  CGMouseButton button = kCGMouseButtonLeft;
  if (buttonCode == 1) {
    downType = kCGEventRightMouseDown;
    upType = kCGEventRightMouseUp;
    button = kCGMouseButtonRight;
  } else if (buttonCode == 2) {
    downType = kCGEventOtherMouseDown;
    upType = kCGEventOtherMouseUp;
    button = kCGMouseButtonCenter;
  }

  const FocusTransaction tx = BeginFocusTransaction(job->targetPid, job->targetWindowId, true, 180);
  const CGPoint targetPt = CGPointMake(job->x, job->y);
  // 投递前二次 Z 序核验：若坐标点仍落于 MyDSH 自身窗口之上，立即硬拦截。
  if (!WaitForPointSafe(targetPt, (pid_t)job->targetPid, 96)) {
    FinishFocusTransaction(&tx, false, job->flag, 0);
    return false;
  }

  CGEventSourceRef source = CreateZeroSuppressionSource();
  CGEventRef moveEvent = CGEventCreateMouseEvent(source, kCGEventMouseMoved, targetPt, button);
  if (moveEvent != NULL) {
    PostTimestampedHidEvent(moveEvent);
    CFRelease(moveEvent);
    usleep(12000);
  }

  bool ok = true;
  for (int32_t clickIdx = 1; clickIdx <= clickCount; clickIdx++) {
    CGEventRef down = CGEventCreateMouseEvent(source, downType, targetPt, button);
    CGEventRef up = CGEventCreateMouseEvent(source, upType, targetPt, button);
    if (down == NULL || up == NULL) {
      if (down != NULL) CFRelease(down);
      if (up != NULL) CFRelease(up);
      ok = false;
      break;
    }
    CGEventSetIntegerValueField(down, kCGMouseEventClickState, clickIdx);
    CGEventSetIntegerValueField(up, kCGMouseEventClickState, clickIdx);
    // 显式覆写修饰键掩码（含 0），避免用户物理按住修饰键污染普通点击。
    CGEventSetFlags(down, flags);
    CGEventSetFlags(up, flags);
    PostTimestampedHidEvent(down);
    usleep(28000);
    PostTimestampedHidEvent(up);
    CFRelease(down);
    CFRelease(up);
    if (clickIdx < clickCount) usleep(26000);
  }
  if (source != NULL) CFRelease(source);

  FinishFocusTransaction(&tx, job->flag, job->flag, 28000);
  return ok;
}

static bool ExecuteMouseDragBlocking(const InputOperationJob *job) {
  if (job->targetPid == getpid()) return false;
  const int32_t steps = ClampInt32(job->paramA, 2, 30);
  const FocusTransaction tx = BeginFocusTransaction(job->targetPid, job->targetWindowId, true, 120);
  const CGPoint startPt = CGPointMake(job->x, job->y);
  const CGPoint endPt = CGPointMake(job->toX, job->toY);
  if (!WaitForPointSafe(startPt, (pid_t)job->targetPid, 80)) {
    FinishFocusTransaction(&tx, false, job->flag, 0);
    return false;
  }

  CGEventSourceRef source = CreateZeroSuppressionSource();
  CGEventRef move = CGEventCreateMouseEvent(source, kCGEventMouseMoved, startPt, kCGMouseButtonLeft);
  if (move != NULL) {
    PostTimestampedHidEvent(move);
    CFRelease(move);
    usleep(12000);
  }
  CGEventRef down =
      CGEventCreateMouseEvent(source, kCGEventLeftMouseDown, startPt, kCGMouseButtonLeft);
  if (down == NULL) {
    if (source != NULL) CFRelease(source);
    FinishFocusTransaction(&tx, false, job->flag, 0);
    return false;
  }
  CGEventSetFlags(down, 0);
  PostTimestampedHidEvent(down);
  CFRelease(down);
  usleep(16000);

  for (int32_t step = 1; step <= steps; step++) {
    const double t = (double)step / (double)steps;
    const CGPoint cur = CGPointMake(job->x + (job->toX - job->x) * t,
                                    job->y + (job->toY - job->y) * t);
    CGEventRef drag =
        CGEventCreateMouseEvent(source, kCGEventLeftMouseDragged, cur, kCGMouseButtonLeft);
    if (drag != NULL) {
      CGEventSetFlags(drag, 0);
      PostTimestampedHidEvent(drag);
      CFRelease(drag);
    }
    usleep(8000);
  }

  CGEventRef up = CGEventCreateMouseEvent(source, kCGEventLeftMouseUp, endPt, kCGMouseButtonLeft);
  const bool released = up != NULL;
  if (up != NULL) {
    CGEventSetFlags(up, 0);
    PostTimestampedHidEvent(up);
    CFRelease(up);
  }
  if (source != NULL) CFRelease(source);

  FinishFocusTransaction(&tx, job->flag, job->flag, 28000);
  return released;
}

static bool ExecuteMouseScrollBlocking(const InputOperationJob *job) {
  if (job->targetPid == getpid()) return false;
  const FocusTransaction tx =
      BeginFocusTransaction(job->targetPid, job->targetWindowId, job->flag, 180);
  const CGPoint targetPt = CGPointMake(job->x, job->y);
  if (!WaitForPointSafe(targetPt, (pid_t)job->targetPid, 60)) {
    FinishFocusTransaction(&tx, false, true, 0);
    return false;
  }

  CGEventSourceRef source = CreateZeroSuppressionSource();
  CGEventRef move =
      CGEventCreateMouseEvent(source, kCGEventMouseMoved, targetPt, kCGMouseButtonLeft);
  if (move != NULL) {
    PostTimestampedHidEvent(move);
    CFRelease(move);
    usleep(10000);
  }
  CGEventRef scroll = CGEventCreateScrollWheelEvent(
      source, kCGScrollEventUnitPixel, 2, NegateInt32Safely(job->paramB),
      NegateInt32Safely(job->paramA));
  const bool posted = scroll != NULL;
  if (scroll != NULL) {
    CGEventSetLocation(scroll, targetPt);
    PostTimestampedHidEvent(scroll);
    CFRelease(scroll);
  }
  if (source != NULL) CFRelease(source);

  const bool shouldRestoreCursor = job->targetPid > 0 || job->flag;
  FinishFocusTransaction(&tx, shouldRestoreCursor, true, shouldRestoreCursor ? 18000 : 0);
  return posted;
}

static bool ExecuteKeyTapBlocking(const InputOperationJob *job) {
  const pid_t selfPid = getpid();
  if (job->targetPid == selfPid) return false;
  const FocusTransaction tx = BeginFocusTransaction(job->targetPid, 0, true, 180);

  // 投递键盘前强制核对实时前台 PID，防止任何组合键误触 MyDSH 自身进程导致退出或失焦。
  const pid_t frontPid = QueryFrontmostPid();
  if (frontPid == selfPid || (job->targetPid > 0 && frontPid != (pid_t)job->targetPid)) {
    FinishFocusTransaction(&tx, false, job->flag, 0);
    return false;
  }

  CGEventSourceRef source = CreateZeroSuppressionSource();
  const CGEventFlags flags = EventFlagsFromMask((uint32_t)job->paramB);
  CGEventRef down = CGEventCreateKeyboardEvent(source, (CGKeyCode)job->paramA, true);
  CGEventRef up = CGEventCreateKeyboardEvent(source, (CGKeyCode)job->paramA, false);
  const bool ok = (down != NULL && up != NULL);
  if (ok) {
    CGEventSetFlags(down, flags);
    CGEventSetFlags(up, flags);
    PostTimestampedHidEvent(down);
    usleep(22000);
    PostTimestampedHidEvent(up);
  }
  if (down != NULL) CFRelease(down);
  if (up != NULL) CFRelease(up);
  if (source != NULL) CFRelease(source);

  FinishFocusTransaction(&tx, false, job->flag, 28000);
  return ok;
}

static void RunInputAsyncExecute(napi_env env, void *data) {
  (void)env;
  InputOperationJob *job = (InputOperationJob *)data;
  switch (job->kind) {
    case kInputOpAxPress:
      job->succeeded = ExecuteAxPressBlocking(job->targetPid, job->x, job->y);
      break;
    case kInputOpAxSetText:
      job->succeeded =
          ExecuteAxSetTextBlocking(job->targetPid, job->x, job->y, job->utf8Text, job->utf8Len);
      break;
    case kInputOpMouseClick:
      job->succeeded = ExecuteMouseClickBlocking(job);
      break;
    case kInputOpMouseDrag:
      job->succeeded = ExecuteMouseDragBlocking(job);
      break;
    case kInputOpMouseScroll:
      job->succeeded = ExecuteMouseScrollBlocking(job);
      break;
    case kInputOpKeyTap:
      job->succeeded = ExecuteKeyTapBlocking(job);
      break;
  }
}

static void RunInputAsyncComplete(napi_env env, napi_status status, void *data) {
  InputOperationJob *job = (InputOperationJob *)data;
  if (status != napi_cancelled) {
    napi_resolve_deferred(env, job->deferred, MakeJsBool(env, status == napi_ok && job->succeeded));
  }
  napi_delete_async_work(env, job->work);
  free(job->utf8Text);
  free(job);
}

static napi_value QueueAsyncInputJob(napi_env env, InputOperationJob *job, const char *workName) {
  napi_value promise = NULL;
  napi_value label = NULL;
  if (napi_create_promise(env, &job->deferred, &promise) != napi_ok || promise == NULL) {
    free(job->utf8Text);
    free(job);
    return MakeJsBool(env, false);
  }
  if (napi_create_string_utf8(env, workName, NAPI_AUTO_LENGTH, &label) != napi_ok ||
      napi_create_async_work(env, NULL, label, RunInputAsyncExecute, RunInputAsyncComplete, job,
                             &job->work) != napi_ok ||
      napi_queue_async_work(env, job->work) != napi_ok) {
    if (job->work != NULL) napi_delete_async_work(env, job->work);
    napi_resolve_deferred(env, job->deferred, MakeJsBool(env, false));
    free(job->utf8Text);
    free(job);
    return promise;
  }
  return promise;
}

// ============================================================================
// N-API 导出入口实现
// ============================================================================

static napi_value ExportCheckPermissions(napi_env env, napi_callback_info info) {
  (void)info;
  napi_value obj = NULL;
  napi_create_object(env, &obj);
  SetJsBool(env, obj, "accessibility", AXIsProcessTrusted());
  SetJsBool(env, obj, "screenRecording", CGPreflightScreenCaptureAccess());
  return obj;
}

static napi_value ExportRequestPermissions(napi_env env, napi_callback_info info) {
  (void)info;
  NSDictionary *opts = @{(__bridge id)kAXTrustedCheckOptionPrompt : @YES};
  const bool axOk = AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)opts);
  const bool screenOk = CGRequestScreenCaptureAccess();
  napi_value obj = NULL;
  napi_create_object(env, &obj);
  SetJsBool(env, obj, "accessibility", axOk);
  SetJsBool(env, obj, "screenRecording", screenOk);
  return obj;
}

static napi_value ExportListWindows(napi_env env, napi_callback_info info) {
  (void)info;
  napi_value array = NULL;
  napi_create_array(env, &array);
  @autoreleasepool {
    @try {
      const pid_t frontPid = QueryFrontmostPid();
      CFArrayRef rawList = CGWindowListCopyWindowInfo(
          kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID);
      if (rawList == NULL) return array;
      NSArray *entries = (__bridge_transfer NSArray *)rawList;
      uint32_t outIndex = 0;

      for (NSDictionary *entry in entries) {
        NSNumber *layerNum = entry[(__bridge NSString *)kCGWindowLayer];
        const int layer = layerNum != nil ? layerNum.intValue : 0;
        if (!IsInteractiveWindowLayer(layer)) continue;

        NSNumber *alphaNum = entry[(__bridge NSString *)kCGWindowAlpha];
        if (alphaNum != nil && alphaNum.doubleValue <= 0.01) continue;

        NSDictionary *boundsDict = entry[(__bridge NSString *)kCGWindowBounds];
        CGRect rect = CGRectZero;
        if (boundsDict == nil ||
            !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)boundsDict, &rect)) {
          continue;
        }
        if (rect.size.width < 16.0 || rect.size.height < 16.0) continue;

        NSNumber *widNum = entry[(__bridge NSString *)kCGWindowNumber];
        NSNumber *pidNum = entry[(__bridge NSString *)kCGWindowOwnerPID];
        NSString *appName = entry[(__bridge NSString *)kCGWindowOwnerName] ?: @"";
        NSString *title = entry[(__bridge NSString *)kCGWindowName] ?: @"";
        const pid_t pid = pidNum != nil ? (pid_t)pidNum.intValue : 0;
        NSRunningApplication *app =
            pid > 0 ? [NSRunningApplication runningApplicationWithProcessIdentifier:pid] : nil;
        NSString *bundleId = app.bundleIdentifier ?: @"";

        napi_value item = NULL;
        napi_create_object(env, &item);
        SetJsDouble(env, item, "windowId", widNum != nil ? widNum.doubleValue : 0.0);
        SetJsDouble(env, item, "pid", (double)pid);
        SetJsNsString(env, item, "appName", appName);
        SetJsNsString(env, item, "bundleId", bundleId);
        SetJsNsString(env, item, "title", title);
        SetJsDouble(env, item, "layer", (double)layer);
        SetJsBool(env, item, "isFrontmost", pid > 0 && pid == frontPid);
        napi_set_named_property(env, item, "bounds", MakeJsRect(env, rect));
        napi_set_element(env, array, outIndex++, item);
      }
    } @catch (NSException *ex) {
      (void)ex;
    }
  }
  return array;
}

static napi_value ExportFocusWindow(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2] = {NULL, NULL};
  int32_t pid = 0;
  int32_t windowId = 0;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1 ||
      !ReadInt32Arg(env, argv[0], &pid) || pid <= 0 || pid == getpid()) {
    return MakeJsBool(env, false);
  }
  if (argc >= 2) ReadInt32Arg(env, argv[1], &windowId);
  RequestActivatePidAsync((pid_t)pid);
  if (windowId > 0) RaiseTargetAxWindow(pid, windowId);
  return MakeJsBool(env, true);
}

static napi_value ExportCaptureWindowPng(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2] = {NULL, NULL};
  int32_t windowId = 0;
  int32_t maxLongEdge = kDefaultMaxLongEdge;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1 ||
      !ReadInt32Arg(env, argv[0], &windowId) || windowId <= 0) {
    return MakeJsNull(env);
  }
  if (argc >= 2) ReadInt32Arg(env, argv[1], &maxLongEdge);
  WindowCaptureJob job = {.windowId = windowId, .maxLongEdge = maxLongEdge};
  ExecuteWindowCaptureBlocking(&job);
  napi_value result = BuildCaptureJsResult(env, &job);
  free(job.pngBytes);
  return result;
}

static napi_value ExportCaptureWindowPngAsync(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2] = {NULL, NULL};
  int32_t windowId = 0;
  int32_t maxLongEdge = kDefaultMaxLongEdge;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) == napi_ok) {
    if (argc >= 1) ReadInt32Arg(env, argv[0], &windowId);
    if (argc >= 2) ReadInt32Arg(env, argv[1], &maxLongEdge);
  }

  WindowCaptureJob *job = (WindowCaptureJob *)calloc(1, sizeof(WindowCaptureJob));
  if (job == NULL) return MakeJsNull(env);
  job->windowId = windowId;
  job->maxLongEdge = maxLongEdge;

  napi_value promise = NULL;
  napi_value label = NULL;
  if (napi_create_promise(env, &job->deferred, &promise) != napi_ok || promise == NULL) {
    free(job);
    return MakeJsNull(env);
  }
  if (napi_create_string_utf8(env, "mydsh.captureWindowPng", NAPI_AUTO_LENGTH, &label) != napi_ok ||
      napi_create_async_work(env, NULL, label, RunCaptureAsyncExecute, RunCaptureAsyncComplete, job,
                             &job->work) != napi_ok ||
      napi_queue_async_work(env, job->work) != napi_ok) {
    if (job->work != NULL) napi_delete_async_work(env, job->work);
    napi_resolve_deferred(env, job->deferred, MakeJsNull(env));
    free(job);
    return promise;
  }
  return promise;
}

static napi_value ExportGetUiTree(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3] = {NULL, NULL, NULL};
  int32_t pid = 0;
  int32_t windowId = 0;
  int32_t maxNodes = kDefaultUiMaxNodes;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) == napi_ok) {
    if (argc >= 1) ReadInt32Arg(env, argv[0], &pid);
    if (argc >= 2) ReadInt32Arg(env, argv[1], &windowId);
    if (argc >= 3) ReadInt32Arg(env, argv[2], &maxNodes);
  }
  UiTreeJob job = {.pid = pid, .windowId = windowId, .maxNodes = maxNodes};
  ExecuteUiTreeBlocking(&job);
  napi_value result = BuildUiTreeJsArray(env, job.nodes, job.count);
  FreeUiNodeSnapshots(job.nodes, job.count);
  return result;
}

static napi_value ExportGetUiTreeAsync(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3] = {NULL, NULL, NULL};
  int32_t pid = 0;
  int32_t windowId = 0;
  int32_t maxNodes = kDefaultUiMaxNodes;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) == napi_ok) {
    if (argc >= 1) ReadInt32Arg(env, argv[0], &pid);
    if (argc >= 2) ReadInt32Arg(env, argv[1], &windowId);
    if (argc >= 3) ReadInt32Arg(env, argv[2], &maxNodes);
  }

  UiTreeJob *job = (UiTreeJob *)calloc(1, sizeof(UiTreeJob));
  if (job == NULL) return BuildUiTreeJsArray(env, NULL, 0);
  job->pid = pid;
  job->windowId = windowId;
  job->maxNodes = maxNodes;

  napi_value promise = NULL;
  napi_value label = NULL;
  if (napi_create_promise(env, &job->deferred, &promise) != napi_ok || promise == NULL) {
    free(job);
    return BuildUiTreeJsArray(env, NULL, 0);
  }
  if (napi_create_string_utf8(env, "mydsh.getUiTree", NAPI_AUTO_LENGTH, &label) != napi_ok ||
      napi_create_async_work(env, NULL, label, RunUiTreeAsyncExecute, RunUiTreeAsyncComplete, job,
                             &job->work) != napi_ok ||
      napi_queue_async_work(env, job->work) != napi_ok) {
    if (job->work != NULL) napi_delete_async_work(env, job->work);
    napi_resolve_deferred(env, job->deferred, BuildUiTreeJsArray(env, NULL, 0));
    free(job);
    return promise;
  }
  return promise;
}

static napi_value ExportGetCursorPosition(napi_env env, napi_callback_info info) {
  (void)info;
  const CGPoint loc = ReadSystemCursorPoint();
  napi_value obj = NULL;
  napi_create_object(env, &obj);
  SetJsDouble(env, obj, "x", loc.x);
  SetJsDouble(env, obj, "y", loc.y);
  return obj;
}

static napi_value ExportMouseMove(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2] = {NULL, NULL};
  double x = 0.0;
  double y = 0.0;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 2 ||
      !ReadFiniteDoubleArg(env, argv[0], &x) || !ReadFiniteDoubleArg(env, argv[1], &y)) {
    return MakeJsBool(env, false);
  }
  CGEventSourceRef source = CreateZeroSuppressionSource();
  CGEventRef move =
      CGEventCreateMouseEvent(source, kCGEventMouseMoved, CGPointMake(x, y), kCGMouseButtonLeft);
  if (move != NULL) {
    PostTimestampedHidEvent(move);
    CFRelease(move);
  }
  if (source != NULL) CFRelease(source);
  return MakeJsBool(env, move != NULL);
}

static bool ParseClickArguments(napi_env env, napi_callback_info info, InputOperationJob *out) {
  size_t argc = 8;
  napi_value argv[8] = {NULL};
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 2 ||
      !ReadFiniteDoubleArg(env, argv[0], &out->x) || !ReadFiniteDoubleArg(env, argv[1], &out->y)) {
    napi_throw_type_error(env, NULL, "mouseClick 需要提供有限坐标 (x, y)");
    return false;
  }
  out->kind = kInputOpMouseClick;
  out->paramB = 1;
  if (argc >= 3) ReadInt32Arg(env, argv[2], &out->paramA);
  if (argc >= 4) ReadInt32Arg(env, argv[3], &out->paramB);
  if (argc >= 5) ReadInt32Arg(env, argv[4], &out->paramC);
  if (argc >= 6) ReadInt32Arg(env, argv[5], &out->targetPid);
  if (argc >= 7) ReadInt32Arg(env, argv[6], &out->targetWindowId);
  if (argc >= 8) ReadBoolArg(env, argv[7], &out->flag);
  return true;
}

static napi_value ExportMouseClick(napi_env env, napi_callback_info info) {
  InputOperationJob job = {0};
  if (!ParseClickArguments(env, info, &job)) return NULL;
  return MakeJsBool(env, ExecuteMouseClickBlocking(&job));
}

static napi_value ExportMouseClickAsync(napi_env env, napi_callback_info info) {
  InputOperationJob *job = (InputOperationJob *)calloc(1, sizeof(InputOperationJob));
  if (job == NULL) return MakeJsBool(env, false);
  if (!ParseClickArguments(env, info, job)) {
    free(job);
    return NULL;
  }
  return QueueAsyncInputJob(env, job, "mydsh.mouseClick");
}

static bool ParseDragArguments(napi_env env, napi_callback_info info, InputOperationJob *out) {
  size_t argc = 8;
  napi_value argv[8] = {NULL};
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 4 ||
      !ReadFiniteDoubleArg(env, argv[0], &out->x) || !ReadFiniteDoubleArg(env, argv[1], &out->y) ||
      !ReadFiniteDoubleArg(env, argv[2], &out->toX) ||
      !ReadFiniteDoubleArg(env, argv[3], &out->toY)) {
    napi_throw_type_error(env, NULL, "mouseDrag 需要起点与终点坐标");
    return false;
  }
  out->kind = kInputOpMouseDrag;
  out->paramA = 12;
  if (argc >= 5) ReadInt32Arg(env, argv[4], &out->paramA);
  if (argc >= 6) ReadInt32Arg(env, argv[5], &out->targetPid);
  if (argc >= 7) ReadInt32Arg(env, argv[6], &out->targetWindowId);
  if (argc >= 8) ReadBoolArg(env, argv[7], &out->flag);
  return true;
}

static napi_value ExportMouseDrag(napi_env env, napi_callback_info info) {
  InputOperationJob job = {0};
  if (!ParseDragArguments(env, info, &job)) return NULL;
  return MakeJsBool(env, ExecuteMouseDragBlocking(&job));
}

static napi_value ExportMouseDragAsync(napi_env env, napi_callback_info info) {
  InputOperationJob *job = (InputOperationJob *)calloc(1, sizeof(InputOperationJob));
  if (job == NULL) return MakeJsBool(env, false);
  if (!ParseDragArguments(env, info, job)) {
    free(job);
    return NULL;
  }
  return QueueAsyncInputJob(env, job, "mydsh.mouseDrag");
}

static bool ParseScrollArguments(napi_env env, napi_callback_info info, InputOperationJob *out) {
  size_t argc = 7;
  napi_value argv[7] = {NULL};
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 4 ||
      !ReadFiniteDoubleArg(env, argv[0], &out->x) || !ReadFiniteDoubleArg(env, argv[1], &out->y) ||
      !ReadInt32Arg(env, argv[2], &out->paramA) || !ReadInt32Arg(env, argv[3], &out->paramB)) {
    napi_throw_type_error(env, NULL, "mouseScroll 需要坐标与滚动偏移量");
    return false;
  }
  out->kind = kInputOpMouseScroll;
  if (argc >= 5) ReadInt32Arg(env, argv[4], &out->targetPid);
  if (argc >= 6) ReadInt32Arg(env, argv[5], &out->targetWindowId);
  if (argc >= 7) ReadBoolArg(env, argv[6], &out->flag);
  return true;
}

static napi_value ExportMouseScroll(napi_env env, napi_callback_info info) {
  InputOperationJob job = {0};
  if (!ParseScrollArguments(env, info, &job)) return NULL;
  return MakeJsBool(env, ExecuteMouseScrollBlocking(&job));
}

static napi_value ExportMouseScrollAsync(napi_env env, napi_callback_info info) {
  InputOperationJob *job = (InputOperationJob *)calloc(1, sizeof(InputOperationJob));
  if (job == NULL) return MakeJsBool(env, false);
  if (!ParseScrollArguments(env, info, job)) {
    free(job);
    return NULL;
  }
  return QueueAsyncInputJob(env, job, "mydsh.mouseScroll");
}

static bool ParseKeyTapArguments(napi_env env, napi_callback_info info, InputOperationJob *out) {
  size_t argc = 4;
  napi_value argv[4] = {NULL};
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1 ||
      !ReadInt32Arg(env, argv[0], &out->paramA) || out->paramA < 0 || out->paramA > 255) {
    napi_throw_type_error(env, NULL, "keyTap 需要有效 macOS 虚拟键码");
    return false;
  }
  out->kind = kInputOpKeyTap;
  if (argc >= 2) ReadInt32Arg(env, argv[1], &out->paramB);
  if (argc >= 3) ReadInt32Arg(env, argv[2], &out->targetPid);
  if (argc >= 4) ReadBoolArg(env, argv[3], &out->flag);
  return true;
}

static napi_value ExportKeyTap(napi_env env, napi_callback_info info) {
  InputOperationJob job = {0};
  if (!ParseKeyTapArguments(env, info, &job)) return NULL;
  return MakeJsBool(env, ExecuteKeyTapBlocking(&job));
}

static napi_value ExportKeyTapAsync(napi_env env, napi_callback_info info) {
  InputOperationJob *job = (InputOperationJob *)calloc(1, sizeof(InputOperationJob));
  if (job == NULL) return MakeJsBool(env, false);
  if (!ParseKeyTapArguments(env, info, job)) {
    free(job);
    return NULL;
  }
  return QueueAsyncInputJob(env, job, "mydsh.keyTap");
}

static napi_value ExportAxPressAt(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3] = {NULL};
  int32_t pid = 0;
  double x = 0.0;
  double y = 0.0;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 3 ||
      !ReadInt32Arg(env, argv[0], &pid) || !ReadFiniteDoubleArg(env, argv[1], &x) ||
      !ReadFiniteDoubleArg(env, argv[2], &y)) {
    return MakeJsBool(env, false);
  }
  return MakeJsBool(env, ExecuteAxPressBlocking(pid, x, y));
}

static napi_value ExportAxPressAtAsync(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3] = {NULL};
  InputOperationJob *job = (InputOperationJob *)calloc(1, sizeof(InputOperationJob));
  if (job == NULL) return MakeJsBool(env, false);
  job->kind = kInputOpAxPress;
  int32_t pid = 0;
  double x = 0.0;
  double y = 0.0;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) == napi_ok && argc >= 3 &&
      ReadInt32Arg(env, argv[0], &pid) && ReadFiniteDoubleArg(env, argv[1], &x) &&
      ReadFiniteDoubleArg(env, argv[2], &y)) {
    job->targetPid = pid;
    job->x = x;
    job->y = y;
  }
  return QueueAsyncInputJob(env, job, "mydsh.axPressAt");
}

static bool ReadUtf8Argument(napi_env env, napi_value val, char **outBuf, size_t *outLen) {
  size_t len = 0;
  if (napi_get_value_string_utf8(env, val, NULL, 0, &len) != napi_ok) return false;
  char *buf = (char *)calloc(len + 1, 1);
  if (buf == NULL) return false;
  if (napi_get_value_string_utf8(env, val, buf, len + 1, &len) != napi_ok) {
    free(buf);
    return false;
  }
  *outBuf = buf;
  *outLen = len;
  return true;
}

static napi_value ExportAxSetTextAt(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value argv[4] = {NULL};
  int32_t pid = 0;
  double x = NAN;
  double y = NAN;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 4 ||
      !ReadInt32Arg(env, argv[0], &pid)) {
    return MakeJsBool(env, false);
  }
  double rx = NAN;
  double ry = NAN;
  if (ReadFiniteDoubleArg(env, argv[1], &rx) && ReadFiniteDoubleArg(env, argv[2], &ry)) {
    x = rx;
    y = ry;
  }
  char *utf8 = NULL;
  size_t len = 0;
  if (!ReadUtf8Argument(env, argv[3], &utf8, &len)) return MakeJsBool(env, false);
  const bool ok = ExecuteAxSetTextBlocking(pid, x, y, utf8, len);
  free(utf8);
  return MakeJsBool(env, ok);
}

static napi_value ExportAxSetTextAtAsync(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value argv[4] = {NULL};
  InputOperationJob *job = (InputOperationJob *)calloc(1, sizeof(InputOperationJob));
  if (job == NULL) return MakeJsBool(env, false);
  job->kind = kInputOpAxSetText;
  job->x = NAN;
  job->y = NAN;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) == napi_ok && argc >= 4 &&
      ReadInt32Arg(env, argv[0], &job->targetPid)) {
    double rx = NAN;
    double ry = NAN;
    if (ReadFiniteDoubleArg(env, argv[1], &rx) && ReadFiniteDoubleArg(env, argv[2], &ry)) {
      job->x = rx;
      job->y = ry;
    }
    ReadUtf8Argument(env, argv[3], &job->utf8Text, &job->utf8Len);
  }
  return QueueAsyncInputJob(env, job, "mydsh.axSetTextAt");
}

static napi_value ExportTypeText(napi_env env, napi_callback_info info) {
  (void)info;
  // macOS 上文本键入由上层驱动按需走 AXSetText 或安全剪贴板粘贴，此处返回 false 触发标准路由。
  return MakeJsBool(env, false);
}

static napi_value ExportReleaseAllModifiers(napi_env env, napi_callback_info info) {
  (void)info;
  // 依次释放左右 Command / Shift / Option / Control，防止异常中断后修饰键卡死。
  static const CGKeyCode kAllModifierKeyCodes[] = {55, 54, 56, 60, 58, 61, 59, 62};
  const size_t total = sizeof(kAllModifierKeyCodes) / sizeof(kAllModifierKeyCodes[0]);
  for (size_t i = 0; i < total; i++) {
    CGEventRef keyUp = CGEventCreateKeyboardEvent(NULL, kAllModifierKeyCodes[i], false);
    if (keyUp != NULL) {
      CGEventSetFlags(keyUp, 0);
      PostTimestampedHidEvent(keyUp);
      CFRelease(keyUp);
    }
  }
  return MakeJsBool(env, true);
}

// ============================================================================
// 模块导出注册
// ============================================================================

static napi_value RegisterComputerUseMacModule(napi_env env, napi_value exports) {
  const napi_property_descriptor methods[] = {
      {"checkPermissions", NULL, ExportCheckPermissions, NULL, NULL, NULL, napi_default, NULL},
      {"requestPermissions", NULL, ExportRequestPermissions, NULL, NULL, NULL, napi_default, NULL},
      {"listWindows", NULL, ExportListWindows, NULL, NULL, NULL, napi_default, NULL},
      {"focusWindow", NULL, ExportFocusWindow, NULL, NULL, NULL, napi_default, NULL},
      {"captureWindowPng", NULL, ExportCaptureWindowPng, NULL, NULL, NULL, napi_default, NULL},
      {"captureWindowPngAsync", NULL, ExportCaptureWindowPngAsync, NULL, NULL, NULL, napi_default,
       NULL},
      {"getUiTree", NULL, ExportGetUiTree, NULL, NULL, NULL, napi_default, NULL},
      {"getUiTreeAsync", NULL, ExportGetUiTreeAsync, NULL, NULL, NULL, napi_default, NULL},
      {"axPressAt", NULL, ExportAxPressAt, NULL, NULL, NULL, napi_default, NULL},
      {"axPressAtAsync", NULL, ExportAxPressAtAsync, NULL, NULL, NULL, napi_default, NULL},
      {"axSetTextAt", NULL, ExportAxSetTextAt, NULL, NULL, NULL, napi_default, NULL},
      {"axSetTextAtAsync", NULL, ExportAxSetTextAtAsync, NULL, NULL, NULL, napi_default, NULL},
      {"getCursorPosition", NULL, ExportGetCursorPosition, NULL, NULL, NULL, napi_default, NULL},
      {"mouseMove", NULL, ExportMouseMove, NULL, NULL, NULL, napi_default, NULL},
      {"mouseClick", NULL, ExportMouseClick, NULL, NULL, NULL, napi_default, NULL},
      {"mouseClickAsync", NULL, ExportMouseClickAsync, NULL, NULL, NULL, napi_default, NULL},
      {"mouseDrag", NULL, ExportMouseDrag, NULL, NULL, NULL, napi_default, NULL},
      {"mouseDragAsync", NULL, ExportMouseDragAsync, NULL, NULL, NULL, napi_default, NULL},
      {"mouseScroll", NULL, ExportMouseScroll, NULL, NULL, NULL, napi_default, NULL},
      {"mouseScrollAsync", NULL, ExportMouseScrollAsync, NULL, NULL, NULL, napi_default, NULL},
      {"keyTap", NULL, ExportKeyTap, NULL, NULL, NULL, napi_default, NULL},
      {"keyTapAsync", NULL, ExportKeyTapAsync, NULL, NULL, NULL, napi_default, NULL},
      {"typeText", NULL, ExportTypeText, NULL, NULL, NULL, napi_default, NULL},
      {"releaseAllModifiers", NULL, ExportReleaseAllModifiers, NULL, NULL, NULL, napi_default, NULL},
  };
  napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods);
  return exports;
}

NAPI_MODULE(mydsh_computer_use, RegisterComputerUseMacModule)
