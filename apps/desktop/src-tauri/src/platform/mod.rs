//! 平台系统状态检测（迭代 3 智能免打扰）。
//! 每平台一个实现文件，编译期选择；Windows 实现以 cargo check
//! `x86_64-pc-windows-gnu` 编译验证为准，实机行为验证列待办（spec D4）。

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

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn query_dnd() -> DndInfo {
    DndInfo::default()
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn list_running_apps() -> Vec<String> {
    Vec::new()
}
