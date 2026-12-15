// 护眼之伴 · 悬浮轻提醒（原生 NSPanel）
//
// 参考 CodeIsland (wxtsky/CodeIsland) 的关键机制：
//  - NSPanel: .borderless + .nonactivatingPanel，级别置于菜单栏之上
//  - canBecomeKeyWindow = NO：不抢前台应用焦点
//  - override constrainFrameRect：阻止 AppKit 把无边框窗口压到菜单栏以下（贴顶核心）
//  - contentView acceptsFirstMouse = YES：首次点击即可交互/拖动
//  - NSEvent 本地监视器做水平拖动（5px 阈值），Y 恒定贴屏幕顶部，松手存偏移
//
// 形态：默认收起成贴顶小胶囊；鼠标悬停或有提醒时展开成完整卡片；
//       鼠标离开延时自动收起。窗口中心 X 恒定，展开/收起向两侧生长。

#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <QuartzCore/QuartzCore.h>

// 收起态做成扁长条：宽度取主屏 1/5（居中时两侧露出刘海之外），高度压扁。
// 展开态在收起宽度基础上加宽，容纳一排操作按钮。
static const CGFloat kExpandedHeight = 132.0;
static const CGFloat kCollapsedHeight = 34.0;
static const CGFloat kDragThreshold = 5.0;
static NSString *const kOffsetKey = @"kme_floating_horizontal_offset";

static void (*g_on_rest)(void) = NULL;
static void (*g_on_close)(void) = NULL;
static void (*g_on_open_main)(void) = NULL;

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
// 状态文字徽标：机器人右侧的小标签（检测中/待机/该眨眼了/休息中）
static NSTextField *g_statusLabel = nil;

// 机器人状态：0 待机 / 1 检测中 / 2 提醒 / 3 休息
static NSInteger g_robotState = 0;
static NSInteger g_stateBeforeAlert = 0;
static NSTimeInterval g_alertUntil = 0;

static CGFloat g_dragStartMouseX = 0.0;
static CGFloat g_dragStartPanelX = 0.0;
static BOOL g_isDragging = NO;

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
  }
  if (!image) {
    image = [NSImage imageNamed:NSImageNameActionTemplate];
  }
  [image setSize:NSMakeSize(size, size)];
  return image;
}

