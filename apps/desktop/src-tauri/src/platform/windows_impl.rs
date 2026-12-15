//! Windows 实现：Win32 前台窗口/全屏/空闲 + WASAPI 会话状态（麦克风）。
//! 本机无实机——以 cargo check --target x86_64-pc-windows-gnu 编译验证为准（spec D4）。

use super::DndInfo;
use windows::Win32::Foundation::RECT;
use windows::Win32::Graphics::Gdi::{
    GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
};
use windows::Win32::Media::Audio::{
    AudioSessionStateActive, EDataFlow, ERole, IAudioSessionEnumerator, IAudioSessionManager2,
    IMMDeviceEnumerator, MMDeviceEnumerator,
};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_ALL, COINIT_MULTITHREADED};
use windows::Win32::System::SystemInformation::GetTickCount;
use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetForegroundWindow, GetWindowRect, GetWindowTextW, IsWindowVisible,
};

/// 列出当前可见窗口标题（小写、去重、排序），用于白名单点选。
/// Windows 端 DND 匹配的是前台窗口标题，故这里返回标题以保持一致。
pub fn list_running_apps() -> Vec<String> {
    unsafe extern "system" fn collect(
        hwnd: windows::Win32::Foundation::HWND,
        lparam: windows::Win32::Foundation::LPARAM,
    ) -> windows::Win32::Foundation::BOOL {
        let names = &mut *(lparam.0 as *mut std::collections::BTreeSet<String>);
        if IsWindowVisible(hwnd).as_bool() {
            let mut buf = [0u16; 256];
            let len = GetWindowTextW(hwnd, &mut buf);
            if len > 0 {
                let title = String::from_utf16_lossy(&buf[..len as usize])
                    .trim()
                    .to_lowercase();
                if !title.is_empty() && title != "护眼之伴" && title != "keepmyeyes-desktop" {
                    names.insert(title);
                }
            }
        }
        windows::Win32::Foundation::TRUE
    }
    let mut names: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    unsafe {
        let ptr = &mut names as *mut _ as isize;
        let _ = EnumWindows(Some(collect), windows::Win32::Foundation::LPARAM(ptr));
    }
    names.into_iter().collect()
}

pub fn query_dnd() -> DndInfo {
    let mut info = DndInfo::default();

    unsafe {
        // 前台窗口 + 全屏判定
        let hwnd = GetForegroundWindow();
        if !hwnd.is_invalid() {
            let mut rect = RECT::default();
            if GetWindowRect(hwnd, &mut rect).is_ok() {
                let mut mi = MONITORINFO {
                    cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                    ..Default::default()
                };
                let hmon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
                if GetMonitorInfoW(hmon, &mut mi).as_bool() {
                    let (mx, my) = (mi.rcMonitor.left as i64, mi.rcMonitor.top as i64);
                    let (mw, mh) = (
                        (mi.rcMonitor.right - mi.rcMonitor.left) as i64,
                        (mi.rcMonitor.bottom - mi.rcMonitor.top) as i64,
                    );
                    let (wx, wy) = (rect.left as i64, rect.top as i64);
                    let (ww, wh) = (
                        (rect.right - rect.left) as i64,
                        (rect.bottom - rect.top) as i64,
                    );
                    info.fullscreen = wx <= mx && wy <= my && ww >= mw && wh >= mh;
                }
            }

            // 前台窗口标题（进程名需 QueryFullProcessImageName，MVP 用窗口标题匹配白名单）
            let mut buf = [0u16; 256];
            let len = GetWindowTextW(hwnd, &mut buf);
            info.foreground_app = String::from_utf16_lossy(&buf[..len as usize]).to_lowercase();
        }

        // 空闲秒数
        let mut last_input = LASTINPUTINFO {
            cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
            dwTime: 0,
        };
        if GetLastInputInfo(&mut last_input).as_bool() {
            info.idle_seconds = GetTickCount().saturating_sub(last_input.dwTime) as u64 / 1000;
        }

        // 麦克风：捕获设备音频会话中是否有 Active
        info.mic_in_use = query_mic_active();
    }

    info
}

unsafe fn query_mic_active() -> bool {
    // COM 初始化；已初始化时返回非 0 属正常，不阻断
    let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    let enumerator: IMMDeviceEnumerator = match CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) {
        Ok(e) => e,
        Err(_) => return false,
    };
    // windows 0.58 该枚举未导出关联常量，直接按值构造：EDataFlow(1)=eCapture，ERole(0)=eConsole
    let dev = match enumerator.GetDefaultAudioEndpoint(EDataFlow(1), ERole(0)) {
        Ok(d) => d,
        Err(_) => return false,
    };
    let mgr: IAudioSessionManager2 = match dev.Activate(CLSCTX_ALL, None) {
        Ok(m) => m,
        Err(_) => return false,
    };
    let sessions: IAudioSessionEnumerator = match mgr.GetSessionEnumerator() {
        Ok(s) => s,
        Err(_) => return false,
    };
    let count = sessions.GetCount().unwrap_or(0);
    for i in 0..count {
        if let Ok(session) = sessions.GetSession(i) {
            if let Ok(state) = session.GetState() {
                if state == AudioSessionStateActive {
                    return true;
                }
            }
        }
    }
    false
}
