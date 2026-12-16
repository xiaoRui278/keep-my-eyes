use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

mod platform;

use serde::Serialize;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, State};

/// 日志落盘：GUI 进程由 LaunchServices 启动，stderr 直接丢失（2026-12-16 案例：
/// 「到点不弹遮罩」因无任何现场日志排查了半天）。所有关键排程事件必须写文件，
/// 路径 ~/Library/Logs/keepmyeyes/app.log。写失败静默（日志不应拖垮主流程）。
fn klog(msg: &str) {
    use std::io::Write;
    use std::sync::atomic::{AtomicBool, Ordering};
    static DISABLED: AtomicBool = AtomicBool::new(false);
    if DISABLED.load(Ordering::Relaxed) {
        return;
    }
    let path = match std::env::var("HOME") {
        Ok(h) => std::path::PathBuf::from(h)
            .join("Library/Logs/keepmyeyes/app.log"),
        Err(_) => return,
    };
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let ts = ScheduleState::now_ms();
    let secs = ts / 1000;
    let ms = ts % 1000;
    let line = format!(
        "[{secs:013}.{ms:03}] {msg}\n"
    );
    let ok = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .and_then(|mut f| f.write_all(line.as_bytes()))
        .is_ok();
    if !ok {
        DISABLED.store(true, Ordering::Relaxed);
    }
    eprintln!("[keepmyeyes] {msg}");
}

/// 排程状态（Rust 权威，前端只读同步）
struct ScheduleState {
    interval_min: u32,
    next_at: Option<u64>,
    paused_until: Option<u64>,
    overlay_open: bool,
    /// 遮罩弹出范围：all（每块屏）| primary（仅主屏）
    overlay_screens: String,
    /// 智能免打扰总开关
    dnd_enabled: bool,
    /// 前台应用白名单（lowercase 子串匹配）
    whitelist: Vec<String>,
    /// 本轮提醒是否已被免打扰推迟过（防抑制记录刷屏）
    postponed_once: bool,
    /// 连续跳过计数（Rust 权威，emit skip-changed 同步前端；多窗口 store 不互通）
    skip_count: u32,
    /// 休息预告：到点前 30s 提前提醒，给用户跳过/延后的窗口
    pre_notice_enabled: bool,
    /// 本轮周期是否已发过预告（每次重排后复位）
    approach_notified: bool,
    /// 遮罩乐观置位的时间戳：看门狗据此检测「遮罩窗口一直没就绪」的卡死
    overlay_shown_at: Option<u64>,
    /// 遮罩 webview 是否已确认就绪（overlay_ready 命令置位）
    overlay_confirmed: bool,
}

impl ScheduleState {
    fn new() -> Self {
        Self {
            interval_min: 20,
            next_at: None,
            paused_until: None,
            overlay_open: false,
            overlay_screens: "all".into(),
            dnd_enabled: true,
            // 白名单完全由用户在设置页配置（前端持久化后同步），Rust 不写死
            whitelist: Vec::new(),
            postponed_once: false,
            skip_count: 0,
            pre_notice_enabled: true,
            approach_notified: false,
            overlay_shown_at: None,
            overlay_confirmed: false,
        }
    }

    fn now_ms() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64
    }

    fn schedule_from_now(&mut self) {
        self.next_at = Some(Self::now_ms() + self.interval_min as u64 * 60_000);
        self.postponed_once = false;
        self.approach_notified = false;
    }
}

#[derive(Serialize, Clone)]
struct SchedulePayload {
    interval_min: u32,
    next_at: Option<u64>,
    paused_until: Option<u64>,
}

fn emit_schedule(app: &AppHandle, state: &ScheduleState) {
    let _ = app.emit(
        "schedule-changed",
        SchedulePayload {
            interval_min: state.interval_min,
            next_at: state.next_at,
            paused_until: state.paused_until,
        },
    );
}