static NSScreen *KMEChosenScreen(void) {
  return [NSScreen mainScreen] ?: [[NSScreen screens] firstObject];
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

/// 按中心 X + 用户偏移算出当前尺寸下的 frame。展开/收起时中心恒定。
static NSRect KMEFrameForSize(NSScreen *screen, CGFloat w, CGFloat h) {
  CGFloat offset = [[NSUserDefaults standardUserDefaults] doubleForKey:kOffsetKey];
  CGFloat x = KMEClampX(KMECenteredX(screen, w) + offset, screen, w);
  return NSMakeRect(x, KMETopY(screen, h), w, h);
}

/// 按当前状态重排两个内容盒子。build 时按展开尺寸创建，show 时必须重排，
/// 否则收起态的 collapsedBox 仍停在展开尺寸下的居中位置，看起来偏右且被裁切。
static void KMELayoutBoxes(void) {
  if (!g_expandedBox || !g_collapsedBox) return;
  CGFloat w = g_expanded ? KMEExpandedWidth() : KMECollapsedWidth();
  CGFloat h = g_expanded ? kExpandedHeight : kCollapsedHeight;
  [g_expandedBox setFrame:NSMakeRect(0, 0, w, h)];
  [g_collapsedBox setFrame:NSMakeRect(0, 0, w, h)];
}

static void KMEUpdatePosition(void) {
  if (!g_panel) return;
  CGFloat w = g_expanded ? KMEExpandedWidth() : KMECollapsedWidth();
  CGFloat h = g_expanded ? kExpandedHeight : kCollapsedHeight;
  [g_panel setFrame:KMEFrameForSize(KMEChosenScreen(), w, h) display:YES];
  KMELayoutBoxes();
}

static void KMESetExpanded(BOOL expanded, BOOL animated) {
  if (!g_panel || g_expanded == expanded) return;
  g_expanded = expanded;

  CGFloat w = expanded ? KMEExpandedWidth() : KMECollapsedWidth();
  CGFloat h = expanded ? kExpandedHeight : kCollapsedHeight;

  [g_expandedBox setHidden:!expanded];
  [g_collapsedBox setHidden:expanded];
  KMELayoutBoxes();

  NSRect frame = KMEFrameForSize(KMEChosenScreen(), w, h);
  [g_panel setFrame:frame display:YES animate:animated];
}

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
        NSScreen *screen = KMEChosenScreen();
        CGFloat w = [g_panel frame].size.width;
        CGFloat h = [g_panel frame].size.height;
        CGFloat newX = KMEClampX(g_dragStartPanelX + dx, screen, w);
        [g_panel setFrameOrigin:NSMakePoint(newX, KMETopY(screen, h))];
        break;
      }
      case NSEventTypeLeftMouseUp: {
        if (g_isDragging) {
          NSScreen *screen = KMEChosenScreen();
          CGFloat w = [g_panel frame].size.width;
          CGFloat offset = [g_panel frame].origin.x - KMECenteredX(screen, w);
          [[NSUserDefaults standardUserDefaults] setDouble:offset forKey:kOffsetKey];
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

  // 提醒态结束后自动回到之前的状态（约 6 秒）
  NSInteger state = self.masterState;
  if (state == 2 && g_alertUntil > 0 && [[NSDate date] timeIntervalSinceReferenceDate] > g_alertUntil) {
    state = g_stateBeforeAlert;
    self.masterState = state;
    g_alertUntil = 0;
  }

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

// 展开态状态徽标：文案与配色跟随机器人状态
static NSString *KMEStatusText(void) {
  switch (g_robotState) {
    case 1: return @"守护中";
    case 2: return @"该眨眼了";
    case 3: return @"休息中";
    default: return @"待机";
  }
}
static NSColor *KMEStatusColor(void) {
  switch (g_robotState) {
    case 1: return [NSColor colorWithCalibratedRed:0.49 green:0.75 blue:0.63 alpha:1.0]; // 青绿
    case 2: return [NSColor colorWithCalibratedRed:0.96 green:0.70 blue:0.38 alpha:1.0]; // 琥珀
    case 3: return [NSColor colorWithCalibratedRed:0.60 green:0.70 blue:0.92 alpha:1.0]; // 蓝紫
    default: return [NSColor colorWithCalibratedWhite:0.62 alpha:1.0];                    // 灰
  }
}

static void KMESetRobotState(NSInteger state) {
  if (state == 2 && g_robotCollapsed.masterState != 2 && g_robotExpanded.masterState != 2) {
    g_stateBeforeAlert = (g_robotExpanded ? g_robotExpanded.masterState : 0);
  }
  if (state == 2) {
    g_alertUntil = [[NSDate date] timeIntervalSinceReferenceDate] + 6.0;
  } else {
    g_alertUntil = 0;
  }
  g_robotState = state;
  [g_robotCollapsed setMasterState:state];
  [g_robotExpanded setMasterState:state];
  [g_robotCollapsed setNeedsDisplay:YES];
  [g_robotExpanded setNeedsDisplay:YES];
  if (g_statusLabel) {
    [g_statusLabel setStringValue:KMEStatusText()];
    [g_statusLabel setTextColor:KMEStatusColor()];
  }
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
  [button setImage:KMESymbol(symbol, 17.0)];
  [button setImageScaling:NSImageScaleProportionallyUpOrDown];
  if (@available(macOS 10.10, *)) {
    [button setContentTintColor:[NSColor colorWithCalibratedWhite:0.85 alpha:1.0]];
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

/// 数据格：小标题 + 大数字，返回数字 label 供全局引用
static NSTextField *KMEAddStat(NSView *parent, NSString *title, NSString *value, NSRect frame) {
  NSTextField *cap = KMELabel(title, 10, NO,
                              [NSColor colorWithCalibratedWhite:0.52 alpha:1.0],
                              NSMakeRect(frame.origin.x, frame.origin.y + frame.size.height - 14,
                                         frame.size.width, 14));
  [parent addSubview:cap];
  NSTextField *num = KMELabel(value, 24, YES, [NSColor whiteColor],
                              NSMakeRect(frame.origin.x, frame.origin.y, frame.size.width,
                                         frame.size.height - 15));
  [num setFont:[NSFont systemFontOfSize:24 weight:NSFontWeightSemibold]];
  [parent addSubview:num];
  return num;
}

static void KMEBuildExpandedContent(CGFloat w, CGFloat h) {
  g_expandedBox = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, w, h)];

  // ── 顶部区 y∈[82,128]（提醒文案 + 机器人 + 状态徽标）──────
  // 机器人（左侧，稍大一点，配合加高后的卡片）
  g_robotExpanded = [[KMERobotView alloc] initWithFrame:NSMakeRect(16, h - 38, 34, 34)];
  [g_robotExpanded setMasterState:g_robotState];
  [g_expandedBox addSubview:g_robotExpanded];

  // 标题 / 副标题（提醒时会被替换）。给右侧状态徽标留出空间。
  CGFloat badgeW = 66.0;
  g_titleLabel = KMELabel(@"该眨眼了", 14, YES, [NSColor whiteColor],
                          NSMakeRect(58, h - 32, w - 58 - badgeW - 12, 20));
  g_detailLabel = KMELabel(@"慢慢眨两下 · 20-20-20", 10.5, NO,
                           [NSColor colorWithCalibratedWhite:0.72 alpha:1.0],
                           NSMakeRect(58, h - 50, w - 58 - badgeW - 12, 16));
  [g_expandedBox addSubview:g_titleLabel];
  [g_expandedBox addSubview:g_detailLabel];

  // 状态徽标：淡色胶囊 + 状态文字（检测中/待机/该眨眼了/休息中）
  NSView *badge = [[NSView alloc] initWithFrame:NSMakeRect(w - badgeW - 14, h - 32, badgeW, 24)];
  [badge setWantsLayer:YES];
  [[badge layer] setCornerRadius:12.0];
  [[badge layer] setBackgroundColor:[[NSColor colorWithCalibratedWhite:1.0 alpha:0.07] CGColor]];
  g_statusLabel = KMELabel(KMEStatusText(), 10.5, YES, KMEStatusColor(),
                           NSMakeRect(0, 4, badgeW, 16));
  [g_statusLabel setAlignment:NSTextAlignmentCenter];
  [badge addSubview:g_statusLabel];
  [g_expandedBox addSubview:badge];

  // 分隔线 ①（顶部区 / 数据区）
  [g_expandedBox addSubview:KMEHairline(NSMakeRect(16, h - 52, w - 32, 1))];

  // ── 数据区 y∈[44,78]（今日眨眼 / 今日休息）──────────────
  CGFloat statY = 44.0;
  CGFloat statH = 34.0;
  CGFloat gap = 14.0;
  CGFloat colW = (w - 32 - gap) / 2.0;
  g_expandedCountLabel = KMEAddStat(g_expandedBox, @"今日眨眼", @"0",
                                    NSMakeRect(16, statY, colW, statH));
  g_expandedRestLabel = KMEAddStat(g_expandedBox, @"今日休息", @"0",
                                   NSMakeRect(16 + colW + gap, statY, colW, statH));
  // 两列之间的竖线
  [g_expandedBox addSubview:KMEHairline(NSMakeRect(16 + colW + gap / 2.0, statY + 4, 1, statH - 8))];
  // 分隔线 ②（数据区 / 按钮区）
  [g_expandedBox addSubview:KMEHairline(NSMakeRect(16, statY - 6, w - 32, 1))];

  // ── 底部按钮区 y∈[8,34]（打开主界面 / 立即休息 / 关闭）──
  CGFloat bx = w - 3 * 30.0 - 6.0;
  [g_expandedBox addSubview:KMEButton(@"macwindow", @selector(onOpenMain), NSMakeRect(bx, 8, 26, 26))];
  [g_expandedBox addSubview:KMEButton(@"cup.and.saucer", @selector(onRest), NSMakeRect(bx + 30, 8, 26, 26))];
  [g_expandedBox addSubview:KMEButton(@"xmark", @selector(onClose), NSMakeRect(bx + 60, 8, 26, 26))];
  // 左下角小字提示
  NSTextField *hint = KMELabel(@"20-20-20 · 每 20 分钟远眺 20 秒", 10, NO,
                               [NSColor colorWithCalibratedWhite:0.45 alpha:1.0],
                               NSMakeRect(16, 12, bx - 24, 20));
  [g_expandedBox addSubview:hint];
}

static void KMEBuildCollapsedContent(CGFloat w, CGFloat h) {
  g_collapsedBox = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, w, h)];

  // 像素机器人（收起态主角）：左侧点缀
  g_robotCollapsed = [[KMERobotView alloc] initWithFrame:NSMakeRect(14, (kCollapsedHeight - 22) / 2.0, 22, 22)];
  [g_robotCollapsed setMasterState:g_robotState];
  [g_collapsedBox addSubview:g_robotCollapsed];

  // 右侧数字：今日眨眼数（参考 CodeIsland 收起态右侧的数字）
  g_countLabel = KMELabel(@"0", 13, YES, [NSColor colorWithCalibratedWhite:0.82 alpha:1.0],
                          NSMakeRect(w - 40, (kCollapsedHeight - 18) / 2.0, 28, 18));
  [g_countLabel setAlignment:NSTextAlignmentRight];
  [g_collapsedBox addSubview:g_countLabel];
}

