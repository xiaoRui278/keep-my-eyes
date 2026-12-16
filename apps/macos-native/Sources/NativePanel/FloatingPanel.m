// 护眼之伴 · 悬浮轻提醒（原生 NSPanel）
//
// 参考 CodeIsland (wxtsky/CodeIsland) 的关键机制：
//  - NSPanel: .borderless + .nonactivatingPanel，级别 screenSaver（盖住全屏应用）
//  - canBecomeKeyWindow = NO：不抢前台应用焦点
//  - override constrainFrameRect：阻止 AppKit 把无边框窗口压到菜单栏以下（贴顶核心）
//  - contentView acceptsFirstMouse = YES：首次点击即可交互/拖动
//  - NSEvent 本地监视器做水平拖动（5px 阈值），Y 恒定贴屏幕顶部，松手存偏移
//  - 多屏跟随：CGWindowListCopyWindowInfo 查前台 App 最大可见窗口，中心点命中目标屏，
//    前台 App 切换 / 显示器参数变化 / 1.5s 轮询触发，动画跳屏；每屏独立记忆拖动偏移
//
// 形态：默认收起成贴顶小胶囊；鼠标悬停或有提醒时展开成完整卡片；
//       鼠标离开延时自动收起。窗口中心 X 恒定，展开/收起向两侧生长。

#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <QuartzCore/QuartzCore.h>

// 收起态做成扁长条：宽度取主屏 1/5（居中时两侧露出刘海之外），
// 高度取【所在屏】菜单栏的真实视觉高度（顶部缺口，逐屏计算，见
// KMECollapsedHeightForScreen）——刘海屏 ≈38pt、外接屏 24pt。
// 展开态在收起宽度基础上加宽，容纳一排操作按钮。
static const CGFloat kExpandedHeight = 168.0;

/// 收起态高度 = 【目标屏】菜单栏的真实视觉高度（顶部缺口），实现见 KMEChosenScreen 之后。
/// 必须逐屏计算、绝不能全局缓存一次：刘海屏菜单栏 ≈38pt、外接屏只有 24pt，
/// 用主屏算出的全局值搬到外接屏必然偏高。
static const CGFloat kDragThreshold = 5.0;
static NSString *const kOffsetKey = @"kme_floating_horizontal_offset";

static void (*g_on_rest)(void) = NULL;
static void (*g_on_close)(void) = NULL;
static void (*g_on_skip)(void) = NULL;
static void (*g_on_open_main)(void) = NULL;
/// 点击状态徽标（待机/检测中）请求开关实时眨眼检测；未注册时点击无效果。
static void (*g_on_toggle_detect)(void) = NULL;
/// 展开态的「实时检测」开关按钮（eye / eye.slash）；状态由前端权威驱动。
static NSButton *g_detectToggleButton = nil;
static BOOL g_detectEnabled = NO;

// 弹簧补间前向声明（KMEActionTarget.springTick 在类实现中调用）
static void KMESpringTickImpl(void);
// 垂降动画帧（KMEActionTarget.descendTick 在类实现中调用，实现见垂降段）
static void KMEDescendTick(void);

static NSPanel *g_panel = nil;
static id g_dragMonitor = nil;
static NSTrackingArea *g_trackingArea = nil;
static NSTimer *g_collapseTimer = nil;
static NSDate *g_ignoreHoverUntil = nil;
static BOOL g_expanded = NO;

static NSView *g_expandedBox = nil;
static NSView *g_collapsedBox = nil;
static NSTextField *g_titleLabel = nil;
static NSTextField *g_detailLabel = nil;
static NSTextField *g_countLabel = nil; // 收起态右侧数字（今日眨眼数）
static NSTextField *g_expandedCountLabel = nil; // 展开态：今日眨眼数
static NSTextField *g_expandedRestLabel = nil;  // 展开态：今日休息数
// 数值缓存：收起/展开内容重建（跨屏跳转、面板初始化）时标签会被重建，
// 必须用最后一次推送的值初始化，否则计数归零、与主界面不一致。
static int g_cachedBlinkCount = 0;
static int g_cachedRestCount = 0;
// 状态文字徽标：机器人右侧的小标签（检测中/待机/该眨眼了/休息中）
static NSTextField *g_statusLabel = nil;
static NSTextField *g_collapsedStatusLabel = nil;  // 收起态状态文字（与展开态徽标共用 KMEStatusText）
static CALayer *g_contentLayer = nil;              // 面板背景层（圆角随状态切换）

// 机器人状态：0 待机 / 1 检测中 / 2 提醒(眨眼不足) / 3 休息 / 4 提醒(休息预告)
static NSInteger g_robotState = 0;
static NSInteger g_stateBeforeAlert = 0;
static NSTimeInterval g_alertUntil = 0;
static void KMESetRobotState(NSInteger state);  // 前置声明：机器人 drawRect 回落时调用（实现见后）

static CGFloat g_dragStartMouseX = 0.0;
static CGFloat g_dragStartPanelX = 0.0;
static BOOL g_isDragging = NO;

// ── 多屏跟随（CodeIsland 机制）────────────────────────────────
static NSTimer *g_screenWatchTimer = nil;   // 前台 App / Space / 屏幕变化轮询兜底
static NSDate *g_ignoreFollowUntil = nil;   // 用户拖动后短暂抑制跟随，避免立刻被拉回
static BOOL g_followEnabled = NO;

// ── 机器人垂降提醒（休息预告增强）──────────────────────────────
// 顶部卡片展开对专注屏幕内容的用户不够显眼：绳子先垂下来，机器人「看到」
// 绳子后从悬浮窗里跑过去、抓绳滑下提醒，此时悬浮窗里机器人真的消失；提醒完
// 顺绳爬回、跑回悬浮窗原位，最后绳子收起——一条连贯动作。
// 垂降窗是透明、完全点击穿透的独立 NSPanel，左对齐并顶对齐悬浮窗，这样
// 机器人「家」的屏幕坐标与浮窗内机器人重合，离窗/归位不会瞬移穿帮。
// 七阶段：0 绳垂下 → 1 跑到绳边 → 2 抓绳下滑 → 3 悬停 → 4 爬回顶 →
//         5 跑回家 → 6 绳收起。
@class KMEDescendView;
static KMEDescendView *g_descendView = nil;
static NSPanel *g_descendPanel = nil;       // 垂降窗（懒建复用）
static NSTimer *g_descendTimer = nil;       // 60fps 动画驱动
static NSTimeInterval g_descendStart = 0;
static double g_descendHold = 8.0;          // 悬停时长（秒）
static NSInteger g_descendPhase = 0;        // 0..6（见上）
static BOOL g_robotAway = NO;               // 机器人正在绳上（悬浮窗内隐藏）
static void KMESetRobotAway(BOOL away);     // 悬浮窗内机器人隐藏/归位

#pragma mark - 焦点与贴顶

/// 不可成为 key/main 窗口——点击它不会把前台 App 的光标焦点抢走。
@interface KMEFloatingPanel : NSPanel
@end

@implementation KMEFloatingPanel
- (BOOL)canBecomeKeyWindow {
  return NO;
}
- (BOOL)canBecomeMainWindow {
  return NO;
}
/// 关键：AppKit 默认会把无边框窗口约束到菜单栏以下。直接返回原 frame，
/// 让浮窗真正贴住屏幕顶部（有/无刘海都不避让）。
- (NSRect)constrainFrameRect:(NSRect)frameRect toScreen:(NSScreen *)screen {
  return frameRect;
}
@end

#pragma mark - 按钮回调

@interface KMEActionTarget : NSObject
+ (instancetype)shared;
- (void)onRest;
- (void)onClose;
- (void)onOpenMain;
- (void)collapseIfIdle;
- (void)springTick;
@end

#pragma mark - 收起/展开

static void KMESetExpanded(BOOL expanded, BOOL animated);

/// 鼠标悬停跟踪：展开态监听整张卡片，收起态监听小胶囊。
/// 用普通 NSView + 深色半透明 layer 作为唯一一层背景，避免毛玻璃与黑块叠成两层。
@interface KMEFloatingContentView : NSView
@end

@implementation KMEFloatingContentView
- (BOOL)acceptsFirstMouse:(NSEvent *)event {
  return YES;
}

- (void)updateTrackingAreas {
  [super updateTrackingAreas];
  if (g_trackingArea) {
    [self removeTrackingArea:g_trackingArea];
    g_trackingArea = nil;
  }
  g_trackingArea = [[NSTrackingArea alloc] initWithRect:[self bounds]
                                               options:(NSTrackingMouseEnteredAndExited |
                                                        NSTrackingActiveAlways)
                                                 owner:self
                                              userInfo:nil];
  [self addTrackingArea:g_trackingArea];
}

- (void)mouseEntered:(NSEvent *)event {
  // 收起动画刚结束时鼠标可能仍停在原处，短暂忽略避免「收起又立刻展开」循环。
  if (g_ignoreHoverUntil && [g_ignoreHoverUntil timeIntervalSinceNow] > 0) return;
  [g_collapseTimer invalidate];
  g_collapseTimer = nil;
  KMESetExpanded(YES, YES);
}

- (void)mouseExited:(NSEvent *)event {
  if (!g_expanded) return;
  [g_collapseTimer invalidate];
  g_collapseTimer = [NSTimer scheduledTimerWithTimeInterval:0.45
                                                   target:[KMEActionTarget shared]
                                                 selector:@selector(collapseIfIdle)
                                                 userInfo:nil
                                                  repeats:NO];
}
@end

@implementation KMEActionTarget
+ (instancetype)shared {
  static KMEActionTarget *instance = nil;
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{
    instance = [[KMEActionTarget alloc] init];
  });
  return instance;
}
- (void)onRest {
  if (g_on_rest) g_on_rest();
}
- (void)onClose {
  if (g_on_close) g_on_close();
}
- (void)onOpenMain {
  if (g_on_open_main) g_on_open_main();
}
- (void)onSkip {
  if (g_on_skip) g_on_skip();
}
- (void)onToggleDetect {
  if (g_on_toggle_detect) g_on_toggle_detect();
}
- (void)springTick {
  KMESpringTickImpl();
}
- (void)descendTick {
  KMEDescendTick();
}
- (void)collapseIfIdle {
  if (!g_panel || !g_expanded) return;
  // 鼠标已经回到卡片上：继续展开，稍后再检查。
  if (NSPointInRect([NSEvent mouseLocation], [g_panel frame])) {
    [g_collapseTimer invalidate];
    g_collapseTimer = [NSTimer scheduledTimerWithTimeInterval:0.45
                                                     target:self
                                                   selector:@selector(collapseIfIdle)
                                                   userInfo:nil
                                                  repeats:NO];
    return;
  }
  KMESetExpanded(NO, YES);
  g_ignoreHoverUntil = [NSDate dateWithTimeIntervalSinceNow:0.6];
}
@end