/// 到点处理。query_dnd 涉及 CoreAudio / CGWindowList 等平台调用，偶发长时间阻塞
/// （2026-12-15 案例：tick 持锁调用 query_dnd 被卡死 → 状态锁永久占用，
/// 遮罩永不触发、前端 get_schedule/schedule-changed 全部挂起）。
/// 因此必须：锁内只做快照 → 释放锁再做平台查询（2s 超时兜底）→ 重新加锁执行。
fn tick_due_phase(handle: &AppHandle) {
    let state: State<Mutex<ScheduleState>> = handle.state();
    let mut s = state.lock().unwrap();
    if s.overlay_open || s.paused_until.is_some() {
        // 看门狗：遮罩乐观置位后 webview 若始终未就绪（白屏/加载失败/JS 崩），
        // 没人调 overlay_done，overlay_open 永远为 true → 「再也不弹遮罩」。
        // 超时未确认即回滚重排，1 分钟后重试（2026-12-16 卡死案例的根治）。
        if s.overlay_open {
            if let Some(shown_at) = s.overlay_shown_at {
                let now = ScheduleState::now_ms();
                let elapsed = now.saturating_sub(shown_at);
                // 看门狗 A：webview 未就绪（白屏/加载失败/JS 崩）→ 10s 回滚
                // 看门狗 B：已就绪但 3 分钟未结束（遮罩最长 20s + 长按余量，
                //   webview 冻结等异常）→ 强制回滚，绝不无限期遮屏
                let stuck = if !s.overlay_confirmed {
                    elapsed > 10_000
                } else {
                    elapsed > 180_000
                };
                if stuck {
                    klog(&format!(
                        "WATCHDOG: overlay stuck {}ms (confirmed={}), rolling back",
                        elapsed, s.overlay_confirmed
                    ));
                    s.overlay_open = false;
                    s.overlay_shown_at = None;
                    s.overlay_confirmed = false;
                    s.next_at = Some(now + 60_000);
                    emit_schedule(handle, &s);
                }
            } else {
                // overlay_open=true 却没有 shown_at（旧代码路径遗留/异常），直接复位防卡死
                klog("WATCHDOG: overlay_open without shown_at, resetting");
                s.overlay_open = false;
                s.next_at = Some(ScheduleState::now_ms() + 60_000);
                emit_schedule(handle, &s);
            }
        }
        return;
    }
    let due = match s.next_at {
        Some(t) => ScheduleState::now_ms() >= t,
        None => {
            s.schedule_from_now();
            emit_schedule(handle, &s);
            return;
        }
    };
    if !due {
        return;
    }
    let dnd_enabled = s.dnd_enabled;
    let whitelist = s.whitelist.clone();
    drop(s); // 关键：平台查询绝不持锁

    // 平台查询 + 超时兜底：超时按「不抑制」处理——宁可多提醒一次，不可整个调度冻结
    let mut reason: Option<&'static str> = None;
    let mut fg_app = String::new();
    if dnd_enabled {
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = tx.send(platform::query_dnd());
        });
        if let Ok(info) = rx.recv_timeout(Duration::from_secs(2)) {
            fg_app = info.foreground_app;
            reason = if info.fullscreen {
                Some("fullscreen")
            } else if info.mic_in_use {
                Some("mic")
            } else if info.idle_seconds > 300 {
                Some("idle")
            } else if !fg_app.is_empty()
                && whitelist.iter().any(|w| fg_app.contains(w.as_str()))
            {
                Some("whitelist")
            } else {
                None
            };
        } else {
            eprintln!("[keepmyeyes] query_dnd timed out (2s), treating as no-suppression");
        }
    }

    // 重新加锁：等待期间状态可能被命令修改（跳过/延后/手动触发），重新校验
    let mut s = state.lock().unwrap();
    if s.overlay_open || s.paused_until.is_some() {
        return;
    }
    let still_due = matches!(s.next_at, Some(t) if ScheduleState::now_ms() >= t);
    if !still_due {
        return;
    }
    if let Some(reason) = reason {
        if !s.postponed_once {
            s.postponed_once = true;
            klog(&format!(
                "dnd suppressed this round: reason={reason} app={fg_app}"
            ));
            let _ = handle.emit(
                "dnd-suppressed",
                serde_json::json!({
                    "timestamp": ScheduleState::now_ms(),
                    "reason": reason,
                    "app": fg_app,
                }),
            );
        }
        s.next_at = Some(ScheduleState::now_ms() + 60_000);
        // 关键：顺延后必须同步前端，否则倒计时冻结在旧时间点（卡「即将休息」）
        emit_schedule(handle, &s);
        return;
    }
    klog("timer due, showing overlay");
    s.postponed_once = false;
    // 乐观置位防重入：建窗期间每秒 tick 不得再次派发
    s.overlay_open = true;
    s.overlay_shown_at = Some(ScheduleState::now_ms());
    s.overlay_confirmed = false;
    s.next_at = None;
    // 浮窗机器人同步进「休息中」：桌面模式主窗口 overlayOpen 恒为 false，
    // 前端的状态同步 effect 无法感知遮罩开关，状态展示由 Rust 权威驱动
    #[cfg(target_os = "macos")]
    platform::floating::set_state(3);
    dispatch_show_overlay(handle);
}

