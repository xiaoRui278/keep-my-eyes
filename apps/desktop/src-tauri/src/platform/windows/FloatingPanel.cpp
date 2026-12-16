// 护眼之伴 · 悬浮轻提醒（Windows 原生分层窗口）
//
// 与 macOS FloatingPanel.m 对齐的 Windows 实现：同一套机器人点阵、几何、
// 动画曲线与 7 阶段垂降叙事。C ABI 导出函数名与 mac 完全一致，Rust 侧
// platform/windows/floating.rs 复用同一套绑定与状态语义。
//
// 关键技术（对齐 mac 的"不抢焦点/贴顶/盖过全屏"）：
//  - WS_EX_LAYERED + UpdateLayeredWindow：每像素 alpha，深色半透明 HUD
//  - WS_EX_NOACTIVATE：点击浮窗不抢前台应用焦点
//  - WS_EX_TOOLWINDOW：不进 Alt-Tab / 任务栏
//  - 主浮窗不设 WS_EX_TRANSPARENT（按钮可点）；垂降窗设（完全穿透）
//  - 贴屏幕工作区顶部；展开/收起顶边固定、中心 X 恒定
//  - 弹簧补间 easeOutBack；机器人 0.12s 一帧；垂降 60fps

// windows.h 默认定义 min/max 宏，会与 std::min/std::max 冲突
// （MSVC 下展开成 std::(((a)<(b))?...) 触发 C2589；mingw 默认不定义故本地未暴露）
#ifndef NOMINMAX
#define NOMINMAX 1
#endif
#include <windows.h>
#include <gdiplus.h>

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <string>
#include <vector>

using namespace Gdiplus;

#pragma comment(lib, "gdiplus.lib")

// ── 回调（Rust 注入）──────────────────────────────────────────
static void (*g_on_rest)(void) = NULL;
static void (*g_on_close)(void) = NULL;
static void (*g_on_skip)(void) = NULL;
static void (*g_on_open_main)(void) = NULL;
static void (*g_on_toggle_detect)(void) = NULL;

// ── 全局状态 ────────────────────────────────────────────────
static HINSTANCE g_inst = NULL;
static HWND g_panel = NULL;
static HWND g_descend = NULL;
static ULONG_PTR g_gdiplusToken = 0;

static bool g_expanded = false;
static bool g_visible = false;
static bool g_positioned = false;   // 首帧定位到 panelRect，之后保持用户拖拽位置
static bool g_detectEnabled = false;
static int g_robotState = 0;      // 0 待机 / 1 检测中 / 2 提醒 / 3 休息 / 4 预告
static int g_blinkCount = 0;
static int g_restCount = 0;
static int g_phase = 0;           // 机器人动画帧
static double g_alertUntil = 0;   // monotonic 秒（提醒态本地兜底回落）
static int g_stateBeforeAlert = 0;
static bool g_robotAway = false;  // 机器人正在绳上（浮窗内隐藏）

static std::wstring g_title = L"";
static std::wstring g_detail = L"";
static std::wstring g_statusText = L"";   // 非空时优先于本地兜底映射

// DPI 缩放（逻辑 pt -> 物理 px）
static double g_scale = 1.0;
static int S(double logical) { return (int)std::lround(logical * g_scale); }

static double nowSec() {
  return (double)GetTickCount64() / 1000.0;
}

// ── 工具：UTF-8 -> UTF-16 ───────────────────────────────────
static std::wstring utf8ToWide(const char *s) {
  if (!s) return L"";
  int n = MultiByteToWideChar(CP_UTF8, 0, s, -1, NULL, 0);
  if (n <= 0) return L"";
  std::wstring out((size_t)(n - 1), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, s, -1, &out[0], n);
  return out;
}

// ── 机器人 13×12 点阵（与 mac 完全一致）─────────────────────
// a 天线(琥珀) b 身体(青绿) d 深色 w 眼白 p 瞳孔 . 透明
static const char *kRobotOpen[12] = {
  "..a.......a..",
  "..a.......a..",
  ".bbbbbbbbbbb.",
  "bbbbbbbbbbbbb",
  "bwwbbbbbbbwwb",
  "bwpbbbbbbbwpb",
  "bwwbbbbbbbwwb",
  "bbbbbbbbbbbbb",
  ".bbbbbbbbbbb.",
  ".dbbbbbbbbbd.",
  ".dbbbbbbbbbd.",
  "..dd.....dd..",
};
static const char *kRobotClosed[12] = {
  "..a.......a..",
  "..a.......a..",
  ".bbbbbbbbbbb.",
  "bbbbbbbbbbbbb",
  "bbbbbbbbbbbbb",
  "bdddbbbbbdddb",
  "bbbbbbbbbbbbb",
  "bbbbbbbbbbbbb",
  ".bbbbbbbbbbb.",
  ".dbbbbbbbbbd.",
  ".dbbbbbbbbbd.",
  "..dd.....dd..",
};

static bool eyesClosedForState(int state) {
  if (state == 3) return true;
  if (state == 2) return false;
  return (g_phase % 34) >= 32;
}

static Color colorForChar(char ch, int state) {
  switch (ch) {
    case 'a': return Color(255, 240, 173, 82);   // 天线琥珀
    case 'b': return state == 0 ? Color(191, 92, 153, 135) : Color(255, 97, 191, 168);
    case 'd': return state == 0 ? Color(191, 59, 107, 97)  : Color(255, 69, 140, 122);
    case 'w': return Color(state == 0 ? 191 : 255, 237, 237, 237);
    case 'p': return Color(state == 0 ? 204 : 255, 28, 28, 28);
    default:  return Color(0, 0, 0, 0);
  }
}