static void KMEBuildPanel(void) {
  if (g_panel) return;

  NSRect frame = NSMakeRect(0, 0, KMEExpandedWidth(), kExpandedHeight);
  KMEFloatingPanel *panel = [[KMEFloatingPanel alloc] initWithContentRect:frame
                                                                styleMask:NSWindowStyleMaskBorderless
                                                                  backing:NSBackingStoreBuffered
                                                                    defer:NO];
  [panel setFloatingPanel:YES];
  [panel setLevel:CGWindowLevelForKey(kCGMainMenuWindowLevelKey) + 2];
  [panel setBackgroundColor:[NSColor clearColor]];
  [panel setOpaque:NO];
  [panel setHasShadow:YES];
  [panel setAcceptsMouseMovedEvents:YES];
  [panel setMovableByWindowBackground:NO];
  [panel setHidesOnDeactivate:NO];
  [panel setCollectionBehavior:NSWindowCollectionBehaviorCanJoinAllSpaces |
                               NSWindowCollectionBehaviorFullScreenAuxiliary |
                               NSWindowCollectionBehaviorStationary |
                               NSWindowCollectionBehaviorIgnoresCycle];

  KMEFloatingContentView *content = [[KMEFloatingContentView alloc] initWithFrame:frame];
  [content setWantsLayer:YES];
  // 唯一一层背景：深色半透明，覆盖整个面板。
  // AppKit 的 layer 原点在左下，底部两角即 MinY 角：顶部直角贴屏，只圆下面。
  [[content layer] setBackgroundColor:[[NSColor colorWithCalibratedWhite:0.11 alpha:0.88] CGColor]];
  if (@available(macOS 10.15, *)) {
    [[content layer] setMaskedCorners:(kCALayerMinXMinYCorner | kCALayerMaxXMinYCorner)];
  }
  [[content layer] setCornerRadius:14.0];
  [[content layer] setMasksToBounds:YES];

  KMEBuildExpandedContent(KMEExpandedWidth(), kExpandedHeight);
  KMEBuildCollapsedContent(KMECollapsedWidth(), kCollapsedHeight);
  [g_expandedBox setHidden:YES];  // 默认收起
  [content addSubview:g_expandedBox];
  [content addSubview:g_collapsedBox];

  [panel setContentView:content];
  g_panel = panel;
  g_expanded = NO;
  KMESetupDragMonitor();
}

