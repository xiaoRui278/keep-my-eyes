//! 原生悬浮轻提醒窗口：`FloatingPanel.cpp` 的 Rust FFI 封装。
//! 与 `platform/macos/floating.rs` 同源：C ABI 导出名与状态语义完全一致
//! （C++ 侧刻意对齐同名函数），改任一份须同步另一份。
//! 窗口行为（贴顶、左右拖动、不抢焦点）全在 Objective-C 侧，Rust 只做
//! 显示/隐藏调用与按钮回调（立即休息 / 关闭 / 打开主界面）。
//!
//! 状态语义权威在 panel-core（纯函数 + 单测）：这里持运行时，每次推送前
//! 用纯函数决策；原生只渲染收到的状态与文案，不再自带映射表。
//! 提醒态（该眨眼了/该休息了）的 6 秒回落由 `alert_tick()`（deadline 定时器到点驱动）负责，
//! 替代原生 drawRect 自管计时——「文案卡住不回落」的根治。

use std::ffi::CString;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use panel_core::{classify_status, status_text, PanelStatus, StatusCommand, ALERT_DURATION_MS};
use tauri::{Emitter, Manager};

unsafe extern "C" {
    fn kme_float_init(
        on_rest: extern "C" fn(),
        on_close: extern "C" fn(),
        on_open_main: extern "C" fn(),
        on_skip: extern "C" fn(),
    );
    fn kme_float_on_toggle_detect(cb: extern "C" fn());
    fn kme_float_set_detect_enabled(enabled: i32);
    fn kme_float_show();
    fn kme_float_hide();
    #[allow(dead_code)]
    fn kme_float_pop(title: *const std::ffi::c_char, detail: *const std::ffi::c_char);
    fn kme_float_pop_ex(
        title: *const std::ffi::c_char,
        detail: *const std::ffi::c_char,
        state: i32,
        status_text: *const std::ffi::c_char,
    );
    #[allow(dead_code)]
    fn kme_float_set_state(state: i32);
    fn kme_float_set_state_ex(state: i32, status_text: *const std::ffi::c_char);
    fn kme_float_set_count(count: i32);
    fn kme_float_set_rest_count(count: i32);
    #[allow(dead_code)]
    fn kme_aux_window(ns_window: *mut std::ffi::c_void);
    fn kme_float_robot_descend(
        hold_seconds: f64,
        state: i32,
        line1: *const std::ffi::c_char,
        line2: *const std::ffi::c_char,
    );
    fn kme_float_robot_cancel();
}

/// 按钮回调需要 AppHandle；setup 时存入，回调（主线程）里取用。
static APP_HANDLE: OnceLock<tauri::AppHandle> = OnceLock::new();

/// 面板状态运行时。`current` = 当前生效状态；`base` = 提醒态回落目标；
/// `alert_until` = 提醒态到期时刻（unix ms），None 表示无进行中的提醒。
/// 锁纪律：锁内只做决策，FFI 调用一律在锁外（原生 dispatch_async 虽不阻塞，
/// 但锁内碰平台 API 是既有事故模式，统一规避）。
struct PanelRuntime {
    current: PanelStatus,
    base: PanelStatus,
    alert_until: Option<u64>,
}

static RUNTIME: Mutex<PanelRuntime> = Mutex::new(PanelRuntime {
    current: PanelStatus::Standby,
    base: PanelStatus::Standby,
    alert_until: None,
});

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// Win32 窗口的创建/绘制/SetTimer 回调必须在同一线程（Tauri 主 UI 线程），
/// 否则消息队列不 dispatch，动画与交互全失效。macOS 侧由 Objective-C 内部
/// dispatch_async(main_queue) 保证；Windows 侧统一从这里 marshal 到主线程。
/// 字符串用 owned String 捕获，在闭包内转 CString，避免裸指针悬垂。
fn on_main(f: impl FnOnce() + Send + 'static) {
    if let Some(app) = APP_HANDLE.get() {
        let _ = app.run_on_main_thread(f);
    }
}

/// 把状态推给原生渲染（状态枚举 + 权威文案一起推）。
fn push_status(s: PanelStatus) {
    let text = status_text(s).to_string();
    let state = s.as_i32();
    on_main(move || {
        let text = CString::new(text).unwrap_or_default();
        unsafe { kme_float_set_state_ex(state, text.as_ptr()) };
    });
}