/// 画机器人到指定逻辑矩形（逻辑坐标，调用方已按 g_scale 设好变换）。
static void drawRobot(Graphics &g, double rx, double ry, double size, int state) {
  int st = state;
  if (st == 4) st = 2;  // 预告复用提醒动效
  const char **rows = eyesClosedForState(st) ? kRobotClosed : kRobotOpen;

  double cell = std::min((size - 4.0) / 13.0, (size - 4.0) / 12.0);
  double px = rx + (size - cell * 13.0) / 2.0;
  double py = ry + (size - cell * 12.0) / 2.0;

  double bob = 0;
  if (st == 1) bob = std::sin(g_phase * 0.55) * cell * 0.6;
  else if (st == 2) bob = (g_phase % 4 < 2) ? cell * 0.6 : 0;
  else if (st == 0) bob = std::sin(g_phase * 0.28) * cell * 0.4;

  for (int r = 0; r < 12; r++) {
    for (int c = 0; c < 13; c++) {
      char ch = rows[r][c];
      if (ch == '.') continue;
      double sway = 0;
      if (ch == 'a') {
        double amp = (st == 1 || st == 2) ? 0.9 : 0.4;
        sway = std::sin(g_phase * (st == 2 ? 0.9 : 0.4)) * amp * cell;
      }
      double lift = 0;
      if (st == 2 && (c == 1 || c == 11) && r == 9) lift = cell;
      double x = px + c * cell + sway;
      double y = py + r * cell + bob + lift;
      SolidBrush br(colorForChar(ch, st));
      g.FillRectangle(&br, (REAL)x, (REAL)y, (REAL)(cell + 0.6), (REAL)(cell + 0.6));
    }
  }
  // 提醒态右上角「!」气泡
  if (st == 2) {
    double bx = rx + size - cell * 4, by = ry + cell * 0.5;
    SolidBrush br(Color(242, 140, 115));
    g.FillEllipse(&br, (REAL)bx, (REAL)by, (REAL)(cell * 3), (REAL)(cell * 3));
    Font f(L"Segoe UI", (REAL)(cell * 2.2), FontStyleBold);
    SolidBrush dark(Color(30, 30, 30));
    StringFormat sf; sf.SetAlignment(StringAlignmentCenter); sf.SetLineAlignment(StringAlignmentCenter);
    g.DrawString(L"!", 1, &f, RectF((REAL)bx, (REAL)by, (REAL)(cell * 3), (REAL)(cell * 3)), &sf, &dark);
  }
}

// ── 状态文案 / 配色（本地兜底，权威由 Rust 推送）────────────
static std::wstring localStatusText(int s) {
  switch (s) {
    case 1: return L"守护中";
    case 2: return L"该眨眼了";
    case 3: return L"休息中";
    case 4: return L"该休息了";
    default: return L"待机";
  }
}
static std::wstring effectiveStatusText() {
  return g_statusText.empty() ? localStatusText(g_robotState) : g_statusText;
}
static Color statusColor(int s) {
  switch (s) {
    case 1: return Color(255, 125, 191, 161);
    case 2: return Color(255, 245, 179, 97);
    case 3: return Color(255, 153, 179, 235);
    case 4: return Color(255, 245, 179, 97);
    default: return Color(255, 158, 158, 158);
  }
}

// ── 通用绘图助手 ────────────────────────────────────────────
static Font *segFont(double size, INT style = FontStyleRegular) {
  return new Font(L"Segoe UI", (REAL)size, style);
}
static void drawText(Graphics &g, const std::wstring &text, double x, double y, double w, double h,
                     double size, Color color, bool bold = false,
                     StringAlignment align = StringAlignmentNear) {
  Font *f = segFont(size, bold ? FontStyleBold : FontStyleRegular);
  SolidBrush br(color);
  StringFormat sf; sf.SetAlignment(align); sf.SetLineAlignment(StringAlignmentCenter);
  sf.SetTrimming(StringTrimmingEllipsisCharacter);
  g.DrawString(text.c_str(), (INT)text.size(), f, RectF((REAL)x, (REAL)y, (REAL)w, (REAL)h), &sf, &br);
  delete f;
}
static void hairline(Graphics &g, double x, double y, double w, double h) {
  SolidBrush br(Color(24, 255, 255, 255));
  g.FillRectangle(&br, (REAL)x, (REAL)y, (REAL)w, (REAL)h);
}
static std::wstring toWstr(int n) { return std::to_wstring(n); }

/// 矢量图标（对齐 mac 的 SF Symbol 语义，Windows 用几何绘制）
static void drawIcon(Graphics &g, const char *name, double x, double y, double s, Color c) {
  Pen pen(c, 1.6f);
  SolidBrush br(c);
  std::string n(name);
  if (n == "close") {
    g.DrawLine(&pen, (REAL)(x + 4), (REAL)(y + 4), (REAL)(x + s - 4), (REAL)(y + s - 4));
    g.DrawLine(&pen, (REAL)(x + s - 4), (REAL)(y + 4), (REAL)(x + 4), (REAL)(y + s - 4));
  } else if (n == "skip") {
    PointF tri[3] = {
      PointF((REAL)x, (REAL)y), PointF((REAL)x, (REAL)(y + s)),
      PointF((REAL)(x + s * 0.7), (REAL)(y + s / 2))};
    g.FillPolygon(&br, tri, 3);
    g.FillRectangle(&br, (REAL)(x + s * 0.72), (REAL)y, 2.0f, (REAL)s);
  } else if (n == "rest") {
    // 杯子
    g.DrawRectangle(&pen, (REAL)(x + 3), (REAL)(y + 6), (REAL)(s - 9), (REAL)(s - 10));
    g.DrawArc(&pen, (REAL)(x + s - 7), (REAL)(y + 8), (REAL)7, (REAL)8, (REAL)270, (REAL)180);
    g.DrawLine(&pen, (REAL)(x + 3), (REAL)(y + s - 3), (REAL)(x + s - 3), (REAL)(y + s - 3));
  } else if (n == "main") {
    g.DrawRectangle(&pen, (REAL)(x + 2), (REAL)(y + 3), (REAL)(s - 4), (REAL)(s - 6));
    g.DrawLine(&pen, (REAL)(x + 2), (REAL)(y + 7), (REAL)(x + s - 2), (REAL)(y + 7));
  } else if (n == "eye" || n == "eye.slash") {
    g.DrawEllipse(&pen, (REAL)(x + 1), (REAL)(y + s * 0.28), (REAL)(s - 2), (REAL)(s * 0.44));
    g.FillEllipse(&br, (REAL)(x + s * 0.38), (REAL)(y + s * 0.42), (REAL)(s * 0.24), (REAL)(s * 0.24));
    if (n == "eye.slash")
      g.DrawLine(&pen, (REAL)(x + 1), (REAL)(y + s - 1), (REAL)(x + s - 1), (REAL)(y + 1));
  }
}