#pragma mark - 辅助

static NSImage *KMESymbol(NSString *name, CGFloat size) {
  NSImage *image = nil;
  if (@available(macOS 11.0, *)) {
    image = [NSImage imageWithSystemSymbolName:name accessibilityDescription:nil];
    if (image) {
      // 固定点尺寸 + Regular 字重：不加配置时符号尺寸随环境漂移、笔画偏粗；
      // Regular 在 13pt 下笔画细腻，深底上的观感接近 CodeIsland 的轻量线条。
      NSImageSymbolConfiguration *cfg =
          [NSImageSymbolConfiguration configurationWithPointSize:size
                                                          weight:NSFontWeightRegular];
      image = [image imageWithSymbolConfiguration:cfg];
    }
  }
  if (!image) {
    image = [NSImage imageNamed:NSImageNameActionTemplate];
    [image setSize:NSMakeSize(size, size)];
  }
  return image;
}

/// 命中测试：AppKit 坐标（左下原点）的点落在哪个屏幕。
static NSScreen *KMEScreenContainingPoint(NSPoint p) {
  for (NSScreen *s in [NSScreen screens]) {
    if (NSPointInRect(p, [s frame])) return s;
  }
  return nil;
}

/// 屏幕唯一标识（CGDirectDisplayID）。多屏切换时用它比较，避免指针/坐标误差。
static CGDirectDisplayID KMEScreenID(NSScreen *screen) {
  if (!screen) return 0;
  NSNumber *num = [[screen deviceDescription] objectForKey:@"NSScreenNumber"];
  return num ? (CGDirectDisplayID)[num unsignedIntValue] : 0;
}

/// AppKit 坐标（左下原点）与 CoreGraphics 坐标（左上原点）的 Y 转换基准。
/// CG 原点在主屏左上角，AppKit 原点在主屏左下角，故 y_appkit = 主屏高度 - y_cg。
static CGFloat KMEGlobalCGHeight(void) {
  return [[NSScreen mainScreen] frame].size.height;
}

/// CodeIsland 核心：查询前台 App 的可见窗口，取面积最大者，
/// 用窗口中心点命中目标屏幕。Space / 屏幕焦点变化时重新计算即可跟随。
static NSScreen *KMEFrontmostWindowScreen(void) {
  NSRunningApplication *front = [[NSWorkspace sharedWorkspace] frontmostApplication];
  pid_t frontPID = front ? [front processIdentifier] : 0;
  if (frontPID <= 0) return nil;

  CFArrayRef cfList = CGWindowListCopyWindowInfo(
      kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
      kCGNullWindowID);
  if (!cfList) return nil;
  NSArray *list = (__bridge_transfer NSArray *)cfList;  // ARC 接管后自动释放

  NSRect best = NSZeroRect;
  CGFloat bestArea = 0;
  for (NSDictionary *win in list) {
    NSNumber *owner = [win objectForKey:(__bridge id)kCGWindowOwnerPID];
    if (!owner || [owner intValue] != frontPID) continue;
    // layer==0 才是普通 App 窗口；排除桌面、菜单栏、本浮窗自身的 HUD 层。
    NSNumber *layer = [win objectForKey:(__bridge id)kCGWindowLayer];
    if (layer && [layer intValue] != 0) continue;
    NSNumber *onscreen = [win objectForKey:(__bridge id)kCGWindowIsOnscreen];
    if (onscreen && ![onscreen boolValue]) continue;
    NSDictionary *bounds = [win objectForKey:(__bridge id)kCGWindowBounds];
    if (!bounds) continue;
    CGRect cg;
    CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)bounds, &cg);
    // 忽略极小的辅助窗口（浮窗、菜单、气泡等），避免误判目标屏。
    if (cg.size.width < 120 || cg.size.height < 120) continue;
    CGFloat area = cg.size.width * cg.size.height;
    if (area > bestArea) {
      bestArea = area;
      best = NSRectFromCGRect(cg);
    }
  }
  if (bestArea <= 0) return nil;

  NSPoint centerAppKit = NSMakePoint(NSMidX(best), KMEGlobalCGHeight() - NSMidY(best));
  return KMEScreenContainingPoint(centerAppKit);
}

/// 最终选择：前台窗口所在屏；无前台窗口（如仅 Finder 桌面）时回退主屏。
static NSScreen *KMEChosenScreen(void) {
  return KMEFrontmostWindowScreen() ?: ([NSScreen mainScreen] ?: [[NSScreen screens] firstObject]);
}

/// 收起态高度 = 【目标屏】菜单栏的真实视觉高度（顶部缺口）。
/// 必须逐屏计算、绝不能全局缓存一次：刘海屏菜单栏 ≈38pt、外接屏只有 24pt，
/// 用主屏算出的全局值搬到外接屏必然偏高。
/// 注意 NSStatusBar.thickness 在刘海屏上只返回 24pt（文字行高），
/// 而刘海屏菜单栏实际约 38pt——CodeIsland 占满整个菜单栏区域。
/// 只能量「顶部缺口」：frame.maxY − visibleFrame.maxY。
/// 不能用「总高 − 可用区高」——visibleFrame 同时扣掉了底部 Dock，
/// Dock 的高度会被误算进来，浮窗被撑成一大块竖砖。
static CGFloat KMECollapsedHeightForScreen(NSScreen *screen) {
  CGFloat topGap = screen ? NSMaxY([screen frame]) - NSMaxY([screen visibleFrame]) : 0;
  // 上限 60pt 兜底：菜单栏自动隐藏/异形屏等场景 topGap 可能异常
  if (topGap >= 24.0 && topGap <= 60.0) return topGap;
  CGFloat fallback = [[NSStatusBar systemStatusBar] thickness];
  return fallback < 24.0 ? 24.0 : fallback;
}

/// 面板当前所在屏（按面板中心点定位；定位失败回退前台屏）。
static NSScreen *KMEPanelScreen(void) {
  if (!g_panel) return KMEChosenScreen();
  NSRect f = [g_panel frame];
  NSScreen *s = KMEScreenContainingPoint(NSMakePoint(NSMidX(f), NSMidY(f)));
  return s ?: KMEChosenScreen();
}

/// 面板当前屏的收起高度。
static CGFloat KMECollapsedHeight(void) {
  return KMECollapsedHeightForScreen(KMEPanelScreen());
}

/// 收起态宽度：主屏 1/5，clamp 到 [260, 360]。扁长条居中时两侧露出刘海之外。
static CGFloat KMECollapsedWidth(void) {
  CGFloat sw = [[NSScreen mainScreen] frame].size.width;
  if (sw <= 0) return 280.0;
  return fmax(260.0, fmin(sw / 5.0, 360.0));
}

/// 展开态宽度：收起宽度 + 按钮/文案区增量。
static CGFloat KMEExpandedWidth(void) {
  return KMECollapsedWidth() + 200.0;
}

/// Y 恒定：贴屏幕顶部（AppKit 左下原点，故 maxY - 高度）。
static CGFloat KMETopY(NSScreen *screen, CGFloat height) {
  return NSMaxY([screen frame]) - height;
}

static CGFloat KMECenteredX(NSScreen *screen, CGFloat width) {
  return NSMidX([screen frame]) - width / 2.0;
}

static CGFloat KMEClampX(CGFloat x, NSScreen *screen, CGFloat width) {
  CGFloat minX = NSMinX([screen frame]);
  CGFloat maxX = NSMaxX([screen frame]) - width;
  return fmax(minX, fmin(x, maxX));
}

/// 每块屏独立记忆用户的横向位置；老版本的全局 key 作为主屏初值保留兼容。
static NSString *KMEOffsetKeyForScreen(NSScreen *screen) {
  CGDirectDisplayID did = KMEScreenID(screen);
  if (did == 0) return kOffsetKey;
  return [NSString stringWithFormat:@"%@_%u", kOffsetKey, (unsigned)did];
}
static CGFloat KMEOffsetForScreen(NSScreen *screen) {
  NSUserDefaults *defaults = [NSUserDefaults standardUserDefaults];
  NSString *key = KMEOffsetKeyForScreen(screen);
  CGFloat v = [defaults doubleForKey:key];
  // 主屏首次读取时迁移老版本全局偏移。
  if (v == 0.0 && screen && KMEScreenID(screen) == KMEScreenID([NSScreen mainScreen])) {
    v = [defaults doubleForKey:kOffsetKey];
  }
  return v;
}
static void KMESetOffsetForScreen(CGFloat offset, NSScreen *screen) {
  NSUserDefaults *defaults = [NSUserDefaults standardUserDefaults];
  [defaults setDouble:offset forKey:KMEOffsetKeyForScreen(screen)];
  if (screen && KMEScreenID(screen) == KMEScreenID([NSScreen mainScreen])) {
    [defaults setDouble:offset forKey:kOffsetKey];  // 兼容老 key
  }
}

/// 按中心 X + 该屏用户偏移算出当前尺寸下的 frame。展开/收起时中心恒定。
static NSRect KMEFrameForSize(NSScreen *screen, CGFloat w, CGFloat h) {
  CGFloat offset = KMEOffsetForScreen(screen);
  CGFloat x = KMEClampX(KMECenteredX(screen, w) + offset, screen, w);
  return NSMakeRect(x, KMETopY(screen, h), w, h);
}

/// 按当前状态重排两个内容盒子。
/// 关键：盒子锚定面板【顶边】——面板贴屏顶的那条边在动画全程不动，
/// 收起/展开时内容条稳定在菜单栏位置，只有下方背景区伸缩（CodeIsland 行为）。
/// 若锚在左下角，收起动画中途内容条会沉到面板底部，上方露出大片黑底。
static void KMELayoutBoxes(void) {
  if (!g_expandedBox || !g_collapsedBox || !g_panel) return;
  CGFloat ph = [[g_panel contentView] bounds].size.height;
  // 顶边锚定：宽随面板伸缩、下边距 flexible，顶边距恒为 0
  NSAutoresizingMaskOptions mask = NSViewWidthSizable | NSViewMinYMargin;
  [g_expandedBox setAutoresizingMask:mask];
  [g_collapsedBox setAutoresizingMask:mask];
  [g_expandedBox setFrame:NSMakeRect(0, ph - kExpandedHeight, KMEExpandedWidth(), kExpandedHeight)];
  [g_collapsedBox setFrame:NSMakeRect(0, ph - KMECollapsedHeight(), KMECollapsedWidth(), KMECollapsedHeight())];
}