/// 为每个目标显示器确保存在 overlay 窗口（预建常驻隐藏，保证即时弹出）；
/// 多余窗口销毁。返回本次要弹出的窗口列表。
fn sync_overlay_windows(
    app: &AppHandle,
    targets: &[tauri::Monitor],
) -> Result<Vec<tauri::WebviewWindow>, String> {
    let all = app.webview_windows();
    let mut result = Vec::new();
    for (i, monitor) in targets.iter().enumerate() {
        let label = format!("overlay-{i}");
        let win = match all.get(&label) {
            Some(w) => w.clone(),
            None => tauri::WebviewWindowBuilder::new(
                app,
                &label,
                tauri::WebviewUrl::App("index.html#/overlay".into()),
            )
            .decorations(false)
            .visible(false)
            .transparent(true)
            .skip_taskbar(true)
            .build()
            .map_err(|e| format!("create overlay window failed: {e}"))?,
        };
        let _ = win.set_position(tauri::Position::Physical(
            tauri::PhysicalPosition::new(monitor.position().x, monitor.position().y),
        ));
        let _ = win.set_size(tauri::Size::Physical(tauri::PhysicalSize::new(
            monitor.size().width,
            monitor.size().height,
        )));
        result.push(win);
    }
    // 销毁多余窗口（显示器减少或切 primary 模式）。
    // 用 destroy 而非 close：close 会触发 CloseRequested，被下方关窗拦截逻辑挡住。
    for (label, w) in all.iter() {
        if label.starts_with("overlay-") {
            let idx: Option<usize> = label.trim_start_matches("overlay-").parse().ok();
            if idx.map_or(true, |i| i >= targets.len()) {
                let _ = w.destroy();
            }
        }
    }
    Ok(result)
}

/// 主线程派发 show_overlay（fire-and-forget，不阻塞调用线程）。
/// 窗口创建/显示一律主线程执行；调用方乐观置位，结果由闭包内日志反映。
fn dispatch_show_overlay(handle: &AppHandle) {
    let h = handle.clone();
    let _ = handle.run_on_main_thread(move || {
        if let Err(e) = show_overlay(&h) {
            klog(&format!("show_overlay FAILED: {e}"));
            // 关键：弹出失败必须回滚乐观置位并重排，否则 overlay_open 永远为
            // true，tick 认为遮罩开着——「再也不弹遮罩」的卡死根因。
            let state: State<Mutex<ScheduleState>> = h.state();
            let mut s = state.lock().unwrap();
            s.overlay_open = false;
            s.overlay_shown_at = None;
            s.overlay_confirmed = false;
            s.next_at = Some(ScheduleState::now_ms() + 60_000);
            emit_schedule(&h, &s);
        }
    });
}

/// 主线程派发 hide_overlay（遮罩结束/跳过；命令线程不得直接碰窗口，否则死锁）
fn dispatch_hide_overlay(handle: &AppHandle) {
    let h = handle.clone();
    let _ = handle.run_on_main_thread(move || {
        if let Err(e) = hide_overlay(&h) {
            eprintln!("[keepmyeyes] hide_overlay FAILED: {e}");
        }
    });
}