// ── 几何（逻辑 pt，对齐 mac）────────────────────────────────
static double collapsedWidth() {
  int w = GetSystemMetrics(SM_CXSCREEN);
  if (w <= 0) return 280;
  return std::max(260.0, std::min(w / 5.0, 360.0));
}
static double expandedWidth() { return collapsedWidth() + 200.0; }
static const double kExpandedHeight = 168.0;
static double kCollapsedHeight = 34.0;

// 偏移记忆（注册表，按屏幕 device name 独立）
static double loadOffset(const std::wstring &dev) {
  HKEY hk;
  if (RegOpenKeyExW(HKEY_CURRENT_USER, L"Software\\KeepMyEyes\\Floating", 0, KEY_READ, &hk) != ERROR_SUCCESS)
    return 0;
  DWORD type = REG_QWORD, sz = sizeof(long long); long long v = 0;
  RegQueryValueExW(hk, dev.c_str(), NULL, &type, (LPBYTE)&v, &sz);
  RegCloseKey(hk);
  return (double)v / 1000.0;
}
static void saveOffset(const std::wstring &dev, double off) {
  HKEY hk;
  if (RegCreateKeyExW(HKEY_CURRENT_USER, L"Software\\KeepMyEyes\\Floating", 0, NULL, 0, KEY_WRITE, NULL, &hk, NULL) != ERROR_SUCCESS)
    return;
  long long v = (long long)std::lround(off * 1000);
  RegSetValueExW(hk, dev.c_str(), 0, REG_QWORD, (const BYTE *)&v, sizeof(v));
  RegCloseKey(hk);
}

// 前台窗口所在屏（对齐 mac 的 KMEChosenScreen：跟随前台窗口，无则主屏）
static HMONITOR chosenMonitor() {
  HWND fg = GetForegroundWindow();
  if (fg) {
    HMONITOR m = MonitorFromWindow(fg, MONITOR_DEFAULTTONEAREST);
    if (m) return m;
  }
  POINT p = {0, 0};
  return MonitorFromPoint(p, MONITOR_DEFAULTTOPRIMARY);
}
static std::wstring monitorDev(HMONITOR m) {
  MONITORINFOEXW mi; mi.cbSize = sizeof(mi);
  if (m && GetMonitorInfoW(m, &mi)) return mi.szDevice;
  return L"primary";
}
static void monitorWorkArea(HMONITOR m, RECT &rc) {
  MONITORINFO mi; mi.cbSize = sizeof(mi);
  if (m && GetMonitorInfoW(m, &mi)) rc = mi.rcWork;
  else { rc.left = 0; rc.top = 0; rc.right = GetSystemMetrics(SM_CXSCREEN); rc.bottom = GetSystemMetrics(SM_CYSCREEN); }
}
/// 计算面板物理屏幕矩形（顶边贴工作区顶部，中心 X + 每屏 offset）
static RECT panelRect(HMONITOR m, double wLogical, double hLogical) {
  RECT wa; monitorWorkArea(m, wa);
  int w = S(wLogical), h = S(hLogical);
  std::wstring dev = monitorDev(m);
  double off = loadOffset(dev);
  int centerX = (wa.left + wa.right) / 2;
  int x = centerX - w / 2 + S(off);
  int minX = (int)wa.left, maxX = (int)(wa.right - w);
  x = std::max(minX, std::min(x, maxX));  // clamp 在工作区内
  int y = (int)wa.top;  // 贴顶
  RECT r = { x, y, x + w, y + h };
  return r;
}

// ── 分层窗口绘制基础设施 ────────────────────────────────────
struct LayerBuf {
  HDC hdc = NULL;
  HBITMAP bmp = NULL;
  void *bits = NULL;
  int w = 0, h = 0;
};
static void ensureBuf(LayerBuf &b, int w, int h) {
  if (b.bmp && b.w == w && b.h == h) return;
  if (b.bmp) { DeleteObject(b.bmp); b.bmp = NULL; }
  if (b.hdc) { DeleteDC(b.hdc); b.hdc = NULL; }
  b.w = w; b.h = h;
  HDC screen = GetDC(NULL);
  b.hdc = CreateCompatibleDC(screen);
  BITMAPINFO bi; ZeroMemory(&bi, sizeof(bi));
  bi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
  bi.bmiHeader.biWidth = w;
  bi.bmiHeader.biHeight = -h;  // 顶行在前
  bi.bmiHeader.biPlanes = 1;
  bi.bmiHeader.biBitCount = 32;
  bi.bmiHeader.biCompression = BI_RGB;
  b.bmp = CreateDIBSection(b.hdc, &bi, DIB_RGB_COLORS, &b.bits, NULL, 0);
  SelectObject(b.hdc, b.bmp);
  ReleaseDC(NULL, screen);
}
/// GDI+ 写入 32bpp DIB 的是非预乘 alpha，AC_SRC_ALPHA 要求预乘。
/// 不转换会让圆角/文字的抗锯齿边缘出现亮边（与 mac 的 layer 合成不一致）。
static void premultiplyAlpha(LayerBuf &b) {
  unsigned char *p = (unsigned char *)b.bits;
  int n = b.w * b.h;
  for (int i = 0; i < n; i++, p += 4) {
    unsigned char a = p[3];
    if (a == 0) { p[0] = p[1] = p[2] = 0; }
    else if (a != 255) {
      p[0] = (unsigned char)(p[0] * a / 255);
      p[1] = (unsigned char)(p[1] * a / 255);
      p[2] = (unsigned char)(p[2] * a / 255);
    }
  }
}
static void commitLayer(HWND hwnd, LayerBuf &b) {
  premultiplyAlpha(b);
  HDC screen = GetDC(NULL);
  BLENDFUNCTION bf;
  bf.BlendOp = AC_SRC_OVER;
  bf.BlendFlags = 0;
  bf.SourceConstantAlpha = 255;
  bf.AlphaFormat = AC_SRC_ALPHA;
  POINT src = {0, 0};
  SIZE sz = {b.w, b.h};
  UpdateLayeredWindow(hwnd, screen, NULL, &sz, b.hdc, &src, 0, &bf, ULW_ALPHA);
  ReleaseDC(NULL, screen);
}