static void KMEUpdatePosition(void) {
  if (!g_panel) return;
  CGFloat w = g_expanded ? KMEExpandedWidth() : KMECollapsedWidth();
  CGFloat h = g_expanded ? kExpandedHeight : KMECollapsedHeight();
  [g_panel setFrame:KMEFrameForSize(KMEChosenScreen(), w, h) display:YES];
  KMELayoutBoxes();
}

#pragma mark - 帧动画（CodeIsland 手感）

// setFrame:animate: 是系统默认的线性窗口动画，观感生硬。
// 这里用 120fps 定时器驱动 easeOutBack 补间：起步快、收尾带轻微回弹，
// 展开/收起与跨屏移动共用同一套弹簧曲线。
static NSTimer *g_tweenTimer = nil;
static NSRect g_tweenFrom = {{0, 0}, {0, 0}};
static NSRect g_tweenTarget = {{0, 0}, {0, 0}};
static CFAbsoluteTime g_tweenStart = 0;
static const CFTimeInterval kTweenDuration = 0.34;

/// easeOutBack：轻微过冲的出弧线，模拟欠阻尼弹簧
static CGFloat KMETweenProgress(CGFloat p) {
  const CGFloat c1 = 1.35;  // 过冲幅度系数（标准 1.70 太跳，收敛一点）
  const CGFloat c3 = c1 + 1.0;
  CGFloat t = p - 1.0;
  return 1.0 + c3 * t * t * t + c1 * t * t;
}

static void KMETweenFinish(void) {
  [g_panel setFrame:g_tweenTarget display:YES];
  [g_tweenTimer invalidate];
  g_tweenTimer = nil;
}

static void KMEAnimateFrame(NSRect target) {
  if (!g_panel) return;
  g_tweenFrom = [g_panel frame];
  g_tweenTarget = target;
  g_tweenStart = CFAbsoluteTimeGetCurrent();
  if (!g_tweenTimer) {
    g_tweenTimer = [NSTimer timerWithTimeInterval:1.0 / 120.0
                                           target:[KMEActionTarget shared]
                                         selector:@selector(springTick)
                                         userInfo:nil
                                          repeats:YES];
    [[NSRunLoop mainRunLoop] addTimer:g_tweenTimer forMode:NSRunLoopCommonModes];
  }
}

static void KMESpringTickImpl(void) {
  if (!g_panel || !g_tweenTimer) return;
  CGFloat p = (CFAbsoluteTimeGetCurrent() - g_tweenStart) / kTweenDuration;
  if (p >= 1.0) { KMETweenFinish(); return; }
  CGFloat e = KMETweenProgress(p);
  NSRect f;
  f.origin.x = g_tweenFrom.origin.x + (g_tweenTarget.origin.x - g_tweenFrom.origin.x) * e;
  f.origin.y = g_tweenFrom.origin.y + (g_tweenTarget.origin.y - g_tweenFrom.origin.y) * e;
  f.size.width = g_tweenFrom.size.width + (g_tweenTarget.size.width - g_tweenFrom.size.width) * e;
  f.size.height = g_tweenFrom.size.height + (g_tweenTarget.size.height - g_tweenFrom.size.height) * e;
  [g_panel setFrame:f display:YES];
}

static void KMESetExpanded(BOOL expanded, BOOL animated) {
  if (!g_panel || g_expanded == expanded) return;
  g_expanded = expanded;

  CGFloat w = expanded ? KMEExpandedWidth() : KMECollapsedWidth();
  CGFloat h = expanded ? kExpandedHeight : KMECollapsedHeight();

  [g_expandedBox setHidden:!expanded];
  [g_collapsedBox setHidden:expanded];
  KMELayoutBoxes();

  // 收起态贴顶融入菜单栏：去投影光晕、圆角收敛到与高度相称；
  // 展开态是悬浮卡片：恢复投影与大圆角。
  [g_panel setHasShadow:expanded];
  if (g_contentLayer) {
    [g_contentLayer setCornerRadius:expanded ? 14.0 : fmin(12.0, h * 0.42)];
  }

  NSRect frame = KMEFrameForSize(KMEChosenScreen(), w, h);
  if (animated) {
    KMEAnimateFrame(frame);
  } else {
    if (g_tweenTimer) { [g_tweenTimer invalidate]; g_tweenTimer = nil; }
    [g_panel setFrame:frame display:YES];
  }
}

static void KMEBuildCollapsedContent(CGFloat w, CGFloat h);  // 前置声明，实现见下方构建区

/// 跨屏后收起条高度随目标屏菜单栏变化（刘海屏 38 ↔ 外接屏 24），
/// 收起内容（机器人/文字/数字的尺寸与居中）必须按新高度重建，否则溢出或偏沉。
/// 注意：不能走 KMELayoutBoxes——跳屏补间期间面板仍在旧屏上，
/// 它会按旧屏高度覆盖盒子；这里直接按【目标屏】高度顶边布置。
static void KMERebuildCollapsedForScreen(NSScreen *screen) {
  if (!g_panel || g_expanded) return;
  CGFloat h = KMECollapsedHeightForScreen(screen);
  [g_collapsedBox removeFromSuperview];
  KMEBuildCollapsedContent(KMECollapsedWidth(), h);
  [[g_panel contentView] addSubview:g_collapsedBox];
  [g_collapsedBox setHidden:NO];
  // 顶边锚定（与 KMELayoutBoxes 同款约束），按目标屏高度直接摆位
  [g_collapsedBox setAutoresizingMask:NSViewWidthSizable | NSViewMinYMargin];
  CGFloat ph = [[g_panel contentView] bounds].size.height;
  [g_collapsedBox setFrame:NSMakeRect(0, ph - h, KMECollapsedWidth(), h)];
}

/// 把浮窗动画移动到目标屏幕顶部。仅当 displayID 变化时才动，避免抖动。
static void KMEMovePanelToScreen(NSScreen *screen) {
  if (!g_panel || !screen) return;
  NSScreen *current = nil;
  NSRect f = [g_panel frame];
  NSPoint c = NSMakePoint(NSMidX(f), NSMidY(f));
  for (NSScreen *s in [NSScreen screens]) {
    if (NSPointInRect(c, [s frame])) { current = s; break; }
  }
  if (current && KMEScreenID(current) == KMEScreenID(screen)) return;  // 同屏，无需移动

  CGFloat w = g_expanded ? KMEExpandedWidth() : KMECollapsedWidth();
  CGFloat h = g_expanded ? kExpandedHeight : KMECollapsedHeightForScreen(screen);
  NSRect frame = KMEFrameForSize(screen, w, h);
  KMEAnimateFrame(frame);  // 弹簧补间跳屏
  KMERebuildCollapsedForScreen(screen);  // 收起高度随屏变化，内容按新高度重建
}

#pragma mark - 前台 / 屏幕变化监视

@interface KMEFocusWatcher : NSObject
+ (instancetype)shared;
- (void)start;
- (void)stop;
- (void)refresh;
@end

@implementation KMEFocusWatcher
+ (instancetype)shared {
  static KMEFocusWatcher *instance = nil;
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{ instance = [[KMEFocusWatcher alloc] init]; });
  return instance;
}

- (void)start {
  if (g_screenWatchTimer) return;
  g_followEnabled = YES;
  // 前台 App 切换：主触发源，CodeIsland 的主要机制。
  [[[NSWorkspace sharedWorkspace] notificationCenter] addObserver:self
      selector:@selector(onFrontmostChange)
          name:NSWorkspaceDidActivateApplicationNotification
        object:nil];
  // 显示器参数变化（插拔屏 / 分辨率调整）：重新计算。
  [[NSNotificationCenter defaultCenter] addObserver:self
      selector:@selector(onScreenChange)
          name:NSApplicationDidChangeScreenParametersNotification
        object:nil];
  // Space 切换没有公开通知，用低频轮询兜底（也覆盖前台窗口换屏同一 App 的情况）。
  g_screenWatchTimer = [NSTimer scheduledTimerWithTimeInterval:1.5
                                                       target:self
                                                     selector:@selector(onTick)
                                                   userInfo:nil
                                                    repeats:YES];
}

- (void)stop {
  g_followEnabled = NO;
  [g_screenWatchTimer invalidate];
  g_screenWatchTimer = nil;
  [[NSNotificationCenter defaultCenter] removeObserver:self
      name:NSApplicationDidChangeScreenParametersNotification object:nil];
  [[[NSWorkspace sharedWorkspace] notificationCenter] removeObserver:self
      name:NSWorkspaceDidActivateApplicationNotification object:nil];
  g_ignoreFollowUntil = nil;
}

// 工作区通知可能在非主线程发出，统一切回主线程做 UI 更新。
- (void)onFrontmostChange {
  dispatch_async(dispatch_get_main_queue(), ^{ [self refresh]; });
}
- (void)onScreenChange {
  dispatch_async(dispatch_get_main_queue(), ^{ [self refresh]; });
}
- (void)onTick {
  [self refresh];
}

- (void)refresh {
  if (!g_followEnabled || !g_panel || ![g_panel isVisible]) return;
  // 用户刚拖动完：给 2 秒缓冲，避免浮窗立刻被前台窗口拉回另一块屏。
  if (g_ignoreFollowUntil && [g_ignoreFollowUntil timeIntervalSinceNow] > 0) return;
  KMEMovePanelToScreen(KMEChosenScreen());
}
@end

#pragma mark - 水平拖动