fn show_overlay(app: &AppHandle) -> Result<(), String> {
    let mode = {
        let s = app.state::<Mutex<ScheduleState>>();
        let guard = s.lock().unwrap();
        let mode = guard.overlay_screens.clone();
        drop(guard);
        mode
    };
    let targets: Vec<tauri::Monitor> = if mode == "primary" {
        vec![app
            .primary_monitor()
            .map_err(|e| e.to_string())?
            .ok_or("no primary monitor")?]
    } else {
        let mut v = app.available_monitors().map_err(|e| e.to_string())?;
        if v.is_empty() {
            // macOS 偶发：显示器重配/唤醒瞬间 available_monitors() 返回空，
            // 会得到「overlay shown on 0 screen(s)」+ 看门狗连环回滚。回退主屏。
            klog("available_monitors() empty, falling back to primary monitor");
            if let Some(p) = app.primary_monitor().map_err(|e| e.to_string())? {
                v.push(p);
            }
        }
        v
    };
    if targets.is_empty() {
        return Err("no monitors available".into());
    }
    let wins = sync_overlay_windows(app, &targets)?;
    for win in &wins {
        let _ = win.set_decorations(false);
        let _ = win.set_always_on_top(true);
        let _ = win.show();
        let _ = win.set_fullscreen(true);
    }
    if let Some(w) = wins.first() {
        let _ = w.set_focus();
    }
    // 广播遮罩周期开始：遮罩窗口复用（不销毁重建），各窗口监听此事件
    // 重置 UI 与倒计时起点（双屏对齐），否则第二轮遮罩是白屏/已过期状态。
    let _ = app.emit(
        "overlay-shown",
        serde_json::json!({ "start_at": ScheduleState::now_ms() }),
    );
    eprintln!("[keepmyeyes] overlay shown on {} screen(s)", wins.len());
    klog(&format!(
        "overlay shown on {} screen(s): {:?}",
        wins.len(),
        wins.iter().map(|w| w.label()).collect::<Vec<_>>()
    ));
    Ok(())
}

fn hide_overlay(app: &AppHandle) -> Result<(), String> {
    let all = app.webview_windows();
    let mut n = 0;
    for (label, w) in all.iter() {
        if label.starts_with("overlay-") {
            n += 1;
            // macOS 教训：先 set_fullscreen(false) 再 hide，hide 会在退全屏动画期被吞（Ok 但窗口仍在）。
            // 改为直接 hide（全屏窗口可 orderOut），延迟退全屏，并轮询 is_visible 兜底重试。
            let r_hide = w.hide();
            let w2 = w.clone();
            let label2 = label.clone();
            std::thread::spawn(move || {
                let app2 = w2.app_handle().clone();
                // 重试窗 3s（10×300ms）：全屏退场动画 + 切空间约 0.7~1.5s，
                // 旧版 5×200ms 经常不够，被吞后窗口留在原地继续倒计时。
                for attempt in 1..=10u32 {
                    std::thread::sleep(std::time::Duration::from_millis(300));
                    let w3 = w2.clone();
                    let label3 = label2.clone();
                    let _ = app2.run_on_main_thread(move || {
                        if w3.is_visible().unwrap_or(true) {
                            // 多次仍可见 = hide 被退全屏动画吞住：先退全屏再藏
                            if attempt >= 3 {
                                let _ = w3.set_fullscreen(false);
                            }
                            let _ = w3.hide();
                            klog(&format!("hide {label3} retry #{attempt}"));
                        } else if attempt == 1 {
                            // 已藏好：清理全屏态，供下一轮遮罩复用
                            let _ = w3.set_fullscreen(false);
                        }
                    });
                }
                let w3 = w2.clone();
                let label3 = label2.clone();
                let _ = app2.run_on_main_thread(move || {
                    if w3.is_visible().unwrap_or(false) {
                        klog(&format!("hide {label3} FAILED after 10 retries, still visible"));
                    }
                });
            });
            eprintln!("[keepmyeyes] hide {label}: immediate hide={r_hide:?}");
        }
    }
    eprintln!("[keepmyeyes] overlay hide dispatched on {n} window(s)");
    Ok(())
}

// ---- 悬浮轻提醒窗口：macOS 原生 NSPanel（贴顶 + 左右拖动 + 不抢焦点）----
// 窗口行为全在 platform/macos/FloatingPanel.m；这里只转发命令。其他平台暂无实现。

#[tauri::command]
fn show_floating_window() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    platform::floating::show();
    Ok(())
}

#[tauri::command]
fn hide_floating_window() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    platform::floating::hide();
    Ok(())
}