// ── 绘制浮窗内容（逻辑坐标，Graphics 已按 scale 缩放）───────
static void paintPanel(Graphics &g, double w, double h) {
  // 背景：深色半透明圆角（顶部两角直角贴屏，底部圆角）
  Color bg(245, 26, 26, 26);
  SolidBrush bgBr(bg);
  double radius = g_expanded ? 14.0 : std::min(12.0, h * 0.42);
  GraphicsPath path;
  path.AddArc((REAL)0, (REAL)(h - radius * 2), (REAL)(radius * 2), (REAL)(radius * 2), (REAL)90, (REAL)90);
  path.AddArc((REAL)(w - radius * 2), (REAL)(h - radius * 2), (REAL)(radius * 2), (REAL)(radius * 2), (REAL)0, (REAL)90);
  path.AddLine((REAL)w, (REAL)0, (REAL)0, (REAL)0);
  path.CloseFigure();
  g.FillPath(&bgBr, &path);

  if (!g_expanded) {
    // 收起态：机器人 + 状态文字 + 今日眨眼数
    double robotSize = std::min(26.0, h - 8.0);
    if (!g_robotAway) drawRobot(g, 12, (h - robotSize) / 2.0, robotSize, g_robotState);
    drawText(g, effectiveStatusText(), 12 + robotSize + 7, 0, 110, h, 12,
             statusColor(g_robotState), false);
    drawText(g, toWstr(g_blinkCount), w - 46, 0, 30, h, 13, Color(235, 235, 235), true,
             StringAlignmentFar);
  } else {
    // 展开态
    double badgeW = 66.0;
    if (!g_robotAway) drawRobot(g, 16, h - 44, 34, g_robotState);
    drawText(g, g_title.empty() ? L"该眨眼了" : g_title, 58, h - 40, w - 58 - badgeW - 14, 22, 14,
             Color(255, 255, 255), true);
    drawText(g, g_detail.empty() ? L"慢慢眨两下 · 20-20-20" : g_detail, 58, h - 58, w - 58 - badgeW - 14, 18,
             10.5, Color(190, 190, 190));

    // 状态徽标
    double bx = w - badgeW - 14;
    SolidBrush badgeBr(Color(20, 255, 255, 255));
    g.FillRectangle(&badgeBr, (REAL)bx, (REAL)(h - 39), (REAL)badgeW, (REAL)24);
    drawText(g, effectiveStatusText(), bx, h - 39, badgeW, 24, 10.5, statusColor(g_robotState), true,
             StringAlignmentCenter);

    // 检测开关（徽标左侧）
    double tx = bx - 30;
    drawIcon(g, g_detectEnabled ? "eye" : "eye.slash", tx, h - 37, 20,
             g_detectEnabled ? Color(255, 107, 209, 239) : Color(255, 140, 140, 140));

    // 分隔线①
    hairline(g, 16, h - 66, w - 32, 1);

    // 数据区
    double statY = 52.0, statH = 50.0, gap = 14.0;
    double colW = (w - 32 - gap) / 2.0;
    drawText(g, L"今日眨眼", 16, statY, colW, 13, 10, Color(140, 140, 140));
    drawText(g, toWstr(g_blinkCount), 16, statY + 13, colW, 34, 24, Color(255, 255, 255), true,
             StringAlignmentCenter);
    double col2 = 16 + colW + gap;
    drawText(g, L"今日休息", col2, statY, colW, 13, 10, Color(140, 140, 140));
    drawText(g, toWstr(g_restCount), col2, statY + 13, colW, 34, 24, Color(255, 255, 255), true,
             StringAlignmentCenter);
    hairline(g, 16 + colW + gap / 2.0, statY, 1, statH);
    hairline(g, 16, statY - 2, w - 32, 1);

    // 底部按钮区
    double btnBase = w - 4 * 34.0 - 8.0;
    double by = 12.0;
    drawIcon(g, "main", btnBase, by, 26, Color(255, 107, 209, 239));
    hairline(g, btnBase + 31, 15, 1, 20);
    drawIcon(g, "rest", btnBase + 38, by, 26, Color(215, 215, 215));
    drawIcon(g, "skip", btnBase + 72, by, 26, Color(215, 215, 215));
    drawIcon(g, "close", btnBase + 106, by, 26, Color(215, 215, 215));
    drawText(g, L"20-20-20 · 每 20 分钟远眺 20 秒", 16, 16, btnBase - 24, 20, 10, Color(150, 150, 150));
  }
}