static void KMESetupDragMonitor(void) {
  if (g_dragMonitor) return;
  NSEventMask mask = NSEventMaskLeftMouseDown | NSEventMaskLeftMouseDragged | NSEventMaskLeftMouseUp;
  g_dragMonitor = [NSEvent addLocalMonitorForEventsMatchingMask:mask
                                                       handler:^NSEvent *(NSEvent *event) {
    if (!g_panel || [event window] != g_panel) return event;
    switch ([event type]) {
      case NSEventTypeLeftMouseDown: {
        g_dragStartMouseX = [NSEvent mouseLocation].x;
        g_dragStartPanelX = [g_panel frame].origin.x;
        g_isDragging = NO;
        break;
      }
      case NSEventTypeLeftMouseDragged: {
        CGFloat dx = [NSEvent mouseLocation].x - g_dragStartMouseX;
        if (!g_isDragging && fabs(dx) < kDragThreshold) return event;
        g_isDragging = YES;
        // 以鼠标当前所在屏为准：支持把浮窗从主屏拖到副屏，并贴该屏顶部。
        NSScreen *screen = KMEScreenContainingPoint([NSEvent mouseLocation]) ?: KMEChosenScreen();
        CGFloat w = [g_panel frame].size.width;
        CGFloat h = [g_panel frame].size.height;
        CGFloat newX = KMEClampX(g_dragStartPanelX + dx, screen, w);
        [g_panel setFrameOrigin:NSMakePoint(newX, KMETopY(screen, h))];
        break;
      }
      case NSEventTypeLeftMouseUp: {
        if (g_isDragging) {
          // 记录松手时浮窗实际所在屏（而非前台窗口屏），把横向偏移存到该屏。
          NSRect f = [g_panel frame];
          NSPoint c = NSMakePoint(NSMidX(f), NSMidY(f));
          NSScreen *screen = KMEScreenContainingPoint(c) ?: KMEChosenScreen();
          CGFloat w = f.size.width;
          CGFloat offset = f.origin.x - KMECenteredX(screen, w);
          KMESetOffsetForScreen(offset, screen);
          // 拖动后 2 秒不跟随前台窗口，避免松手瞬间被拉回另一块屏。
          g_ignoreFollowUntil = [NSDate dateWithTimeIntervalSinceNow:2.0];
        }
        g_isDragging = NO;
        break;
      }
      default:
        break;
    }
    return event;
  }];
}

#pragma mark - 像素机器人

// 13×12 像素点阵：a 天线(琥珀) b 身体(青绿) d 深色 w 眼白 p 瞳孔 . 透明
// 注意：ObjC 对象字面量不能做文件级静态初始化（clang: initializer element is not
// a compile-time constant，release 目标 min 版本下是硬错误），须惰性构建一次。
static NSArray<NSString *> *KMERobotOpenRows(void) {
  static NSArray<NSString *> *rows;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    rows = @[
      @"..a.......a..",
      @"..a.......a..",
      @".bbbbbbbbbbb.",
      @"bbbbbbbbbbbbb",
      @"bwwbbbbbbbwwb",
      @"bwpbbbbbbbwpb",
      @"bwwbbbbbbbwwb",
      @"bbbbbbbbbbbbb",
      @".bbbbbbbbbbb.",
      @".dbbbbbbbbbd.",
      @".dbbbbbbbbbd.",
      @"..dd.....dd..",
    ];
  });
  return rows;
}
static NSArray<NSString *> *KMERobotClosedRows(void) {
  static NSArray<NSString *> *rows;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    rows = @[
      @"..a.......a..",
      @"..a.......a..",
      @".bbbbbbbbbbb.",
      @"bbbbbbbbbbbbb",
      @"bbbbbbbbbbbbb",
      @"bdddbbbbbdddb",
      @"bbbbbbbbbbbbb",
      @"bbbbbbbbbbbbb",
      @".bbbbbbbbbbb.",
      @".dbbbbbbbbbd.",
      @".dbbbbbbbbbd.",
      @"..dd.....dd..",
    ];
  });
  return rows;
}

@interface KMERobotView : NSView
@property (nonatomic) NSInteger masterState;
@end

@implementation KMERobotView {
  NSTimer *_tick;
  NSInteger _phase;
}

- (instancetype)initWithFrame:(NSRect)frame {
  if (self = [super initWithFrame:frame]) {
    _masterState = 0;
    _phase = 0;
    _tick = [NSTimer scheduledTimerWithTimeInterval:0.12
                                            target:self
                                          selector:@selector(advance:)
                                          userInfo:nil
                                           repeats:YES];
  }
  return self;
}

- (void)dealloc {
  [_tick invalidate];
}

- (void)advance:(NSTimer *)timer {
  _phase++;
  [self setNeedsDisplay:YES];
}

/// 眨眼：睁开态在每 34 帧里闭 2 帧；休息态常闭；提醒态常睁。
- (BOOL)eyesClosedForState:(NSInteger)state {
  if (state == 3) return YES;
  if (state == 2) return NO;
  return (_phase % 34) >= 32;
}

- (NSColor *)colorForChar:(unichar)ch state:(NSInteger)state {
  // 护眼主题固定色（浮窗恒为深色 HUD 材质，不随 App 主题切换）
  switch (ch) {
    case 'a': // 天线：琥珀
      return [NSColor colorWithCalibratedRed:0.94 green:0.68 blue:0.32 alpha:1.0];
    case 'b': // 身体：青绿
      return state == 0
        ? [NSColor colorWithCalibratedRed:0.36 green:0.60 blue:0.53 alpha:0.75]
        : [NSColor colorWithCalibratedRed:0.38 green:0.75 blue:0.66 alpha:1.0];
    case 'd': // 深色：更深的绿
      return state == 0
        ? [NSColor colorWithCalibratedRed:0.23 green:0.42 blue:0.38 alpha:0.75]
        : [NSColor colorWithCalibratedRed:0.27 green:0.55 blue:0.48 alpha:1.0];
    case 'w': // 眼白
      return [NSColor colorWithCalibratedWhite:0.93 alpha:state == 0 ? 0.75 : 1.0];
    case 'p': // 瞳孔
      return [NSColor colorWithCalibratedWhite:0.11 alpha:state == 0 ? 0.8 : 1.0];
    default:
      return nil;
  }
}

- (void)drawRect:(NSRect)dirtyRect {
  [super drawRect:dirtyRect];

  // 提醒态（2 眨眼不足 / 4 休息预告）结束后自动回落：必须走 KMESetRobotState，
  // 让 g_robotState 与状态文字标签一起回落——此前只改 masterState，
  // 机器人视觉回到旧状态但文字永远卡在「该眨眼了/该休息了」。
  NSInteger state = self.masterState;
  if ((state == 2 || state == 4) && g_alertUntil > 0 &&
      [[NSDate date] timeIntervalSinceReferenceDate] > g_alertUntil) {
    KMESetRobotState(g_stateBeforeAlert);
    g_alertUntil = 0;
    state = self.masterState;
  }
  // 状态 4（休息预告）复用状态 2 的动效：常睁眼 + 跳动
  if (state == 4) state = 2;

  NSArray<NSString *> *rows = [self eyesClosedForState:state] ? KMERobotClosedRows() : KMERobotOpenRows();
  NSRect b = [self bounds];
  // 预留 4pt 内边距给呼吸/摆动，避免像素画到视图外、顶到胶囊边缘
  CGFloat cell = fmin((b.size.width - 4.0) / 13.0, (b.size.height - 4.0) / 12.0);
  CGFloat px = (b.size.width - cell * 13.0) / 2.0;
  CGFloat py = (b.size.height - cell * 12.0) / 2.0;

  // 动效：幅度随 cell 缩放，缩小后依旧精致、不越界
  CGFloat bob = 0;
  if (state == 1) bob = sin(_phase * 0.55) * cell * 0.6;
  else if (state == 2) bob = (_phase % 4 < 2) ? cell * 0.6 : 0;
  else if (state == 0) bob = sin(_phase * 0.28) * cell * 0.4;

  for (NSInteger r = 0; r < 12; r++) {
    NSString *line = rows[r];
    for (NSInteger c = 0; c < 13; c++) {
      unichar ch = [line characterAtIndex:c];
      if (ch == '.') continue;
      // 天线左右轻摆（检测中/提醒更明显），幅度随 cell 缩放
      CGFloat sway = 0;
      if (ch == 'a') {
        CGFloat amp = (state == 1 || state == 2) ? 0.9 : 0.4;
        sway = sin(_phase * (state == 2 ? 0.9 : 0.4)) * amp * cell;
      }
      // 挥手：提醒态把两侧手臂像素上移一格
      CGFloat lift = 0;
      if (state == 2 && (c == 1 || c == 11) && r == 9) lift = cell;
      // AppKit 左下原点，行号需翻转
      CGFloat x = px + c * cell + sway;
      CGFloat y = py + (11 - r) * cell + bob + lift;
      NSRect rect = NSMakeRect(x, y, cell + 0.6, cell + 0.6);
      NSColor *color = [self colorForChar:ch state:state];
      [color setFill];
      NSRectFill(rect);
    }
  }

  // 提醒态右上角小气泡「!」
  if (state == 2) {
    NSRect badge = NSMakeRect(b.size.width - cell * 4, b.size.height - cell * 4.5, cell * 3, cell * 3);
    [[NSColor colorWithCalibratedRed:0.95 green:0.55 blue:0.45 alpha:1.0] setFill];
    [[NSBezierPath bezierPathWithOvalInRect:badge] fill];
    NSString *bang = @"!";
    NSMutableParagraphStyle *ps = [[NSMutableParagraphStyle alloc] init];
    [ps setAlignment:NSTextAlignmentCenter];
    NSDictionary *attr = @{
      NSFontAttributeName: [NSFont boldSystemFontOfSize:cell * 2.4],
      NSForegroundColorAttributeName: [NSColor colorWithCalibratedWhite:0.12 alpha:1.0],
      NSParagraphStyleAttributeName: ps,
    };
    [bang drawInRect:NSMakeRect(badge.origin.x, badge.origin.y + cell * 0.3, badge.size.width, badge.size.height) withAttributes:attr];
  }
}
@end

static KMERobotView *g_robotCollapsed = nil;
static KMERobotView *g_robotExpanded = nil;

#pragma mark - 机器人垂降提醒

static CGFloat KMEDescendSwingX(void);  // 前置声明：视图布局依赖摆动位移

/// 垂降窗内容：绳子（从窗顶垂下，长度独立于机器人位置）+ 机器人（KMERobotView
/// 复用）+ 气泡文案。整窗透明且 ignoresMouseEvents，只作视觉信号。
/// 机器人 frame 由 KMEDescendTick 逐帧按 7 阶段算出（含横向跑动 robotX），
/// 绳子长度 ropeLen 独立驱动（始终比机器人停留位置更长，末端垂在机器人下方）。
/// 机器人尺寸 34pt，与浮窗展开态一致；「家」坐标与浮窗内机器人屏幕重合。
@interface KMEDescendView : NSView
@property (nonatomic) CGFloat robotX;         // 机器人横向中心（跑动时变化）
@property (nonatomic) CGFloat robotY;         // 机器人 frame.origin.y（下滑时变化）
@property (nonatomic) CGFloat ropeLen;        // 绳子长度（从窗顶算起）
@property (nonatomic) BOOL robotShown;        // 机器人是否出现在垂降窗（离窗=YES）
@property (nonatomic) BOOL bubbleShown;       // 气泡是否出现（悬停才弹）
@property (nonatomic) CGFloat ropeX;          // 绳子固定横向位置（机器人抓握点）
@property (nonatomic) CGFloat homeX;          // 「家」横向位置（= 浮窗机器人屏幕位置）
@property (nonatomic) CGFloat ropeExtra;      // 悬停时机器人底部高于绳末端的长度（抓在绳中段）
@property (nonatomic) NSString *line1;
@property (nonatomic) NSString *line2;
@property (nonatomic, strong) KMERobotView *robot;
@end