/// 提醒到达时展开浮窗并显示文案（浮窗开关关闭时前端不会调用）。
#[tauri::command]
fn pop_floating_window(title: String, detail: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    platform::floating::pop(&title, &detail);
    Ok(())
}

/// 设置浮窗机器人状态：0 待机 / 1 检测中 / 2 提醒 / 3 休息。
#[tauri::command]
fn set_floating_state(state: i32) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    platform::floating::set_state(state);
    Ok(())
}

/// 实时检测开关状态同步到浮窗（eye / eye.slash 切换图标）。其他平台无浮窗实现。
#[tauri::command]
fn set_floating_detect_enabled(enabled: bool) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    platform::floating::set_detect_enabled(enabled);
    Ok(())
}

/// 更新浮窗今日眨眼数（收起态右侧 + 展开态数据格）。
#[tauri::command]
fn set_floating_count(count: i32) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    platform::floating::set_count(count);
    Ok(())
}

/// 更新浮窗展开态今日休息数。
#[tauri::command]
fn set_floating_rest_count(count: i32) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    platform::floating::set_rest_count(count);
    Ok(())
}

/// 托盘倒计时文案（独立纯函数，避免状态借用混淆）
fn tray_text(state: &ScheduleState) -> String {
    if state.overlay_open {
        return "休息中…".into();
    }
    if let Some(p) = state.paused_until {
        if ScheduleState::now_ms() < p {
            return "提醒已暂停".into();
        }
    }
    match state.next_at {
        Some(t) => {
            let mins = t.saturating_sub(ScheduleState::now_ms()) / 60_000;
            if mins == 0 {
                "即将提醒".into()
            } else {
                format!("下次提醒 {mins} 分钟后")
            }
        }
        None => "提醒已暂停".into(),
    }
}

/// 托盘可变文案项句柄（MenuItem 可 Clone，setup 时存入，事件/节拍里直接更新）
struct TrayHandles {
    countdown: MenuItem<tauri::Wry>,
    pause: MenuItem<tauri::Wry>,
}

#[tauri::command]
fn set_reminder_interval(
    app: AppHandle,
    state: State<'_, Mutex<ScheduleState>>,
    minutes: u32,
) -> Result<(), String> {
    let mut s = state.lock().unwrap();
    s.interval_min = minutes.max(1);
    if !s.overlay_open {
        s.schedule_from_now();
    }
    emit_schedule(&app, &s);
    Ok(())
}

#[tauri::command]
fn overlay_done(
    app: AppHandle,
    state: State<'_, Mutex<ScheduleState>>,
    completed: bool,
) -> Result<(), String> {
    eprintln!("[keepmyeyes] overlay_done invoked, completed={}", completed);
    klog(&format!("overlay done, completed={completed}"));
    let mut s = state.lock().unwrap();
    // 幂等守卫：双屏各有一个遮罩窗口，都会调 overlay_done（2026-12-16 案例：
    // 一次休息 skip_count +2、重排两次）。第一轮处理完后后续调用直接忽略。
    if !s.overlay_open {
        return Ok(());
    }
    // hide 必须主线程执行（命令线程直接碰窗口会死锁——倒计时卡死/跳过无响应的根因）
    // 先广播 overlay-closed 再藏窗：非权威窗口（overlay-1+）没有自己的结束路径，
    // 收到此事件即淡出 UI——否则原生 hide 被退全屏动画吞掉时它会留在原地继续倒计时。
    let _ = app.emit("overlay-closed", ());
    dispatch_hide_overlay(&app);
    s.overlay_open = false;
    s.overlay_shown_at = None;
    s.overlay_confirmed = false;
    // 浮窗机器人离开「休息中」：由 Rust 权威复位到「检测中」。
    // 若实际未开检测，前端下一次状态同步会修正为「待机」。
    #[cfg(target_os = "macos")]
    platform::floating::set_state(1);
    // 连续跳过计数：完成休息清零，跳过 +1；emit 给主窗口和遮罩窗口做长按阈值判断。
    // 修复：此前无论完成/跳过都恒清零，桌面模式"连续跳过≥3需长按"永远不触发。
    s.skip_count = if completed { 0 } else { s.skip_count.saturating_add(1) };
    let skip_count = s.skip_count;
    s.schedule_from_now();
    emit_schedule(&app, &s);
    drop(s);
    let _ = app.emit("skip-changed", skip_count);
    Ok(())
}