static void renderPanel() {
  if (!g_panel || !g_visible) return;
  double w = g_expanded ? expandedWidth() : collapsedWidth();
  double h = g_expanded ? kExpandedHeight : kCollapsedHeight;
  int pw = S(w), ph = S(h);
  static LayerBuf buf;
  ensureBuf(buf, pw, ph);
  Graphics g(buf.hdc);
  g.Clear(Color(0, 0, 0, 0));
  g.SetSmoothingMode(SmoothingModeHighQuality);
  g.SetTextRenderingHint(TextRenderingHintAntiAliasGridFit);
  g.ScaleTransform((REAL)g_scale, (REAL)g_scale);
  paintPanel(g, w, h);
  // 位置：首帧按当前屏算，之后保持现有位置（拖拽/屏跟随由各自逻辑改 x/y）
  RECT r;
  if (!g_positioned) {
    r = panelRect(chosenMonitor(), w, h);
    g_positioned = true;
  } else {
    GetWindowRect(g_panel, &r);
  }
  SetWindowPos(g_panel, HWND_TOPMOST, r.left, r.top, pw, ph,
               SWP_NOACTIVATE | SWP_SHOWWINDOW);
  commitLayer(g_panel, buf);
}

// ── 弹簧补间（对齐 mac easeOutBack，展开/收起共用）──────────
static double tweenFromW = 0, tweenToW = 0, tweenFromH = 0, tweenToH = 0;
static double tweenStart = 0;
static const double kTweenDuration = 0.34;
static UINT_PTR g_tweenTimer = 0;

static double easeOutBack(double p) {
  const double c1 = 1.35, c3 = c1 + 1.0;
  double t = p - 1.0;
  return 1.0 + c3 * t * t * t + c1 * t * t;
}
static void CALLBACK tweenTick(HWND, UINT, UINT_PTR, DWORD) {
  double p = (nowSec() - tweenStart) / kTweenDuration;
  double w, h;
  if (p >= 1.0) {
    w = tweenToW; h = tweenToH;
    KillTimer(g_panel, g_tweenTimer); g_tweenTimer = 0;
  } else {
    double e = easeOutBack(p);
    w = tweenFromW + (tweenToW - tweenFromW) * e;
    h = tweenFromH + (tweenToH - tweenFromH) * e;
  }
  double fromW = g_expanded ? expandedWidth() : collapsedWidth();
  double fromH = g_expanded ? kExpandedHeight : kCollapsedHeight;
  (void)fromW; (void)fromH;
  // 动画中：用临时尺寸重绘，但内容按目标态渲染（顶边固定）
  int pw = S(w), ph = S(h);
  static LayerBuf buf;
  ensureBuf(buf, pw, ph);
  Graphics g(buf.hdc);
  g.Clear(Color(0, 0, 0, 0));
  g.SetSmoothingMode(SmoothingModeHighQuality);
  g.SetTextRenderingHint(TextRenderingHintAntiAliasGridFit);
  g.ScaleTransform((REAL)g_scale, (REAL)g_scale);
  // 内容用目标态宽高布局，裁剪到当前动画宽高
  paintPanel(g, g_expanded ? expandedWidth() : collapsedWidth(), g_expanded ? kExpandedHeight : kCollapsedHeight);
  RECT r; GetWindowRect(g_panel, &r);
  SetWindowPos(g_panel, NULL, r.left, r.top, pw, ph, SWP_NOACTIVATE | SWP_NOZORDER);
  commitLayer(g_panel, buf);
}

static void setExpanded(bool exp, bool animated) {
  if (!g_panel || g_expanded == exp) return;
  g_expanded = exp;
  double w = exp ? expandedWidth() : collapsedWidth();
  double h = exp ? kExpandedHeight : kCollapsedHeight;
  if (animated) {
    double cw = exp ? collapsedWidth() : expandedWidth();
    double ch = exp ? kCollapsedHeight : kExpandedHeight;
    tweenFromW = cw; tweenToW = w;
    tweenFromH = ch; tweenToH = h;
    tweenStart = nowSec();
    if (!g_tweenTimer) g_tweenTimer = SetTimer(g_panel, 3, 1000 / 120, tweenTick);
  } else {
    renderPanel();
  }
}

// ── 悬停展开/离开收起 + 拖拽 ────────────────────────────────
static bool g_dragging = false;
static POINT g_dragStart;
static double g_dragStartOffset = 0;
static double g_hoverIgnoreUntil = 0;
static UINT_PTR g_collapseTimer = 0;
static double g_dragSuppressFollowUntil = 0;

static void CALLBACK collapseTick(HWND, UINT, UINT_PTR, DWORD) {
  KillTimer(g_panel, g_collapseTimer); g_collapseTimer = 0;
  setExpanded(false, true);
}

// 命中测试（逻辑坐标）：返回按钮序号，-1 无
static int hitButton(double lx, double ly) {
  if (!g_expanded) return -1;
  double w = expandedWidth();
  double btnBase = w - 4 * 34.0 - 8.0;
  double by = 12.0;
  if (ly < by || ly > by + 26) {
    // 检测开关
    double tx = w - 66 - 14 - 30;
    if (lx >= tx && lx <= tx + 20 && ly >= kExpandedHeight - 37 && ly <= kExpandedHeight - 37 + 20)
      return 4;
    return -1;
  }
  struct B { double x; int id; };
  B bs[] = {{btnBase, 0}, {btnBase + 38, 1}, {btnBase + 72, 2}, {btnBase + 106, 3}};
  for (auto &b : bs) if (lx >= b.x && lx <= b.x + 26) return b.id;
  return -1;
}