@implementation KMEDescendView

- (instancetype)initWithFrame:(NSRect)frame {
  if (self = [super initWithFrame:frame]) {
    _line1 = @"";
    _line2 = @"";
    _ropeLen = 0;
    _robotShown = NO;
    _ropeX = 52.0;        // 垂降窗内固定挂点（比「家」右移 36pt，跑动可见）
    _homeX = 16.0;        // 「家」= 浮窗展开态机器人局部 x（左对齐后屏幕重合）
    _ropeExtra = 44.0;    // 绳末端比机器人底部更低：机器人抓在绳中段而非顶端
    _robotX = _homeX;
    _robotY = 0;
    _robot = [[KMERobotView alloc] initWithFrame:NSMakeRect(_homeX, 0, 34, 34)];
    _robot.hidden = YES;
    [self addSubview:_robot];
  }
  return self;
}

/// 每帧由 tick 设置 robotX/robotY/ropeLen 后统一摆位；摆动只作用于挂绳阶段。
/// 一次性批量写入（不逐个 setter）避免中间态抖动。
- (void)layoutRobotX:(CGFloat)x y:(CGFloat)y shown:(BOOL)shown rope:(CGFloat)rope bubble:(BOOL)bubble {
  _robotX = x; _robotY = y; _robotShown = shown; _ropeLen = rope; _bubbleShown = bubble;
  CGFloat swing = KMEDescendSwingX();
  [_robot setFrame:NSMakeRect(x + swing, y, 34.0, 34.0)];
  _robot.hidden = !shown;
  [self setNeedsDisplay:YES];
}

/// 兼容旧调用点：用当前 ivar 值整体重摆一次。
- (void)applyLayout {
  [self layoutRobotX:_robotX y:_robotY shown:_robotShown rope:_ropeLen bubble:_bubbleShown];
}
- (void)setRobotX:(CGFloat)robotX { _robotX = robotX; [self applyLayout]; }
- (void)setRobotY:(CGFloat)robotY { _robotY = robotY; [self applyLayout]; }
- (void)setRopeLen:(CGFloat)ropeLen { _ropeLen = ropeLen; [self applyLayout]; }
- (void)setRobotShown:(BOOL)robotShown { _robotShown = robotShown; [self applyLayout]; }
- (void)setBubbleShown:(BOOL)bubbleShown { _bubbleShown = bubbleShown; [self applyLayout]; }

- (void)drawRect:(NSRect)dirtyRect {
  [super drawRect:dirtyRect];
  CGFloat swing = KMEDescendSwingX();
  CGFloat ropeX = _ropeX + swing;             // 绳子顶端挂点（随摆动轻摆）
  CGFloat ropeEndY = self.bounds.size.height - self.ropeLen;
  // 绳子：从窗顶垂到末端，长度独立——末端低于机器人抓握位置（ropeExtra）。
  NSBezierPath *rope = [NSBezierPath bezierPath];
  [rope setLineWidth:2.0];
  [rope moveToPoint:NSMakePoint(ropeX, self.bounds.size.height)];
  [rope lineToPoint:NSMakePoint(ropeX, ropeEndY)];
  [[NSColor colorWithCalibratedWhite:0.45 alpha:0.85] setStroke];
  [rope stroke];
  // 绳末端小握把
  NSBezierPath *bar = [NSBezierPath bezierPath];
  [bar setLineWidth:3.0];
  [bar moveToPoint:NSMakePoint(ropeX - 7.0, ropeEndY)];
  [bar lineToPoint:NSMakePoint(ropeX + 7.0, ropeEndY)];
  [[NSColor colorWithCalibratedWhite:0.35 alpha:0.9] setStroke];
  [bar stroke];
  if (!self.robotShown || !self.bubbleShown) return;
  // 气泡跟随机器人（不再依赖 offset），只在悬停阶段绘制。
  CGFloat robotTop = _robot.frame.origin.y;
  NSRect bubble = NSMakeRect(_robotX + 34.0 + swing + 8.0, robotTop + 4.0, 142.0, 52.0);
  NSBezierPath *path = [NSBezierPath bezierPathWithRoundedRect:bubble xRadius:10.0 yRadius:10.0];
  [[NSColor colorWithCalibratedWhite:0.13 alpha:0.94] setFill];
  [path fill];
  NSMutableParagraphStyle *ps = [NSMutableParagraphStyle new];
  ps.lineSpacing = 1.5;
  NSDictionary *l1 = @{ NSFontAttributeName: [NSFont systemFontOfSize:12.5 weight:NSFontWeightSemibold],
                        NSForegroundColorAttributeName: [NSColor colorWithCalibratedWhite:0.95 alpha:1.0],
                        NSParagraphStyleAttributeName: ps };
  NSDictionary *l2 = @{ NSFontAttributeName: [NSFont systemFontOfSize:10.5],
                        NSForegroundColorAttributeName: [NSColor colorWithCalibratedWhite:0.78 alpha:1.0] };
  [self.line1 drawInRect:NSMakeRect(bubble.origin.x + 10.0, bubble.origin.y + 26.0, bubble.size.width - 16.0, 16.0)
          withAttributes:l1];
  [self.line2 drawInRect:NSMakeRect(bubble.origin.x + 10.0, bubble.origin.y + 8.0, bubble.size.width - 16.0, 14.0)
          withAttributes:l2];
}
@end

/// 悬浮窗内的机器人隐藏/归位：机器人「离开」悬浮窗时收起，「回家」时恢复。
static void KMESetRobotAway(BOOL away) {
  g_robotAway = away;
  if (g_robotCollapsed) [g_robotCollapsed setHidden:away];
  if (g_robotExpanded) [g_robotExpanded setHidden:away];
}

/// 7 阶段时间轴（秒）。各阶段放慢、留足观感，跑动是独立的新阶段。
/// 阶段：0 绳垂下 → 1 跑到绳边 → 2 抓绳下滑 → 3 悬停 → 4 爬回顶 → 5 跑回家 → 6 收绳
static const double kRopeDownT = 0.9;   // 绳子缓缓垂下（机器人仍在窗内「看着」）
static const double kRunOutT   = 0.9;   // 机器人从家横向跑到绳子边（带小跳）
static const double kClimbDownT= 2.4;   // 抓绳缓缓下滑（下滑距离 +50%，同比延长保持节奏）
static const double kClimbUpT  = 2.1;   // 顺绳爬回顶部
static const double kRunHomeT  = 0.9;   // 从绳子边跑回悬浮窗
static const double kRopeUpT   = 0.8;   // 绳子最后收起
/// 摆动位移：仅在机器人挂绳期间（下滑/悬停/爬回）渐起渐收，首尾收敛到 0 防跳变。
static CGFloat KMEDescendSwingX(void) {
  if (!g_descendView) return 0;
  NSTimeInterval t = [[NSDate date] timeIntervalSinceReferenceDate] - g_descendStart;
  double t1 = kRopeDownT + kRunOutT;                     // 下滑开始
  double t3 = t1 + kClimbDownT + g_descendHold;          // 爬回开始
  double t4 = t3 + kClimbUpT;                            // 跑回家开始
  if (t < t1 || t > t4) return 0;
  double env;
  if (t < t1 + kClimbDownT) env = (t - t1) / kClimbDownT;                 // 下滑渐起
  else if (t < t3) env = 1.0;                                             // 悬停保持
  else env = 1.0 - (t - t3) / kClimbUpT;                                  // 爬回渐收
  return (CGFloat)(sin(t * 2.6) * 4.0 * env);
}


// 展开态状态徽标：文案与配色跟随机器人状态
static NSString *KMEStatusText(void) {
  switch (g_robotState) {
    case 1: return @"守护中";
    case 2: return @"该眨眼了";   // 眨眼不足提醒
    case 3: return @"休息中";
    case 4: return @"该休息了";   // 休息预告（到点前 30s）
    default: return @"待机";
  }
}
static NSColor *KMEStatusColor(void) {
  switch (g_robotState) {
    case 1: return [NSColor colorWithCalibratedRed:0.49 green:0.75 blue:0.63 alpha:1.0]; // 青绿
    case 2: return [NSColor colorWithCalibratedRed:0.96 green:0.70 blue:0.38 alpha:1.0]; // 琥珀
    case 3: return [NSColor colorWithCalibratedRed:0.60 green:0.70 blue:0.92 alpha:1.0]; // 蓝紫
    case 4: return [NSColor colorWithCalibratedRed:0.96 green:0.70 blue:0.38 alpha:1.0]; // 琥珀
    default: return [NSColor colorWithCalibratedWhite:0.62 alpha:1.0];                    // 灰
  }
}

static void KMESetRobotStateText(NSInteger state, NSString *statusText);

/// 状态语义权威在 panel-core（Rust 纯函数 + 单测）：文案由 Rust 计算后经
/// kme_float_set_state_ex / kme_float_pop_ex 推送；statusText 为 nil 时才用
/// 本地映射兜底（旧 ABI 兼容，spike 仍走 kme_float_set_state）。
static void KMESetRobotStateText(NSInteger state, NSString *statusText) {
  // 2（眨眼不足）/ 4（休息预告）都是"提醒态"：6 秒后自动回落
  BOOL alert = (state == 2 || state == 4);
  if (alert && g_robotCollapsed.masterState != state && g_robotExpanded.masterState != state) {
    g_stateBeforeAlert = (g_robotExpanded ? g_robotExpanded.masterState : 0);
  }
  if (alert) {
    g_alertUntil = [[NSDate date] timeIntervalSinceReferenceDate] + 6.0;
  } else {
    g_alertUntil = 0;
  }
  g_robotState = state;
  [g_robotCollapsed setMasterState:state];
  [g_robotExpanded setMasterState:state];
  [g_robotCollapsed setNeedsDisplay:YES];
  [g_robotExpanded setNeedsDisplay:YES];
  NSString *text = statusText ?: KMEStatusText();
  if (g_statusLabel) {
    [g_statusLabel setStringValue:text];
    [g_statusLabel setTextColor:KMEStatusColor()];
  }
  if (g_collapsedStatusLabel) {
    [g_collapsedStatusLabel setStringValue:text];
    [g_collapsedStatusLabel setTextColor:KMEStatusColor()];
  }
}

static void KMESetRobotState(NSInteger state) {
  KMESetRobotStateText(state, nil);
}

#pragma mark - 内容构建