/// 遮罩窗口挂载时拉取当前连续跳过计数（独立窗口 store 不共享，不能只靠事件）
#[tauri::command]
fn get_skip_count(state: State<'_, Mutex<ScheduleState>>) -> Result<u32, String> {
    Ok(state.lock().unwrap().skip_count)
}

/// 遮罩 webview 就绪握手：OverlayWindow 挂载后调用。
/// 看门狗据此区分「正常休息中」和「webview 白屏卡死」——后者超时自动回滚重排。
#[tauri::command]
fn overlay_ready(app: AppHandle, state: State<'_, Mutex<ScheduleState>>) -> Result<(), String> {
    let mut s = state.lock().unwrap();
    if s.overlay_open && !s.overlay_confirmed {
        s.overlay_confirmed = true;
        klog("overlay webview ready (handshake confirmed)");
        let _ = app.emit("overlay-ready", ());
    }
    Ok(())
}

/// 跳过本轮休息（预告期/浮窗/首页入口）：计一次连续跳过并立刻重排。
#[tauri::command]
fn skip_rest_once(
    app: AppHandle,
    state: State<'_, Mutex<ScheduleState>>,
) -> Result<(), String> {
    let mut s = state.lock().unwrap();
    if s.overlay_open {
        return Ok(()); // 遮罩已弹出，跳过走遮罩内流程
    }
    s.skip_count = s.skip_count.saturating_add(1);
    let skip_count = s.skip_count;
    s.schedule_from_now(); // 复位 approach_notified + 重排
    emit_schedule(&app, &s);
    drop(s);
    let _ = app.emit("skip-changed", skip_count);
    Ok(())
}

/// 延后本轮休息 N 分钟（预告期入口）：不计跳过，到新时间前仍会预告。
#[tauri::command]
fn postpone_rest(
    app: AppHandle,
    state: State<'_, Mutex<ScheduleState>>,
    minutes: u32,
) -> Result<(), String> {
    let mut s = state.lock().unwrap();
    let delta = minutes.max(1).min(60) as u64 * 60_000;
    s.next_at = Some(s.next_at.unwrap_or_else(ScheduleState::now_ms) + delta);
    s.approach_notified = false; // 新时间点前重新预告
    emit_schedule(&app, &s);
    Ok(())
}

/// 同步「休息预告」开关（前端设置页）。
#[tauri::command]
fn set_pre_notice(
    state: State<'_, Mutex<ScheduleState>>,
    enabled: bool,
) -> Result<(), String> {
    state.lock().unwrap().pre_notice_enabled = enabled;
    Ok(())
}

#[tauri::command]
fn pause_reminders(
    app: AppHandle,
    state: State<'_, Mutex<ScheduleState>>,
    minutes: u32,
) -> Result<(), String> {
    let mut s = state.lock().unwrap();
    s.paused_until = Some(ScheduleState::now_ms() + minutes as u64 * 60_000);
    s.next_at = None;
    emit_schedule(&app, &s);
    Ok(())
}

#[tauri::command]
fn resume_reminders(
    app: AppHandle,
    state: State<'_, Mutex<ScheduleState>>,
) -> Result<(), String> {
    let mut s = state.lock().unwrap();
    s.paused_until = None;
    s.schedule_from_now();
    emit_schedule(&app, &s);
    Ok(())
}

/// 遮罩弹出范围（all | primary）
#[tauri::command]
fn set_overlay_screens(
    state: State<'_, Mutex<ScheduleState>>,
    mode: String,
) -> Result<(), String> {
    let mut s = state.lock().unwrap();
    s.overlay_screens = if mode == "primary" { "primary".into() } else { "all".into() };
    Ok(())
}

/// 列出当前运行中的应用（小写、去重），供设置页白名单点选
#[tauri::command]
fn list_running_apps() -> Vec<String> {
    platform::list_running_apps()
}

/// 查询当前是否处于免打扰状态（供眨眼不足提醒等系统通知遵守同一规则）
#[tauri::command]
fn is_dnd_active(state: State<'_, Mutex<ScheduleState>>) -> Result<bool, String> {
    let s = state.lock().map_err(|e| e.to_string())?;
    if !s.dnd_enabled {
        return Ok(false);
    }
    let info = platform::query_dnd();
    Ok(info.fullscreen
        || info.mic_in_use
        || info.idle_seconds > 300
        || (!info.foreground_app.is_empty()
            && s.whitelist
                .iter()
                .any(|w| info.foreground_app.contains(w.as_str()))))
}