#pragma mark - C ABI（Rust FFI）

void kme_float_init(void (*on_rest)(void), void (*on_close)(void), void (*on_open_main)(void)) {
  g_on_rest = on_rest;
  g_on_close = on_close;
  g_on_open_main = on_open_main;
}

/// 更新今日眨眼数（收起态右侧 + 展开态数据格）
void kme_float_set_count(int count) {
  dispatch_async(dispatch_get_main_queue(), ^{
    NSString *text = [NSString stringWithFormat:@"%d", count];
    if (g_countLabel) [g_countLabel setStringValue:text];
    if (g_expandedCountLabel) [g_expandedCountLabel setStringValue:text];
  });
}

/// 更新今日休息数（展开态数据格）
void kme_float_set_rest_count(int count) {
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
  });
}

void kme_float_hide(void) {
  dispatch_async(dispatch_get_main_queue(), ^{
    [g_collapseTimer invalidate];
    g_collapseTimer = nil;
    [g_panel orderOut:nil];
  });
}

/// 有提醒时展开，并在无人查看后自动收起。title/detail 可为 NULL。
void kme_float_pop(const char *title, const char *detail) {
  dispatch_async(dispatch_get_main_queue(), ^{
    KMEBuildPanel();
    if (!g_panel) return;
    if (title) [g_titleLabel setStringValue:[NSString stringWithUTF8String:title]];
    if (detail) [g_detailLabel setStringValue:[NSString stringWithUTF8String:detail]];
    if (![g_panel isVisible]) [g_panel orderFrontRegardless];
    KMESetExpanded(YES, YES);
    // 提醒态：机器人跳起挥手，展开保持 8 秒后自动收起
    KMESetRobotState(2);
    [g_collapseTimer invalidate];
    g_collapseTimer = [NSTimer scheduledTimerWithTimeInterval:8.0
                                                     target:[KMEActionTarget shared]
                                                   selector:@selector(collapseIfIdle)
                                                   userInfo:nil
                                                  repeats:NO];
  });
}

/// 设置机器人状态：0 待机 / 1 检测中 / 2 提醒 / 3 休息
void kme_float_set_state(int state) {
  dispatch_async(dispatch_get_main_queue(), ^{
    KMEBuildPanel();
    KMESetRobotState(state);
  });
}