static NSTextField *KMELabel(NSString *text, CGFloat fontSize, BOOL bold, NSColor *color, NSRect frame) {
  NSTextField *label = [[NSTextField alloc] initWithFrame:frame];
  [label setStringValue:text];
  [label setBordered:NO];
  [label setDrawsBackground:NO];
  [label setEditable:NO];
  [label setSelectable:NO];
  [label setFont:bold ? [NSFont systemFontOfSize:fontSize weight:NSFontWeightSemibold]
                      : [NSFont systemFontOfSize:fontSize]];
  [label setTextColor:color];
  [label setLineBreakMode:NSLineBreakByTruncatingTail];
  return label;
}

static NSButton *KMEButton(NSString *symbol, SEL action, NSRect frame) {
  NSButton *button = [[NSButton alloc] initWithFrame:frame];
  [button setBezelStyle:NSBezelStyleRegularSquare];
  [button setBordered:NO];
  // 13pt 符号配 26pt 命中区：视觉收敛、点击不打折。
  // 缩放必须用 ProportionallyDown【只缩不放】——之前用 UpOrDown，
  // 小符号被放大填满 26pt 按钮，图标粗大笨重的元凶就是它。
  [button setImage:KMESymbol(symbol, 13.0)];
  [button setImageScaling:NSImageScaleProportionallyDown];
  if (@available(macOS 10.14, *)) {
    [button setContentTintColor:[NSColor colorWithCalibratedWhite:0.78 alpha:1.0]];
  }
  [button setTarget:[KMEActionTarget shared]];
  [button setAction:action];
  return button;
}

/// 细分隔线
static NSView *KMEHairline(NSRect frame) {
  NSView *line = [[NSView alloc] initWithFrame:frame];
  [line setWantsLayer:YES];
  [[line layer] setBackgroundColor:[[NSColor colorWithCalibratedWhite:1.0 alpha:0.09] CGColor]];
  return line;
}

/// 数据格：小标题在上、大数字在下，整组在 frame 内垂直居中。
/// 返回数字 label 供全局引用。
static NSTextField *KMEAddStat(NSView *parent, NSString *title, NSString *value, NSRect frame) {
  CGFloat numH = 32.0;  // 24pt 字：框高必须大于字高，否则数字被裁成半圆
  CGFloat capH = 13.0;  // 10pt 字
  CGFloat gap = 2.0;
  CGFloat groupH = numH + gap + capH;
  // 组顶：让「标题+数字」整组在传入的数据区里垂直居中
  CGFloat top = NSMaxY(frame) - (frame.size.height - groupH) / 2.0;
  NSTextField *cap = KMELabel(title, 10, NO,
                              [NSColor colorWithCalibratedWhite:0.52 alpha:1.0],
                              NSMakeRect(frame.origin.x, top - capH, frame.size.width, capH));
  [parent addSubview:cap];
  NSTextField *num = KMELabel(value, 24, YES, [NSColor whiteColor],
                              NSMakeRect(frame.origin.x, top - capH - gap - numH,
                                         frame.size.width, numH));
  [num setFont:[NSFont systemFontOfSize:24 weight:NSFontWeightSemibold]];
  [parent addSubview:num];
  return num;
}

/// 同步检测开关按钮的图标与配色：eye（主题青，检测中）/ eye.slash（灰，已停）。
static void KMEUpdateDetectToggleIcon(void) {
  if (!g_detectToggleButton) return;
  [g_detectToggleButton setImage:KMESymbol(g_detectEnabled ? @"eye" : @"eye.slash", 13.0)];
  if (@available(macOS 10.14, *)) {
    NSColor *c = g_detectEnabled
        ? [NSColor colorWithCalibratedRed:0.42 green:0.82 blue:0.94 alpha:1.0]
        : [NSColor colorWithCalibratedWhite:0.55 alpha:1.0];
    [g_detectToggleButton setContentTintColor:c];
  }
}

static void KMEBuildExpandedContent(CGFloat w, CGFloat h) {
  g_expandedBox = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, w, h)];

  // ── 顶部区 y∈[118,160]（提醒文案 + 机器人 + 状态徽标）────
  // 机器人（左侧，稍大一点，配合加高后的卡片）
  g_robotExpanded = [[KMERobotView alloc] initWithFrame:NSMakeRect(16, h - 44, 34, 34)];
  [g_robotExpanded setMasterState:g_robotState];
  [g_robotExpanded setHidden:g_robotAway];  // 机器人正在绳上：重建后仍保持离窗状态
  [g_expandedBox addSubview:g_robotExpanded];

  // 标题 / 副标题（提醒时会被替换）。给右侧状态徽标留出空间。
  CGFloat badgeW = 66.0;
  g_titleLabel = KMELabel(@"该眨眼了", 14, YES, [NSColor whiteColor],
                          NSMakeRect(58, h - 38, w - 58 - badgeW - 12, 20));
  g_detailLabel = KMELabel(@"慢慢眨两下 · 20-20-20", 10.5, NO,
                           [NSColor colorWithCalibratedWhite:0.72 alpha:1.0],
                           NSMakeRect(58, h - 56, w - 58 - badgeW - 12, 16));
  [g_expandedBox addSubview:g_titleLabel];
  [g_expandedBox addSubview:g_detailLabel];

  // 状态徽标：淡色胶囊 + 状态文字（检测中/待机/该眨眼了/休息中），纯展示。
  NSView *badge = [[NSView alloc] initWithFrame:NSMakeRect(w - badgeW - 14, h - 38, badgeW, 24)];
  [badge setWantsLayer:YES];
  [[badge layer] setCornerRadius:12.0];
  [[badge layer] setBackgroundColor:[[NSColor colorWithCalibratedWhite:1.0 alpha:0.07] CGColor]];
  g_statusLabel = KMELabel(KMEStatusText(), 10.5, YES, KMEStatusColor(),
                           NSMakeRect(0, 4, badgeW, 16));
  [g_statusLabel setAlignment:NSTextAlignmentCenter];
  [badge addSubview:g_statusLabel];
  [g_expandedBox addSubview:badge];

  // 实时检测开关按钮：徽标左侧。eye = 检测中（主题青色），eye.slash = 已停（灰）。
  // 点击走 onToggleDetect 回调，图标状态由前端经 kme_float_set_detect_enabled 权威驱动。
  g_detectToggleButton = KMEButton(@"eye.slash", @selector(onToggleDetect),
                                   NSMakeRect(w - badgeW - 14 - 30, h - 36, 24, 22));
  [g_detectToggleButton setToolTip:@"开关实时眨眼检测"];
  [g_expandedBox addSubview:g_detectToggleButton];
  KMEUpdateDetectToggleIcon();

  // 分隔线 ①（顶部区 / 数据区）
  [g_expandedBox addSubview:KMEHairline(NSMakeRect(16, h - 66, w - 32, 1))];

  // ── 数据区 y∈[52,102]（今日眨眼 / 今日休息），高 50，容纳 47pt 的标题+数字整组 ──
  // 分隔线①在 y=h-66=102（顶部区/数据区），分隔线②在 y=50（数据区/按钮区）。
  // 内容组在 50pt 内上下各留 1.5pt，数字底 53.5 与分隔线② 之间不再穿线。
  CGFloat statY = 52.0;
  CGFloat statH = 50.0;
  CGFloat gap = 14.0;
  CGFloat colW = (w - 32 - gap) / 2.0;
  g_expandedCountLabel = KMEAddStat(g_expandedBox, @"今日眨眼",
                                    [NSString stringWithFormat:@"%d", g_cachedBlinkCount],
                                    NSMakeRect(16, statY, colW, statH));
  g_expandedRestLabel = KMEAddStat(g_expandedBox, @"今日休息",
                                   [NSString stringWithFormat:@"%d", g_cachedRestCount],
                                   NSMakeRect(16 + colW + gap, statY, colW, statH));
  // 两列之间的竖线：与数据区等高
  [g_expandedBox addSubview:KMEHairline(NSMakeRect(16 + colW + gap / 2.0, statY, 1, statH))];
  // 分隔线 ②（数据区 / 按钮区）
  [g_expandedBox addSubview:KMEHairline(NSMakeRect(16, statY - 2, w - 32, 1))];

  // ── 底部按钮区 y∈[10,38]（打开主界面 | 竖线 | 立即休息 / 跳过这次 / 关闭）──
  // 主界面入口是「导航」，其余三个是「动作」：主题色 + 竖线分组，一眼可辨。
  CGFloat bx = w - 4 * 34.0 - 8.0;
  NSButton *openMainBtn = KMEButton(@"macwindow", @selector(onOpenMain), NSMakeRect(bx, 12, 26, 26));
  [openMainBtn setToolTip:@"打开主界面"];
  [openMainBtn setContentTintColor:[NSColor colorWithCalibratedRed:0.42 green:0.82 blue:0.94 alpha:1.0]];
  [g_expandedBox addSubview:openMainBtn];
  [g_expandedBox addSubview:KMEHairline(NSMakeRect(bx + 31.0, 15, 1, 20))];
  NSButton *restBtn = KMEButton(@"cup.and.saucer", @selector(onRest), NSMakeRect(bx + 38, 12, 26, 26));
  [restBtn setToolTip:@"立即休息"];
  [g_expandedBox addSubview:restBtn];
  NSButton *skipBtn = KMEButton(@"forward.end", @selector(onSkip), NSMakeRect(bx + 72, 12, 26, 26));
  [skipBtn setToolTip:@"跳过这次"];
  [g_expandedBox addSubview:skipBtn];
  NSButton *closeBtn = KMEButton(@"xmark", @selector(onClose), NSMakeRect(bx + 106, 12, 26, 26));
  [closeBtn setToolTip:@"关闭浮窗"];
  [g_expandedBox addSubview:closeBtn];
  // 左下角小字提示
  NSTextField *hint = KMELabel(@"20-20-20 · 每 20 分钟远眺 20 秒", 10, NO,
                               [NSColor colorWithCalibratedWhite:0.58 alpha:1.0],
                               NSMakeRect(16, 16, bx - 24, 20));
  [g_expandedBox addSubview:hint];
}

