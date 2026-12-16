//! 平台系统状态检测（迭代 3 智能免打扰）。
//! 每平台一个实现文件，编译期选择；Windows 实现以 cargo check
//! `x86_64-pc-windows-gnu` 编译验证为准，实机行为验证已在 Windows 机器上进行。
//!
//! 悬浮轻提醒窗口 `floating`：macOS（Objective-C NSPanel）与 Windows（Win32
//! 分层窗口）各自原生实现，但 Rust 侧 FFI 语义同源，对外接口一致。

#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct DndInfo {
    /// 前台应用有全屏窗口
    pub fullscreen: bool,
    /// 麦克风被其他应用占用
    pub mic_in_use: bool,
    /// 系统空闲秒数
    pub idle_seconds: u64,
    /// 前台应用名（白名单匹配用，lowercase）
    pub foreground_app: String,
}

#[cfg(target_os = "macos")]
pub mod macos;
#[cfg(target_os = "macos")]
pub use macos::{list_running_apps, query_dnd};
#[cfg(target_os = "macos")]
#[path = "macos/floating.rs"]
pub mod floating;

#[cfg(target_os = "windows")]
pub mod windows_impl;
#[cfg(target_os = "windows")]
pub use windows_impl::{list_running_apps, query_dnd};
#[cfg(target_os = "windows")]
#[path = "windows/floating.rs"]
pub mod floating;

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn query_dnd() -> DndInfo {
    DndInfo::default()
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn list_running_apps() -> Vec<String> {
    Vec::new()
}

/// 其他平台（Linux）暂无原生浮窗：提供 no-op 保持调用点平台无关。
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub mod floating {
    pub fn init(_: tauri::AppHandle) {}
    pub fn show() {}
    pub fn hide() {}
    pub fn pop(_: &str, _: &str) {}
    pub fn pop_with_state(_: &str, _: &str, _: i32) {}
    pub fn set_state(_: i32) {}
    pub fn set_detect_enabled(_: bool) {}
    pub fn set_count(_: i32) {}
    pub fn set_rest_count(_: i32) {}
    pub fn robot_descend(_: f64, _: i32, _: &str, _: &str) {}
    pub fn robot_cancel() {}
    pub fn set_aux_window(_: usize) {}
    pub fn next_alert_deadline() -> Option<u64> { None }
    pub fn alert_tick() {}
}