static LRESULT CALLBACK panelWndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
  switch (msg) {
    case WM_LBUTTONDOWN: {
      int px = LOWORD(lp), py = HIWORD(lp);
      double lx = px / g_scale, ly = py / g_scale;
      int id = hitButton(lx, ly);
      if (id >= 0) {
        SetCapture(hwnd);
        g_dragging = false;
        return 0;
      }
      // 拖动
      GetCursorPos(&g_dragStart);
      RECT r; GetWindowRect(hwnd, &r);
      HMONITOR m = MonitorFromRect(&r, MONITOR_DEFAULTTONEAREST);
      g_dragStartOffset = loadOffset(monitorDev(m));
      g_dragging = true;
      g_dragSuppressFollowUntil = nowSec() + 3.0;
      SetCapture(hwnd);
      return 0;
    }
    case WM_MOUSEMOVE: {
      if (g_dragging && (GetAsyncKeyState(VK_LBUTTON) & 0x8000)) {
        POINT cur; GetCursorPos(&cur);
        int dx = cur.x - g_dragStart.x;
        HMONITOR m = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        std::wstring dev = monitorDev(m);
        double newOff = g_dragStartOffset + dx / g_scale;
        saveOffset(dev, newOff);
        renderPanel();
        return 0;
      }
      // hover 展开
      if (nowSec() >= g_hoverIgnoreUntil && !g_expanded) {
        if (g_collapseTimer) { KillTimer(hwnd, g_collapseTimer); g_collapseTimer = 0; }
        setExpanded(true, true);
      }
      // TME_LEAVE 注册
      TRACKMOUSEEVENT tme; tme.cbSize = sizeof(tme);
      tme.dwFlags = TME_LEAVE; tme.hwndTrack = hwnd; tme.dwHoverTime = 0;
      TrackMouseEvent(&tme);
      return 0;
    }
    case WM_LBUTTONUP: {
      if (g_dragging) { g_dragging = false; ReleaseCapture(); return 0; }
      int px = LOWORD(lp), py = HIWORD(lp);
      double lx = px / g_scale, ly = py / g_scale;
      int id = hitButton(lx, ly);
      ReleaseCapture();
      if (id == 0 && g_on_open_main) g_on_open_main();
      else if (id == 1 && g_on_rest) g_on_rest();
      else if (id == 2 && g_on_skip) g_on_skip();
      else if (id == 3 && g_on_close) g_on_close();
      else if (id == 4 && g_on_toggle_detect) g_on_toggle_detect();
      return 0;
    }
    case WM_MOUSELEAVE: {
      if (g_expanded) {
        if (g_collapseTimer) KillTimer(hwnd, g_collapseTimer);
        g_collapseTimer = SetTimer(hwnd, 4, 450, collapseTick);
      }
      return 0;
    }
    case WM_TIMER:
      return 0;  // 各 timer 自带回调
    default:
      return DefWindowProc(hwnd, msg, wp, lp);
  }
}

// ── 屏跟随轮询（前台窗口所在屏变化则移动，带弹簧）───────────
static HMONITOR g_lastMonitor = NULL;
static UINT_PTR g_followTimer = 0;
static void CALLBACK followTick(HWND, UINT, UINT_PTR, DWORD) {
  if (!g_panel || !g_visible || nowSec() < g_dragSuppressFollowUntil) return;
  HMONITOR m = chosenMonitor();
  if (!m || m == g_lastMonitor) return;
  g_lastMonitor = m;
  double w = g_expanded ? expandedWidth() : collapsedWidth();
  double h = g_expanded ? kExpandedHeight : kCollapsedHeight;
  RECT r = panelRect(m, w, h);
  SetWindowPos(g_panel, HWND_TOPMOST, r.left, r.top, 0, 0, SWP_NOACTIVATE | SWP_NOSIZE);
}

// ── 垂降窗（完全穿透的分层窗 + 7 阶段）─────────────────────
static const double kRopeDownT = 0.9, kRunOutT = 0.9, kClimbDownT = 2.4;
static const double kClimbUpT = 2.1, kRunHomeT = 0.9, kRopeUpT = 0.8;
static double g_descendStart = 0, g_descendHold = 8.0;
static int g_descendPhase = 0;
static std::wstring g_descLine1 = L"", g_descLine2 = L"";
static int g_descendState = 0;
static UINT_PTR g_descendTimer = 0;
static LayerBuf g_descendBuf;

static double descendSwing(double t) {
  double t1 = kRopeDownT + kRunOutT;
  double t3 = t1 + kClimbDownT + g_descendHold;
  double t4 = t3 + kClimbUpT;
  if (t < t1 || t > t4) return 0;
  double env;
  if (t < t1 + kClimbDownT) env = (t - t1) / kClimbDownT;
  else if (t < t3) env = 1.0;
  else env = 1.0 - (t - t3) / kClimbUpT;
  return std::sin(t * 2.6) * 4.0 * env;
}

static void setRobotAway(bool away) {
  g_robotAway = away;
  renderPanel();
}