static void KMEBuildCollapsedContent(CGFloat w, CGFloat h) {
  g_collapsedBox = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, w, h)];

  // 像素机器人（收起态主角）：左侧点缀，尺寸随菜单栏高度收敛
  CGFloat robotSize = fmin(26.0, h - 10.0);
  g_robotCollapsed = [[KMERobotView alloc] initWithFrame:NSMakeRect(12, (h - robotSize) / 2.0, robotSize, robotSize)];
  [g_robotCollapsed setMasterState:g_robotState];
  [g_robotCollapsed setHidden:g_robotAway];  // 机器人正在绳上：重建后仍保持离窗状态
  [g_collapsedBox addSubview:g_robotCollapsed];

  // 状态文字：机器人右侧（对齐 CodeIsland 的「应用名 + 状态」信息密度）
  g_collapsedStatusLabel = KMELabel(KMEStatusText(), 12, NO, KMEStatusColor(),
                                    NSMakeRect(12 + robotSize + 7, (h - 16) / 2.0, 110, 16));
  [g_collapsedBox addSubview:g_collapsedStatusLabel];

  // 右侧数字：今日眨眼数（用缓存值初始化——跨屏重建后不归零）
  g_countLabel = KMELabel([NSString stringWithFormat:@"%d", g_cachedBlinkCount], 13, YES,
                          [NSColor colorWithCalibratedWhite:0.82 alpha:1.0],
                          NSMakeRect(w - 40, (h - 18) / 2.0, 28, 18));
  [g_countLabel setAlignment:NSTextAlignmentRight];
  [g_collapsedBox addSubview:g_countLabel];
}

static void KMEBuildPanel(void) {
  if (g_panel) return;

  NSRect frame = NSMakeRect(0, 0, KMEExpandedWidth(), kExpandedHeight);
  KMEFloatingPanel *panel = [[KMEFloatingPanel alloc] initWithContentRect:frame
                                                                styleMask:NSWindowStyleMaskBorderless |
                                                                          NSWindowStyleMaskNonactivatingPanel
                                                                  backing:NSBackingStoreBuffered
                                                                    defer:NO];
  [panel setFloatingPanel:YES];
  // ⚠️ 层级必须用 screenSaver(1000)：现代 macOS 的全屏 Space 内容排在
  // floating(3) / statusBar / mainMenu(25~26) 之上， regular 应用在这些
  // 层级放浮窗会被任何全屏应用盖住（2026-12-16 案例：用户全屏看视频
  // 浮窗消失）。CodeIsland 用 mainMenu+2 也盖得住，因为它是 accessory
  // 应用（无 Dock 图标，分层规则宽松）；我们是有 Dock 图标的 regular
  // 应用，只能靠层级硬压。DTS 建议：screenSaver 层级 + fullScreenAuxiliary。
  [panel setLevel:CGWindowLevelForKey(kCGScreenSaverWindowLevelKey)];
  [panel setBackgroundColor:[NSColor clearColor]];
  [panel setOpaque:NO];
  [panel setHasShadow:YES];
  [panel setAcceptsMouseMovedEvents:YES];
  [panel setMovableByWindowBackground:NO];
  [panel setHidesOnDeactivate:NO];
  [panel setCollectionBehavior:NSWindowCollectionBehaviorCanJoinAllSpaces |
                               NSWindowCollectionBehaviorCanJoinAllApplications |
                               NSWindowCollectionBehaviorFullScreenAuxiliary |
                               NSWindowCollectionBehaviorStationary |
                               NSWindowCollectionBehaviorIgnoresCycle];

  KMEFloatingContentView *content = [[KMEFloatingContentView alloc] initWithFrame:frame];
  [content setWantsLayer:YES];
  // 唯一一层背景：深色半透明，覆盖整个面板。
  // AppKit 的 layer 原点在左下，底部两角即 MinY 角：顶部直角贴屏，只圆下面。
  [[content layer] setBackgroundColor:[[NSColor colorWithCalibratedWhite:0.10 alpha:0.96] CGColor]];
  if (@available(macOS 10.15, *)) {
    [[content layer] setMaskedCorners:(kCALayerMinXMinYCorner | kCALayerMaxXMinYCorner)];
  }
  [[content layer] setCornerRadius:14.0];
  [[content layer] setMasksToBounds:YES];
  g_contentLayer = [content layer];

  KMEBuildExpandedContent(KMEExpandedWidth(), kExpandedHeight);
  KMEBuildCollapsedContent(KMECollapsedWidth(), KMECollapsedHeight());
  [g_expandedBox setHidden:YES];  // 默认收起
  [content addSubview:g_expandedBox];
  [content addSubview:g_collapsedBox];

  [panel setContentView:content];
  g_panel = panel;
  g_expanded = NO;
  KMESetupDragMonitor();
}

#pragma mark - C ABI（Rust FFI）

void kme_float_init(void (*on_rest)(void), void (*on_close)(void), void (*on_open_main)(void), void (*on_skip)(void)) {
  g_on_rest = on_rest;
  g_on_close = on_close;
  g_on_open_main = on_open_main;
  g_on_skip = on_skip;
}

/// 更新今日眨眼数（收起态右侧 + 展开态数据格）
void kme_float_set_count(int count) {
  g_cachedBlinkCount = count;  // 缓存先行：内容重建时据此初始化，防归零
  dispatch_async(dispatch_get_main_queue(), ^{
    NSString *text = [NSString stringWithFormat:@"%d", count];
    if (g_countLabel) [g_countLabel setStringValue:text];
    if (g_expandedCountLabel) [g_expandedCountLabel setStringValue:text];
  });
}

/// 更新今日休息数（展开态数据格）
void kme_float_set_rest_count(int count) {
  g_cachedRestCount = count;  // 缓存先行：内容重建时据此初始化，防归零
  dispatch_async(dispatch_get_main_queue(), ^{
    KMEBuildPanel();
    if (g_expandedRestLabel) {
      [g_expandedRestLabel setStringValue:[NSString stringWithFormat:@"%d", count]];
    }
  });
}

void kme_float_show(void) {
  dispatch_async(dispatch_get_main_queue(), ^{
    KMEBuildPanel();
    g_expanded = NO;
    g_ignoreHoverUntil = nil;
    [g_expandedBox setHidden:YES];
    [g_collapsedBox setHidden:NO];
    KMEUpdatePosition();
    [g_panel orderFrontRegardless];
    [[KMEFocusWatcher shared] start];  // 开始跟随前台窗口所在屏幕
  });
}

void kme_float_hide(void) {
  dispatch_async(dispatch_get_main_queue(), ^{
    [g_collapseTimer invalidate];
    g_collapseTimer = nil;
    [g_panel orderOut:nil];
    if (g_descendTimer) { [g_descendTimer invalidate]; g_descendTimer = nil; }
    if (g_descendPanel.isVisible) [g_descendPanel orderOut:nil];  // 浮窗关闭垂降一并收回
    KMESetRobotAway(NO);  // 机器人归位（随浮窗一起隐藏）
    [[KMEFocusWatcher shared] stop];   // 隐藏时停掉轮询与通知，省电
  });
}

/// 把 Tauri 遮罩窗口调成「全屏辅助覆盖窗」：screenSaver 层级 + 跨 Space。
/// 与浮窗同一套道理（见 KMEBuildPanel 注释）：遮罩要在用户全屏看视频/开会
/// 时也能盖上来，且 fullScreenAuxiliary 让 set_fullscreen 不再另开 Space。
/// ns_window 是 Tauri 侧 webview 窗口的 NSWindow 指针，桥接为无主引用。
void kme_aux_window(void *ns_window) {
  if (!ns_window) return;
  dispatch_async(dispatch_get_main_queue(), ^{
    NSWindow *w = (__bridge NSWindow *)ns_window;
    [w setLevel:CGWindowLevelForKey(kCGScreenSaverWindowLevelKey)];
    [w setCollectionBehavior:NSWindowCollectionBehaviorCanJoinAllSpaces |
                             NSWindowCollectionBehaviorFullScreenAuxiliary |
                             NSWindowCollectionBehaviorStationary];
  });
}

/// 有提醒时展开，并在无人查看后自动收起。title/detail 可为 NULL。
/// 关键：C 字符串必须在**同步段**先转成 NSString——调用方（Rust）的 CString
/// 是栈上临时，pop 返回即释放；异步 block 里再用就是悬垂指针，曾导致
/// stringWithUTF8String 读到垃圾返回 nil → setStringValue(nil) 崩溃。
void kme_float_pop_ex(const char *title, const char *detail, int state, const char *status_text);

void kme_float_pop(const char *title, const char *detail) {
  kme_float_pop_ex(title, detail, 2, NULL);
}

/// pop 可指定机器人状态：2 = 眨眼不足提醒（该眨眼了），4 = 休息预告（该休息了）。
/// status_text 是 Rust 侧（panel-core 纯函数）算好的权威文案；NULL 时用本地兜底映射。
void kme_float_pop_ex(const char *title, const char *detail, int state, const char *status_text) {
  NSString *titleStr = title ? [NSString stringWithUTF8String:title] : nil;
  NSString *detailStr = detail ? [NSString stringWithUTF8String:detail] : nil;
  NSString *statusStr = status_text ? [NSString stringWithUTF8String:status_text] : nil;
  dispatch_async(dispatch_get_main_queue(), ^{
    KMEBuildPanel();
    if (!g_panel) return;
    if (titleStr) [g_titleLabel setStringValue:titleStr];
    if (detailStr) [g_detailLabel setStringValue:detailStr];
    if (![g_panel isVisible]) [g_panel orderFrontRegardless];
    KMESetExpanded(YES, YES);
    // 提醒态：机器人跳起挥手，展开保持 8 秒后自动收起
    KMESetRobotStateText(state, statusStr);
    [g_collapseTimer invalidate];
    g_collapseTimer = [NSTimer scheduledTimerWithTimeInterval:8.0
                                                     target:[KMEActionTarget shared]
                                                   selector:@selector(collapseIfIdle)
                                                   userInfo:nil
                                                  repeats:NO];
  });
}

#pragma mark - 机器人垂降提醒（休息预告增强）