extern "C" fn on_rest_clicked() {
    // 「立即休息」：emit 事件，由 lib.rs setup 里注册的 Rust 侧监听器
    // 直接 intake(HookEvent::TriggerRestNow)——HookIntake 单一入口，
    // 不再经前端绕行（旧链路：emit → 前端监听 → invoke 命令）。
    if let Some(app) = APP_HANDLE.get() {
        let _ = app.emit("floating-rest-now", ());
    }
}

extern "C" fn on_close_clicked() {
    // 通知前端把「悬浮轻提醒」开关关掉（前端会再调 hide，幂等）。
    if let Some(app) = APP_HANDLE.get() {
        let _ = app.emit("floating-closed", ());
    }
}

extern "C" fn on_open_main_clicked() {
    // 打开并聚焦主窗口（与托盘一致）。浮窗本身不抢焦点，点按钮才激活主界面。
    if let Some(app) = APP_HANDLE.get() {
        if let Some(win) = app.get_webview_window("main") {
            let _ = win.show();
            let _ = win.unminimize();
            let _ = win.set_focus();
        }
    }
}

extern "C" fn on_skip_clicked() {
    // 「跳过这次」：emit 事件，由 lib.rs setup 里注册的 Rust 侧监听器
    // 直接 intake(HookEvent::SkipRest)——计数 + 重排的守卫只在
    // panel_core::hook::apply 一处（单入口，双计不可能发生）。
    if let Some(app) = APP_HANDLE.get() {
        let _ = app.emit("floating-skip", ());
    }
}

extern "C" fn on_toggle_detect_clicked() {
    // 点击浮窗眼睛切换按钮：前端翻转 continuousBlinkEnabled，
    // CameraMonitor 随之启停摄像头，状态变化又回流到徽标文案，闭环。
    if let Some(app) = APP_HANDLE.get() {
        let _ = app.emit("floating-toggle-detect", ());
    }
}

/// setup 时调用：注册回调 + 保存 AppHandle。
pub fn init(app: tauri::AppHandle) {
    let _ = APP_HANDLE.set(app);
    unsafe {
        kme_float_init(on_rest_clicked, on_close_clicked, on_open_main_clicked, on_skip_clicked);
        kme_float_on_toggle_detect(on_toggle_detect_clicked);
    };
}

pub fn show() {
    on_main(|| unsafe { kme_float_show() });
}

pub fn hide() {
    on_main(|| unsafe { kme_float_hide() });
}

/// 有提醒时让浮窗展开显示文案（无人查看后原生侧自动收起）。
pub fn pop(title: &str, detail: &str) {
    pop_with_state(title, detail, PanelStatus::BlinkAlert.as_i32());
}

/// pop 可指定机器人状态：2 = 眨眼不足（该眨眼了）/ 4 = 休息预告（该休息了）。
/// 提醒态同时注册进运行时，`alert_tick` 到期回落到基态。
pub fn pop_with_state(title: &str, detail: &str, state: i32) {
    let Some(s) = PanelStatus::from_i32(state) else { return };
    let now = now_ms();
    let mut alert_registered = false;
    {
        let mut rt = RUNTIME.lock().unwrap();
        match classify_status(s) {
            StatusCommand::StartAlert(_) => {
                rt.current = s;
                rt.alert_until = Some(now + ALERT_DURATION_MS);
                alert_registered = true;
            }
            StatusCommand::SetBase(_) => {
                rt.current = s;
                rt.base = s;
                rt.alert_until = None;
            }
        }
    }
    // 提醒回落由 deadline 单定时器驱动：注册了新提醒必须唤醒它重算计划，
    // 否则完全空闲挂起中的定时器永远不知道 6s 后要回落
    if alert_registered {
        crate::poke_deadline_timer();
    }
    let title = title.to_string();
    let detail = detail.to_string();
    let text = status_text(s).to_string();
    let state = s.as_i32();
    on_main(move || {
        let title = CString::new(title).unwrap_or_default();
        let detail = CString::new(detail).unwrap_or_default();
        let text = CString::new(text).unwrap_or_default();
        unsafe { kme_float_pop_ex(title.as_ptr(), detail.as_ptr(), state, text.as_ptr()) };
    });
}