static void CALLBACK descendTick(HWND, UINT, UINT_PTR, DWORD) {
  if (!g_descend || !g_visible) { if (g_descendTimer) KillTimer(g_descend, g_descendTimer); g_descendTimer = 0; return; }
  double t = nowSec() - g_descendStart;
  double eRopeDown = kRopeDownT, eRunOut = eRopeDown + kRunOutT;
  double eClimbDn = eRunOut + kClimbDownT, eHold = eClimbDn + g_descendHold;
  double eClimbUp = eHold + kClimbUpT, eRunHome = eClimbUp + kRunHomeT;
  double eAll = eRunHome + kRopeUpT;

  const double winW = 248.0, winH = 370.0;
  const double robotSize = 34.0;
  double homeX = 16.0, ropeX = 52.0;
  double homeTop = winH - 10.0 - robotSize;
  double ropeEndY = 24.0;             // 绳末端距窗底
  double ropeFull = winH - ropeEndY;  // 绳满长
  double ropeExtra = 44.0;
  double dropBottom = ropeEndY + ropeExtra;

  double rx = homeX, ry = homeTop, rope = ropeFull;
  bool showRobot = false, showBubble = false;

  if (t < eRopeDown) {
    g_descendPhase = 0;
    double p = t / kRopeDownT;
    rope = ropeFull * (1.0 - std::pow(1.0 - p, 3.0));
  } else if (t < eRunOut) {
    if (g_descendPhase != 1) { g_descendPhase = 1; setRobotAway(true); }
    double p = (t - eRopeDown) / kRunOutT;
    double e = p < 0.5 ? 2 * p * p : 1.0 - std::pow(-2 * p + 2, 2) / 2;
    double hop = std::sin(p * 3.14159265) * 5.0;
    rx = homeX + (ropeX - homeX) * e; ry = homeTop + hop; rope = ropeFull; showRobot = true;
  } else if (t < eClimbDn) {
    g_descendPhase = 2;
    double p = (t - eRunOut) / kClimbDownT;
    double e = 1.0 - std::pow(1.0 - p, 3.0);
    ry = homeTop + (dropBottom - homeTop) * e;
    rx = ropeX; rope = ropeFull; showRobot = true;
  } else if (t < eHold) {
    g_descendPhase = 3;
    rx = ropeX; ry = dropBottom; rope = ropeFull; showRobot = true; showBubble = true;
  } else if (t < eClimbUp) {
    g_descendPhase = 4;
    double p = (t - eHold) / kClimbUpT;
    double e = p < 0.5 ? 2 * p * p : 1.0 - std::pow(-2 * p + 2, 2) / 2;
    ry = dropBottom + (homeTop - dropBottom) * e;
    rx = ropeX; rope = ropeFull; showRobot = true;
  } else if (t < eRunHome) {
    g_descendPhase = 5;
    double p = (t - eClimbUp) / kRunHomeT;
    double e = p < 0.5 ? 2 * p * p : 1.0 - std::pow(-2 * p + 2, 2) / 2;
    double hop = std::sin(p * 3.14159265) * 5.0;
    rx = ropeX + (homeX - ropeX) * e; ry = homeTop + hop; rope = ropeFull; showRobot = true;
  } else if (t < eAll) {
    if (g_descendPhase != 6) { g_descendPhase = 6; setRobotAway(false); }
    double p = (t - eRunHome) / kRopeUpT;
    rope = ropeFull * (1.0 - p * p);
    rx = homeX; ry = homeTop; showRobot = false;
  } else {
    KillTimer(g_descend, g_descendTimer); g_descendTimer = 0;
    setRobotAway(false);
    ShowWindow(g_descend, SW_HIDE);
    return;
  }

  // 绘制垂降窗
  int pw = S(winW), ph = S(winH);
  ensureBuf(g_descendBuf, pw, ph);
  Graphics g(g_descendBuf.hdc);
  g.Clear(Color(0, 0, 0, 0));
  g.SetSmoothingMode(SmoothingModeHighQuality);
  g.ScaleTransform((REAL)g_scale, (REAL)g_scale);
  double swing = descendSwing(t);

  // 绳子（窗顶 -> 末端），末端握把
  Pen ropePen(Color(215, 115, 115, 115), 2.0f);
  g.DrawLine(&ropePen, (REAL)(ropeX + swing), (REAL)0, (REAL)(ropeX + swing), (REAL)(winH - rope));
  Pen gripPen(Color(230, 90, 90, 90), 3.0f);
  g.DrawLine(&gripPen, (REAL)(ropeX + swing - 7), (REAL)(winH - rope), (REAL)(ropeX + swing + 7), (REAL)(winH - rope));

  if (showRobot) drawRobot(g, rx + swing, ry, robotSize, g_descendState);

  if (showBubble && showRobot) {
    double bx = rx + robotSize + swing + 8, by = ry + 4, bw = 142, bh = 52;
    GraphicsPath bubble;
    bubble.AddArc((REAL)(bx + bw - 20), (REAL)by, (REAL)20, (REAL)20, (REAL)270, (REAL)90);
    bubble.AddArc((REAL)(bx + bw - 20), (REAL)(by + bh - 20), (REAL)20, (REAL)20, (REAL)0, (REAL)90);
    bubble.AddArc((REAL)bx, (REAL)(by + bh - 20), (REAL)20, (REAL)20, (REAL)90, (REAL)90);
    bubble.AddArc((REAL)bx, (REAL)by, (REAL)20, (REAL)20, (REAL)180, (REAL)90);
    bubble.CloseFigure();
    SolidBrush bbr(Color(240, 33, 33, 33));
    g.FillPath(&bbr, &bubble);
    drawText(g, g_descLine1, bx + 10, by + 24, bw - 16, 18, 12.5, Color(245, 245, 245), true);
    drawText(g, g_descLine2, bx + 10, by + 6, bw - 16, 16, 10.5, Color(200, 200, 200));
  }

  // 位置：左对齐并顶对齐主浮窗（机器人「家」的屏幕坐标重合，离窗/归位不穿帮）
  RECT pr; GetWindowRect(g_panel, &pr);
  int x = pr.left;
  int top = pr.top;
  SetWindowPos(g_descend, NULL, x, top, pw, ph, SWP_NOACTIVATE | SWP_NOZORDER | SWP_SHOWWINDOW);
  commitLayer(g_descend, g_descendBuf);
}

static LRESULT CALLBACK descendWndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
  return DefWindowProc(hwnd, msg, wp, lp);
}

// ── 窗口创建 ────────────────────────────────────────────────
static void CALLBACK robotTick(HWND, UINT, UINT_PTR, DWORD);
static UINT_PTR g_robotTimer = 0;

static void updateDpi() {
  HDC dc = GetDC(NULL);
  int dpi = GetDeviceCaps(dc, LOGPIXELSX);
  ReleaseDC(NULL, dc);
  g_scale = dpi > 0 ? (double)dpi / 96.0 : 1.0;
}