/// 智能免打扰开关 + 前台应用白名单
#[tauri::command]
fn set_dnd_config(
    state: State<'_, Mutex<ScheduleState>>,
    enabled: bool,
    whitelist: Vec<String>,
) -> Result<(), String> {
    let mut s = state.lock().unwrap();
    s.dnd_enabled = enabled;
    s.whitelist = whitelist.into_iter().map(|w| w.to_lowercase()).collect();
    Ok(())
}

/// 设置页「休息提醒」总开关（桌面模式同步到 Rust 权威状态）
#[tauri::command]
fn set_reminders_enabled(
    app: AppHandle,
    state: State<'_, Mutex<ScheduleState>>,
    enabled: bool,
) -> Result<(), String> {
    let mut s = state.lock().unwrap();
    if enabled {
        s.paused_until = None;
        s.schedule_from_now();
    } else {
        s.paused_until = Some(u64::MAX);
        s.next_at = None;
    }
    emit_schedule(&app, &s);
    Ok(())
}

#[tauri::command]
fn trigger_rest_now(
    app: AppHandle,
    state: State<'_, Mutex<ScheduleState>>,
) -> Result<(), String> {
    let mut s = state.lock().unwrap();
    if s.overlay_open {
        return Ok(());
    }
    s.overlay_open = true;
    s.overlay_shown_at = Some(ScheduleState::now_ms());
    s.overlay_confirmed = false;
    s.next_at = None;
    drop(s);
    klog("rest now triggered, showing overlay");
    #[cfg(target_os = "macos")]
    platform::floating::set_state(3);
    // 命令可能在主线程（托盘）或异步线程（前端 invoke）——统一主线程派发，不等待
    dispatch_show_overlay(&app);
    Ok(())
}

#[tauri::command]
fn get_schedule_state(state: State<'_, Mutex<ScheduleState>>) -> SchedulePayload {
    let s = state.lock().unwrap();
    SchedulePayload {
        interval_min: s.interval_min,
        next_at: s.next_at,
        paused_until: s.paused_until,
    }
}