/// 机器人状态：0 待机 / 1 检测中 / 2 提醒(眨眼不足) / 3 休息 / 4 提醒(休息预告)。
///
/// 语义（panel-core::classify_status）：
/// - 提醒态入站 → 启动/续期 6 秒提醒，基态不变；
/// - 常态入站 → 更新基态；提醒进行中时**只更新基态不推送**——
///   前端 effect 的常态推送不再打断提醒文案（此前文案互相覆盖的根因之一），
///   到期由 alert_tick 回落到新基态。
pub fn set_state(state: i32) {
    let Some(s) = PanelStatus::from_i32(state) else { return };
    let push: Option<PanelStatus> = {
        let mut rt = RUNTIME.lock().unwrap();
        let now = now_ms();
        match classify_status(s) {
            StatusCommand::StartAlert(_) => {
                rt.current = s;
                rt.alert_until = Some(now + ALERT_DURATION_MS);
                Some(s)
            }
            StatusCommand::SetBase(b) => {
                rt.base = b;
                let alert_active = matches!(rt.alert_until, Some(t) if now < t) && rt.current.is_alert();
                if alert_active {
                    None // 提醒继续展示，只记住新基态
                } else {
                    rt.current = b;
                    rt.alert_until = None;
                    Some(b)
                }
            }
        }
    };
    // 新提醒注册 → 唤醒 deadline 定时器重算回落时刻（同 pop_with_state）
    if matches!(push, Some(s) if s.is_alert()) {
        crate::poke_deadline_timer();
    }
    if let Some(s) = push {
        push_status(s);
    }
}

/// 当前提醒态的到期时刻（无进行中的提醒返回 None）。
/// 供 deadline 单定时器并入唤醒计划：提醒回落不再依赖 1s 轮询，
/// 而是精确睡到 alert_until 醒来执行 alert_tick()。
pub fn next_alert_deadline() -> Option<u64> {
    let rt = RUNTIME.lock().unwrap();
    match rt.alert_until {
        Some(t) if rt.current.is_alert() => Some(t),
        _ => None,
    }
}

/// 定时器到点调用：提醒态到期 → 回落基态并推送。
/// 纯判定逻辑来自 panel-core::effective_status 的同一规则（回归测试覆盖）。
/// （deadline 单定时器模式下在精确到点时调用；提前醒来调用无害）
pub fn alert_tick() {
    let push: Option<PanelStatus> = {
        let mut rt = RUNTIME.lock().unwrap();
        let now = now_ms();
        match rt.alert_until {
            Some(t) if now >= t && rt.current.is_alert() => {
                let base = rt.base;
                rt.current = base;
                rt.alert_until = None;
                Some(base)
            }
            _ => None,
        }
    };
    if let Some(s) = push {
        push_status(s);
    }
}

/// 实时检测开关状态（前端权威）：驱动浮窗 eye / eye.slash 切换图标。
pub fn set_detect_enabled(enabled: bool) {
    on_main(move || unsafe { kme_float_set_detect_enabled(enabled as i32) });
}

/// 今日眨眼数（收起态右侧 + 展开态数据格）
pub fn set_count(count: i32) {
    on_main(move || unsafe { kme_float_set_count(count) });
}

/// 今日休息数（展开态数据格）
pub fn set_rest_count(count: i32) {
    on_main(move || unsafe { kme_float_set_rest_count(count) });
}

/// 机器人抓绳垂下提醒（休息预告增强）：垂到屏幕内容区悬停 hold 秒后爬回。
/// 纯视觉信号——垂降窗点击穿透，不抢焦点不挡点击。
pub fn robot_descend(hold: f64, state: i32, line1: &str, line2: &str) {
    let l1 = line1.to_string();
    let l2 = line2.to_string();
    on_main(move || {
        let l1 = CString::new(l1).unwrap_or_default();
        let l2 = CString::new(l2).unwrap_or_default();
        unsafe { kme_float_robot_descend(hold, state, l1.as_ptr(), l2.as_ptr()) };
    });
}

/// 取消垂降（遮罩弹出/浮窗关闭时调用），机器人立即收回。
pub fn robot_cancel() {
    on_main(|| unsafe { kme_float_robot_cancel() });
}

/// 把遮罩 webview 窗口调成「全屏辅助覆盖窗」（screenSaver 层级 + 跨 Space）。
/// Tauri 的 set_always_on_top 只有 floating(3) 级别，被任何全屏应用盖住；
/// ns_window 由 Tauri 的 `WebviewWindow::ns_window()` 取得（NSWindow 指针）。
#[allow(dead_code)]
pub fn set_aux_window(ns_window: usize) {
    unsafe { kme_aux_window(ns_window as *mut std::ffi::c_void) };
}