static void ensureWindows() {
  if (g_panel) return;
  GdiplusStartupInput si;
  GdiplusStartup(&g_gdiplusToken, &si, NULL);
  updateDpi();

  // 静态库链接进 exe 时 DllMain 不会执行，直接取主模块句柄注册窗口类
  if (!g_inst) g_inst = GetModuleHandle(NULL);

  WNDCLASSEXW wc; ZeroMemory(&wc, sizeof(wc));
  wc.cbSize = sizeof(wc);
  wc.lpfnWndProc = panelWndProc;
  wc.hInstance = g_inst;
  wc.lpszClassName = L"KMEFloatingPanel";
  RegisterClassExW(&wc);

  WNDCLASSEXW wc2 = wc;
  wc2.lpfnWndProc = descendWndProc;
  wc2.lpszClassName = L"KMEDescendPanel";
  RegisterClassExW(&wc2);

  g_panel = CreateWindowExW(
    WS_EX_LAYERED | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST,
    L"KMEFloatingPanel", L"", WS_POPUP,
    0, 0, 10, 10, NULL, NULL, g_inst, NULL);
  g_descend = CreateWindowExW(
    WS_EX_LAYERED | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST | WS_EX_TRANSPARENT,
    L"KMEDescendPanel", L"", WS_POPUP,
    0, 0, 10, 10, NULL, NULL, g_inst, NULL);
  g_lastMonitor = chosenMonitor();
  g_followTimer = SetTimer(g_panel, 5, 1500, followTick);
  if (!g_robotTimer) g_robotTimer = SetTimer(g_panel, 7, 120, robotTick);
}

// ── C ABI（与 macOS 完全同名，Rust FFI 共用）────────────────
extern "C" {

// 前向声明（供同块内 kme_float_pop / kme_float_set_state 调用）
void kme_float_pop_ex(const char *title, const char *detail, int state, const char *status_text);
void kme_float_set_state_ex(int state, const char *status_text);

void kme_float_init(void (*on_rest)(void), void (*on_close)(void),
                    void (*on_open_main)(void), void (*on_skip)(void)) {
  g_on_rest = on_rest; g_on_close = on_close;
  g_on_open_main = on_open_main; g_on_skip = on_skip;
}
void kme_float_on_toggle_detect(void (*cb)(void)) { g_on_toggle_detect = cb; }
void kme_float_set_detect_enabled(int enabled) { g_detectEnabled = enabled != 0; renderPanel(); }

void kme_float_show(void) {
  ensureWindows();
  g_visible = true;
  g_expanded = false;
  g_hoverIgnoreUntil = nowSec() + 0.3;
  g_statusText = L"";
  renderPanel();
  ShowWindow(g_panel, SW_SHOWNOACTIVATE);
}
void kme_float_hide(void) {
  g_visible = false;
  if (g_descendTimer) { KillTimer(g_descend, g_descendTimer); g_descendTimer = 0; }
  if (g_descend) ShowWindow(g_descend, SW_HIDE);
  setRobotAway(false);
  if (g_panel) ShowWindow(g_panel, SW_HIDE);
}
void kme_float_pop(const char *title, const char *detail) {
  kme_float_pop_ex(title, detail, 2, NULL);
}
void kme_float_pop_ex(const char *title, const char *detail, int state, const char *status_text) {
  if (!g_visible) kme_float_show();
  g_title = utf8ToWide(title);
  g_detail = utf8ToWide(detail);
  g_statusText = status_text ? utf8ToWide(status_text) : L"";
  if (state == 2 || state == 4) {
    if (g_robotState != state) g_stateBeforeAlert = g_robotState;
    g_alertUntil = nowSec() + 6.0;
  }
  g_robotState = state;
  setExpanded(true, true);
  renderPanel();
}
void kme_float_set_state(int state) { kme_float_set_state_ex(state, NULL); }
void kme_float_set_state_ex(int state, const char *status_text) {
  g_robotState = state;
  g_statusText = status_text ? utf8ToWide(status_text) : L"";
  g_alertUntil = 0;
  renderPanel();
}
void kme_float_set_count(int count) { g_blinkCount = count; renderPanel(); }
void kme_float_set_rest_count(int count) { g_restCount = count; renderPanel(); }

void kme_float_robot_descend(double hold_seconds, int state, const char *line1, const char *line2) {
  if (!g_visible) return;
  ensureWindows();
  g_descLine1 = utf8ToWide(line1);
  g_descLine2 = utf8ToWide(line2);
  g_descendState = state;
  g_descendHold = hold_seconds;
  g_descendStart = nowSec();
  g_descendPhase = 0;
  if (g_descendTimer) KillTimer(g_descend, g_descendTimer);
  g_descendTimer = SetTimer(g_descend, 6, 1000 / 60, descendTick);
}
void kme_float_robot_cancel(void) {
  if (g_descendTimer) { KillTimer(g_descend, g_descendTimer); g_descendTimer = 0; }
  if (g_descend) ShowWindow(g_descend, SW_HIDE);
  setRobotAway(false);
}

// mac 专有：遮罩窗口提升层级。Windows 侧由 Tauri 原生置顶处理，空实现保持链接一致。
void kme_aux_window(void *window) { (void)window; }

}  // extern "C"

// 机器人动画帧驱动（0.12s）：在窗口创建时挂到面板窗口
static void CALLBACK robotTick(HWND, UINT, UINT_PTR, DWORD) {
  // 提醒态本地兜底回落（权威回落由 Rust deadline 驱动；这里是双保险）
  if ((g_robotState == 2 || g_robotState == 4) && g_alertUntil > 0 && nowSec() > g_alertUntil) {
    g_robotState = g_stateBeforeAlert;
    g_statusText = L"";
    g_alertUntil = 0;
  }
  g_phase++;
  if (g_visible) renderPanel();
}

// DllMain：保存实例句柄（静态库链接进 exe 时同样被调用）
BOOL APIENTRY DllMain(HMODULE hModule, DWORD reason, LPVOID) {
  if (reason == DLL_PROCESS_ATTACH) {
    g_inst = (HINSTANCE)hModule;
    DisableThreadLibraryCalls(hModule);
  }
  return TRUE;
}