/// 垂降动画帧（7 阶段连贯叙事）：
/// 0 绳垂下 → 1 机器人离窗跑到绳边 → 2 抓绳下滑 → 3 悬停提醒 →
/// 4 顺绳爬回顶部 → 5 跑回悬浮窗 → 6 绳子收起。
/// 机器人「离窗」在阶段 1 起点（它已经从浮窗跑出来了），「归位」在阶段 5 终点
/// （跑回家后）——窗内机器人在整个户外旅程中都是隐藏的，动作连贯不穿帮。
static void KMEDescendTick(void) {
  if (!g_descendPanel || !g_descendView) return;
  double t = [[NSDate date] timeIntervalSinceReferenceDate] - g_descendStart;
  KMEDescendView *v = g_descendView;

  // 7 阶段边界时刻
  double eRopeDown = kRopeDownT;
  double eRunOut   = eRopeDown + kRunOutT;
  double eClimbDn  = eRunOut + kClimbDownT;
  double eHold     = eClimbDn + g_descendHold;
  double eClimbUp  = eHold + kClimbUpT;
  double eRunHome  = eClimbUp + kRunHomeT;
  double eAll      = eRunHome + kRopeUpT;

  // 几何：绳子垂好后固定不动，机器人抓着它滑上滑下——这样机器人抓在绳中段，
  // 绳末端始终在它脚下 ropeExtra 处（而不是挂在绳顶端）。
  CGFloat ropeX = v.ropeX;
  CGFloat homeX = v.homeX;
  CGFloat robotSize = 34.0;
  CGFloat homeTop = v.bounds.size.height - 10.0 - robotSize;  // 家（窗顶下沿）
  CGFloat ropeEndY = 24.0;                          // 绳末端距窗底 24pt（更长，垂进内容区更深）
  CGFloat ropeFull = v.bounds.size.height - ropeEndY;         // 绳满长（恒定）
  CGFloat dropBottom = ropeEndY + v.ropeExtra;      // 机器人悬停时底部 y（= 绳末端 + 44）
#define LAYOUT(x_, y_, shown_, rope_, bubble_) \
  [v layoutRobotX:(x_) y:(y_) shown:(shown_) rope:(rope_) bubble:(bubble_)]

  if (t < eRopeDown) {                            // 0 绳子先垂下来（机器人还在窗内「看着」）
    g_descendPhase = 0;
    double p = t / kRopeDownT;
    LAYOUT(homeX, homeTop, NO, ropeFull * (1.0 - pow(1.0 - p, 3.0)), NO);
  } else if (t < eRunOut) {                       // 1 机器人从家跑到绳子边（离窗那一瞬隐藏窗内机器人）
    if (g_descendPhase != 1) { g_descendPhase = 1; KMESetRobotAway(YES); }
    double p = (t - eRopeDown) / kRunOutT;
    double e = p < 0.5 ? 2*p*p : 1.0 - pow(-2*p+2, 2)/2;          // easeInOutQuad
    CGFloat hop = sin(p * M_PI) * 5.0;                              // 跑动小跳（首尾为 0）
    LAYOUT(homeX + (ropeX - homeX) * e, homeTop + hop, YES, ropeFull, NO);
  } else if (t < eClimbDn) {                      // 2 抓绳下滑（绳已固定，机器人顺绳滑下）
    g_descendPhase = 2;
    double p = (t - eRunOut) / kClimbDownT;
    double e = 1.0 - pow(1.0 - p, 3.0);                             // easeOutCubic
    CGFloat y = homeTop + (dropBottom - homeTop) * e;
    LAYOUT(ropeX, y, YES, ropeFull, NO);
  } else if (t < eHold) {                         // 3 悬停提醒（气泡弹出）
    g_descendPhase = 3;
    LAYOUT(ropeX, dropBottom, YES, ropeFull, YES);
  } else if (t < eClimbUp) {                      // 4 顺绳爬回顶部
    g_descendPhase = 4;
    double p = (t - eHold) / kClimbUpT;
    double e = p < 0.5 ? 2*p*p : 1.0 - pow(-2*p+2, 2)/2;            // easeInOutQuad
    CGFloat y = dropBottom + (homeTop - dropBottom) * e;
    LAYOUT(ropeX, y, YES, ropeFull, NO);
  } else if (t < eRunHome) {                      // 5 从绳子边跑回悬浮窗（带小跳）
    if (g_descendPhase != 5) { g_descendPhase = 5; }
    double p = (t - eClimbUp) / kRunHomeT;
    double e = p < 0.5 ? 2*p*p : 1.0 - pow(-2*p+2, 2)/2;
    CGFloat hop = sin(p * M_PI) * 5.0;
    LAYOUT(ropeX + (homeX - ropeX) * e, homeTop + hop, YES, ropeFull, NO);
  } else if (t < eAll) {                          // 6 机器人到家归位，绳子最后收起
    if (g_descendPhase != 6) { g_descendPhase = 6; KMESetRobotAway(NO); }
    double p = (t - eRunHome) / kRopeUpT;
    LAYOUT(homeX, homeTop, NO, ropeFull * (1.0 - p * p), NO);
  } else {                                        // 结束：整窗收起
    [g_descendTimer invalidate];
    g_descendTimer = nil;
    g_descendPhase = 0;
    KMESetRobotAway(NO);
    [g_descendPanel orderOut:nil];
    return;
  }
}

/// 外部取消（遮罩弹出 / 浮窗关闭时调用）：立即收回垂降窗。
void kme_float_robot_cancel(void);

/// 机器人抓绳从浮窗垂到屏幕内容区提醒，悬停 hold_seconds 后爬回。
/// 独立透明窗口 + ignoresMouseEvents：不抢焦点、不挡任何点击。
/// state 传机器人姿势（休息预告用 4，绘制复用提醒态动效）。
void kme_float_robot_descend(double hold_seconds, int state, const char *line1, const char *line2) {
  NSString *l1 = line1 ? [NSString stringWithUTF8String:line1] : @"";
  NSString *l2 = line2 ? [NSString stringWithUTF8String:line2] : @"";
  dispatch_async(dispatch_get_main_queue(), ^{
    if (!g_panel || ![g_panel isVisible]) return;   // 浮窗未显示不垂降
    const CGFloat kWinW = 248.0, kWinH = 370.0;  // 加高窗身容纳更长的绳子 + 更低的悬停位
    if (!g_descendPanel) {
      NSRect frame = NSMakeRect(0, 0, kWinW, kWinH);
      g_descendPanel = [[NSPanel alloc] initWithContentRect:frame
                                                    styleMask:NSWindowStyleMaskBorderless |
                                                              NSWindowStyleMaskNonactivatingPanel
                                                      backing:NSBackingStoreBuffered
                                                        defer:NO];
      // 与浮窗/遮罩同层（screenSaver）：全屏应用之上也能垂下来
      [g_descendPanel setLevel:CGWindowLevelForKey(kCGScreenSaverWindowLevelKey)];
      [g_descendPanel setOpaque:NO];
      [g_descendPanel setBackgroundColor:[NSColor clearColor]];
      [g_descendPanel setHasShadow:NO];
      [g_descendPanel setIgnoresMouseEvents:YES];    // 纯视觉信号，点击全部穿透
      [g_descendPanel setCollectionBehavior:NSWindowCollectionBehaviorCanJoinAllSpaces |
                                            NSWindowCollectionBehaviorFullScreenAuxiliary |
                                            NSWindowCollectionBehaviorStationary |
                                            NSWindowCollectionBehaviorIgnoresCycle];
      g_descendView = [[KMEDescendView alloc] initWithFrame:frame];
      [g_descendView setAutoresizingMask:NSViewMinYMargin];  // 顶边锚定（setFrame 不缩放内容）
      [g_descendPanel setContentView:g_descendView];
    }
    if (g_descendTimer) { [g_descendTimer invalidate]; g_descendTimer = nil; }
    g_descendHold = hold_seconds;
    g_descendView.line1 = l1;
    g_descendView.line2 = l2;
    [g_descendView.robot setMasterState:(state == 4 ? 2 : state)];  // 提醒姿势
    [g_descendView.robot setNeedsDisplay:YES];
    // 位置：左对齐并顶对齐主浮窗——机器人「家」(homeX=16) 与浮窗内机器人屏幕重合，
    // 离窗/归位才不会瞬移穿帮。绳从浮窗顶部垂下，气泡向右展开（夹在屏内）。
    NSRect pf = g_panel.frame;
    NSScreen *screen = [NSScreen mainScreen];
    for (NSScreen *s in [NSScreen screens]) {
      if (NSPointInRect(pf.origin, s.frame)) { screen = s; break; }
    }
    CGFloat x = pf.origin.x;   // 左对齐：homeX 与浮窗机器人重合
    x = fmax(screen.frame.origin.x + 8.0,
             fmin(x, screen.frame.origin.x + screen.frame.size.width - kWinW - 8.0));
    CGFloat top = pf.origin.y + pf.size.height;
    [g_descendPanel setFrame:NSMakeRect(x, top - kWinH, kWinW, kWinH) display:NO];
    [g_descendPanel orderFrontRegardless];
    g_descendStart = [[NSDate date] timeIntervalSinceReferenceDate];
    g_descendPhase = 0;
    [g_descendView layoutRobotX:g_descendView.homeX
                              y:(kWinH - 10.0 - 34.0)
                          shown:NO rope:0 bubble:NO];
    g_descendTimer = [NSTimer timerWithTimeInterval:1.0 / 60.0
                                             target:[KMEActionTarget shared]
                                           selector:@selector(descendTick)
                                           userInfo:nil
                                            repeats:YES];
    [[NSRunLoop mainRunLoop] addTimer:g_descendTimer forMode:NSRunLoopCommonModes];
  });
}

void kme_float_robot_cancel(void) {
  dispatch_async(dispatch_get_main_queue(), ^{
    if (g_descendTimer) { [g_descendTimer invalidate]; g_descendTimer = nil; }
    if (g_descendPanel.isVisible) [g_descendPanel orderOut:nil];
    KMESetRobotAway(NO);   // 机器人无论爬到哪都立刻「瞬移回家」
  });
}

/// 注册「点击状态徽标开关实时检测」回调。与 kme_float_init 分开注册，避免改签名。
void kme_float_on_toggle_detect(void (*cb)(void)) {
  g_on_toggle_detect = cb;
}

/// 前端权威同步实时检测开关状态：驱动 eye / eye.slash 图标与配色。
/// g_detectEnabled 先同步赋值再进异步块——KMEBuildPanel 首建时图标就位即正确。
void kme_float_set_detect_enabled(int enabled) {
  g_detectEnabled = enabled != 0;
  dispatch_async(dispatch_get_main_queue(), ^{
    KMEBuildPanel();
    KMEUpdateDetectToggleIcon();
  });
}

/// 设置机器人状态：0 待机 / 1 检测中 / 2 提醒 / 3 休息（旧 ABI，spike 在用，
/// 文案走本地兜底映射）。Tauri 版统一走 kme_float_set_state_ex。
void kme_float_set_state(int state) {
  dispatch_async(dispatch_get_main_queue(), ^{
    KMEBuildPanel();
    KMESetRobotState(state);  // 内部统一更新展开徽标与收起态状态文字
  });
}

/// 设置机器人状态并推送权威文案（panel-core 纯函数计算，Rust 单一真相）。
void kme_float_set_state_ex(int state, const char *status_text) {
  NSString *statusStr = status_text ? [NSString stringWithUTF8String:status_text] : nil;
  dispatch_async(dispatch_get_main_queue(), ^{
    KMEBuildPanel();
    KMESetRobotStateText(state, statusStr);
  });
}