pub fn run() {
    tauri::Builder::default()
        // 单实例保护必须最先注册：二次启动时把已有实例的主窗口带回前台，
        // 杜绝多实例并存导致的浮窗/遮罩/排程混乱。
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.unminimize();
                let _ = win.set_focus();
            }
        }))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_notification::init())
        // 自动更新：端点/公钥在 tauri.conf.json 的 plugins.updater；
        // process 提供 relaunch（安装完成后重启进新版）。
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .on_window_event(|window, event| {
            // 关窗只隐藏、App 驻留托盘：常驻提醒工具点红色 × 不应整个退出。
            // 遮罩窗口更不能被关掉——overlay_open 状态只能经 overlay_done 复位。
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .manage(Mutex::new(ScheduleState::new()))
        .invoke_handler(tauri::generate_handler![
            set_reminder_interval,
            overlay_done,
            overlay_ready,
            get_skip_count,
            pause_reminders,
            resume_reminders,
            set_reminders_enabled,
            skip_rest_once,
            postpone_rest,
            set_pre_notice,
            set_overlay_screens,
            set_dnd_config,
            is_dnd_active,
            list_running_apps,
            trigger_rest_now,
            get_schedule_state,
            show_floating_window,
            hide_floating_window,
            set_floating_detect_enabled,
            pop_floating_window,
            set_floating_state,
            set_floating_count,
            set_floating_rest_count
        ])
        .setup(|app| {
            klog("app starting up");
            // macOS：初始化原生浮窗 FFI（注册按钮回调 + 保存 AppHandle）
            #[cfg(target_os = "macos")]
            platform::floating::init(app.handle().clone());

            // 托盘：倒计时（只读项）+ 立即休息 + 暂停/恢复 + 退出
            let countdown = MenuItem::with_id(app, "countdown", "下次提醒中", false, None::<&str>)?;
            let rest_now = MenuItem::with_id(app, "rest-now", "立即休息", true, None::<&str>)?;
            let pause = MenuItem::with_id(app, "pause", "暂停 1 小时", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&countdown, &rest_now, &pause, &quit])?;
            app.manage(TrayHandles {
                countdown: countdown.clone(),
                pause: pause.clone(),
            });

            TrayIconBuilder::with_id("main-tray")
                .icon(app.default_window_icon().unwrap().clone())
                .menu(&menu)
                .show_menu_on_left_click(true)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "rest-now" => {
                        let state: State<Mutex<ScheduleState>> = app.state();
                        let _ = trigger_rest_now(app.clone(), state);
                    }
                    "pause" => {
                        let state: State<Mutex<ScheduleState>> = app.state();
                        let now_paused;
                        {
                            let mut s = state.lock().unwrap();
                            if s.paused_until.is_some() {
                                s.paused_until = None;
                                s.schedule_from_now();
                                now_paused = false;
                            } else {
                                s.paused_until = Some(ScheduleState::now_ms() + 3_600_000);
                                s.next_at = None;
                                now_paused = true;
                            }
                            emit_schedule(app, &s);
                        }
                        let text = if now_paused { "恢复提醒" } else { "暂停 1 小时" };
                        let handles = app.state::<TrayHandles>();
                        let _ = handles.pause.set_text(text);
                    }
                    "quit" => {
                        app.exit(0);
                    }
                    _ => {}
                })
                .build(app)?;

            // 1s 节拍：到点弹遮罩 + 托盘文案分钟级刷新 + 暂停到期自动恢复
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let mut last_tray_text = String::new();
                let mut tick_count: u64 = 0;
                loop {
                    tokio::time::sleep(Duration::from_secs(1)).await;
                    // 浮窗提醒态到期回落（panel-core 纯函数语义，独立于排程锁）
                    #[cfg(target_os = "macos")]
                    platform::floating::alert_tick();
                    let state: State<Mutex<ScheduleState>> = handle.state();
                    let mut s = state.lock().unwrap();
                    tick_count += 1;

                    // 诊断日志：每 5 秒打印一次调度状态（排程不弹遮罩时用于定位）
                    if tick_count % 5 == 0 {
                        eprintln!(
                            "[kme:tick] next_at={:?} paused={:?} overlay_open={} interval={}min pre_notice={}",
                            s.next_at, s.paused_until, s.overlay_open, s.interval_min, s.pre_notice_enabled
                        );
                    }

                    if let Some(p) = s.paused_until {
                        if ScheduleState::now_ms() >= p {
                            s.paused_until = None;
                            s.schedule_from_now();
                            emit_schedule(&handle, &s);
                        }
                    }

                    // 休息预告：到点前 30s 提醒一次（emit + 浮窗 pop），
                    // 给用户跳过/延后的窗口；到点仍按原计划弹遮罩（护眼底线）。
                    if s.pre_notice_enabled && !s.overlay_open && s.paused_until.is_none() {
                        if let Some(t) = s.next_at {
                            let now = ScheduleState::now_ms();
                            if !s.approach_notified && t > now && t - now <= 30_000 {
                                s.approach_notified = true;
                                klog(&format!("rest approaching, due in {}ms", t - now));
                                let _ = handle.emit(
                                    "rest-approaching",
                                    serde_json::json!({ "next_at": t }),
                                );
                                #[cfg(target_os = "macos")]
                                platform::floating::pop_with_state(
                                    "快到休息时间了",
                                    "稍后开始 20 秒远眺；正在忙可以跳过这次",
                                    4, // 休息预告：该休息了（不是该眨眼了）
                                );
                            }
                        }
                    }

                    // 托盘文案先在锁内算好，释放锁后再做到点处理
                    // （tick_due_phase 内部要重新拿锁——std Mutex 不可重入，
                    //   持锁调用它会自我死锁，2026-12-15 案例已验证）
                    let text = tray_text(&s);
                    drop(s);

                    // 到点处理（内部自管理锁：平台查询不持锁，防死锁）
                    tick_due_phase(&handle);

                    if text != last_tray_text {
                        let handles = handle.state::<TrayHandles>();
                        let _ = handles.countdown.set_text(&text);
                        last_tray_text = text;
                    }
                }
            });

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
