//! 原生悬浮轻提醒窗口：`FloatingPanel.m` 的 Rust FFI 封装。
//! 窗口行为（贴顶、左右拖动、不抢焦点）全在 Objective-C 侧，Rust 只做
//! 显示/隐藏调用与按钮回调（立即休息 / 关闭 / 打开主界面）。

use std::ffi::CString;
use std::sync::OnceLock;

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
    fn kme_float_pop(title: *const std::ffi::c_char, detail: *const std::ffi::c_char);
    fn kme_float_set_state(state: i32);
    fn kme_float_set_count(count: i32);
    fn kme_float_set_rest_count(count: i32);
}

/// 按钮回调需要 AppHandle；setup 时存入，回调（主线程）里取用。
static APP_HANDLE: OnceLock<tauri::AppHandle> = OnceLock::new();

extern "C" fn on_rest_clicked() {
    // 复用主流程的「立即休息」：写权威状态 + 主线程派发遮罩。
    // 通过 emit 让已注册的 rest-now 逻辑走同一入口，避免两处实现漂移。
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
    // 跳过本轮休息：前端统一走 skip_rest_once（计数 + 重排），保持单一权威入口。
    if let Some(app) = APP_HANDLE.get() {
        let _ = app.emit("floating-skip", ());
    }
}

extern "C" fn on_toggle_detect_clicked() {
    // 点击浮窗状态徽标（待机/检测中）：前端翻转 continuousBlinkEnabled，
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
    unsafe { kme_float_show() };
}

pub fn hide() {
    unsafe { kme_float_hide() };
}

/// 有提醒时让浮窗展开显示文案（无人查看后原生侧自动收起）。
pub fn pop(title: &str, detail: &str) {
    let title = CString::new(title).unwrap_or_default();
    let detail = CString::new(detail).unwrap_or_default();
    unsafe { kme_float_pop(title.as_ptr(), detail.as_ptr()) };
}

/// 机器人状态：0 待机 / 1 检测中 / 2 提醒 / 3 休息
pub fn set_state(state: i32) {
    unsafe { kme_float_set_state(state) };
}

/// 实时检测开关状态（前端权威）：驱动浮窗 eye / eye.slash 切换图标。
pub fn set_detect_enabled(enabled: bool) {
    unsafe { kme_float_set_detect_enabled(enabled as i32) };
}

/// 今日眨眼数（收起态右侧 + 展开态数据格）
pub fn set_count(count: i32) {
    unsafe { kme_float_set_count(count) };
}

/// 今日休息数（展开态数据格）
pub fn set_rest_count(count: i32) {
    unsafe { kme_float_set_rest_count(count) };
}
