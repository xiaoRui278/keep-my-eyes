use std::sync::{Mutex, OnceLock};
use std::time::Duration;

mod platform;

use panel_core::hook::{self, Effect, HookEvent, ScheduleCore};
use panel_core::PanelStatus;
use serde::Serialize;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Listener, Manager, State};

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
    let ts = ScheduleCore::now_ms();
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

// ---- HookIntake：单一事件入口（CodeIsland 借鉴，panel-core::hook 纯函数驱动）----
//
// 此前 ScheduleState 的变更散落在 13 个 tauri command + 托盘菜单 + tick 看门狗，
// 每处自带一套锁内改状态的 ad-hoc 逻辑（托盘暂停甚至完整复制了一份
// pause/resume 实现）——「跳过双计」「休息双计」的共同根因就是多入口各写各的
// 守卫。现在：
//
//   外部世界（命令/托盘/浮窗按钮/tick/平台查询结果）
//     └→ HookEvent（唯一语言）
//         └→ intake()：锁内调 panel_core::hook::apply() 拿 Effect 列表
//             └→ 锁外执行 Effect（emit / 建窗 / FFI / 日志）
//                 └→ 平台查询结果再以 DndResolved 事件回到 intake()（回路）
//
// 决策与守卫只存在于 apply() 一处，且为纯函数、28 项单测覆盖。

#[derive(Serialize, Clone)]
struct SchedulePayload {
    interval_min: u32,
    next_at: Option<u64>,
    paused_until: Option<u64>,
}

/// deadline 定时器的重排通知：任何事件处理完后 poke 一次，定时器立刻
/// 重算下一截止时刻（sleep 不可被事件改写，只能唤醒重算；notify_one
/// 在无等待者时会存票，事件先于入睡到达也不会丢）。
static DEADLINE_NOTIFY: OnceLock<tokio::sync::Notify> = OnceLock::new();

fn poke_deadline_timer() {
    if let Some(n) = DEADLINE_NOTIFY.get() {
        n.notify_one();
    }
}

/// 单一入口：锁内决策（纯函数），锁外执行副作用。
/// 锁纪律沿用旧 tick_due_phase 的教训（2026-12-15 案例：tick 持锁调平台查询
/// 被卡死 → 状态锁永久占用）：apply() 只碰纯数据，绝不持锁等平台。
fn intake(app: &AppHandle, event: HookEvent) {
    let now = ScheduleCore::now_ms();
    let state: State<Mutex<ScheduleCore>> = app.state();
    let mut effects;
    // 锁内快照 Effect 执行所需的负载（锁外 emit / 查询用）
    let mut sched: Option<(u32, Option<u64>, Option<u64>)> = None;
    let mut dnd_snap: Option<(bool, Vec<String>)> = None;
    {
        let mut core = state.lock().unwrap();
        effects = hook::apply(&mut core, event, now);
        if effects.iter().any(|e| matches!(e, Effect::EmitSchedule)) {
            sched = Some((core.interval_min, core.next_at, core.paused_until));
        }
        if effects.iter().any(|e| matches!(e, Effect::QueryDnd)) {
            dnd_snap = Some((core.dnd_enabled, core.whitelist.clone()));
        }
    }
    for effect in effects.drain(..) {
        exec_effect(app, effect, &sched, &dnd_snap);
    }
    // 状态可能已变：唤醒 deadline 定时器重算下一截止时刻
    poke_deadline_timer();
}

fn exec_effect(
    app: &AppHandle,
    effect: Effect,
    sched: &Option<(u32, Option<u64>, Option<u64>)>,
    dnd_snap: &Option<(bool, Vec<String>)>,
) {
    match effect {
        Effect::EmitSchedule => {
            if let Some((interval_min, next_at, paused_until)) = sched {
                let _ = app.emit(
                    "schedule-changed",
                    SchedulePayload {
                        interval_min: *interval_min,
                        next_at: *next_at,
                        paused_until: *paused_until,
                    },
                );
            }
        }
        Effect::EmitSkipChanged(n) => {
            let _ = app.emit("skip-changed", n);
        }
        Effect::EmitRestApproaching { next_at } => {
            let _ = app.emit(
                "rest-approaching",
                serde_json::json!({ "next_at": next_at }),
            );
        }
        Effect::EmitDndSuppressed { reason, app: fg_app } => {
            klog(&format!("dnd suppressed this round: reason={reason} app={fg_app}"));
            let _ = app.emit(
                "dnd-suppressed",
                serde_json::json!({
                    "timestamp": ScheduleCore::now_ms(),
                    "reason": reason,
                    "app": fg_app,
                }),
            );
        }
        Effect::EmitOverlayClosed => {
            let _ = app.emit("overlay-closed", ());
        }
        Effect::EmitOverlayReady => {
            let _ = app.emit("overlay-ready", ());
        }
        Effect::ShowOverlay => dispatch_show_overlay(app),
        Effect::HideOverlay => dispatch_hide_overlay(app),
        Effect::QueryDnd => query_dnd_and_resolve(app, dnd_snap.clone()),
        Effect::PanelSetState(s) => {
            #[cfg(target_os = "macos")]
            platform::floating::set_state(s.as_i32());
            #[cfg(not(target_os = "macos"))]
            drop(s);
        }
        Effect::PanelPopRestApproach => {
            #[cfg(target_os = "macos")]
            {
                platform::floating::pop_with_state(
                    "快到休息时间了",
                    "稍后开始 20 秒远眺；正在忙可以跳过这次",
                    PanelStatus::RestApproaching.as_i32(),
                );
                // 顶部卡片展开对专注屏幕内容的用户不够显眼：
                // 机器人抓绳垂到屏幕内容区（纯视觉，点击穿透），8 秒后爬回
                platform::floating::robot_descend(
                    8.0,
                    PanelStatus::RestApproaching.as_i32(),
                    "该休息啦！",
                    "20 秒远眺 · 正在忙可跳过",
                );
            }
        }
        Effect::Log(msg) => klog(&msg),
    }
}

/// 免打扰平台查询（CoreAudio / CGWindowList 等平台调用，偶发长时间阻塞）。
/// 线程 + 2s 超时兜底：超时按「不抑制」处理——宁可多提醒一次，不可整个调度冻结。
/// 结果以 HookEvent::DndResolved 再次进入 intake()，与 CodeIsland 的
/// hook→intake 回路同构。
fn query_dnd_and_resolve(app: &AppHandle, snap: Option<(bool, Vec<String>)>) {
    let Some((dnd_enabled, whitelist)) = snap else { return };
    let mut suppress = None;
    let mut fg_app = String::new();
    if dnd_enabled {
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = tx.send(platform::query_dnd());
        });
        if let Ok(info) = rx.recv_timeout(Duration::from_secs(2)) {
            fg_app = info.foreground_app;
            suppress = hook::classify_suppression(
                info.fullscreen,
                info.mic_in_use,
                info.idle_seconds,
                &fg_app,
                &whitelist,
            );
        } else {
            klog("query_dnd timed out (2s), treating as no-suppression");
        }
    }
    intake(app, HookEvent::DndResolved { app: fg_app, suppress });
}

/// 排程截止时刻 + 浮窗提醒回落时刻合并后的下一唤醒点。
/// 浮窗 6s 提醒回落不能被托盘刷新上限等拖延，故精确并入同一计划。
fn merged_deadline(core: &ScheduleCore, now: u64) -> Option<u64> {
    let dl = hook::next_deadline(core, now);
    #[cfg(target_os = "macos")]
    return match platform::floating::next_alert_deadline() {
        Some(t) => Some(dl.map_or(t, |d: u64| d.min(t))),
        None => dl,
    };
    #[cfg(not(target_os = "macos"))]
    dl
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
        // 盖住全屏应用的关键：screenSaver 层级 + fullScreenAuxiliary 跨 Space。
        // Tauri 的 set_always_on_top 只有 floating 级别，被全屏应用盖住；
        // 窗口复用路径也要调（macOS 系统更新/显示器重配可能重置窗口属性）。
        #[cfg(target_os = "macos")]
        if let Ok(ptr) = win.ns_window() {
            platform::floating::set_aux_window(ptr as usize);
        }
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
/// 窗口创建/显示一律主线程执行；乐观置位已由 HookEvent::TriggerRestNow /
/// DndResolved 流程完成，失败以 ShowOverlayFailed 事件回流 intake 回滚。
fn dispatch_show_overlay(handle: &AppHandle) {
    let h = handle.clone();
    let _ = handle.run_on_main_thread(move || {
        // 遮罩弹出瞬间收回垂降机器人（用户可能已点「立即休息」），避免挂在遮罩上
        #[cfg(target_os = "macos")]
        platform::floating::robot_cancel();
        if let Err(e) = show_overlay(&h) {
            klog(&format!("show_overlay FAILED: {e}"));
            intake(&h, HookEvent::ShowOverlayFailed);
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
    let primary_only = {
        let core = app.state::<Mutex<ScheduleCore>>();
        let guard = core.lock().unwrap();
        let v = guard.overlay_primary_only;
        drop(guard);
        v
    };
    let targets: Vec<tauri::Monitor> = if primary_only {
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
        let _ = win.show();
        // 注意：不要调 set_always_on_top——它把层级重置回 floating(3)，
        // 会覆盖 sync_overlay_windows 里 kme_aux_window 设的 screenSaver 层级。
        // fullScreenAuxiliary 下 set_fullscreen 不再另开全屏 Space，
        // 而是在当前 Space 内覆盖整屏（用户全屏看视频时遮罩照样能盖上来）。
        let _ = win.set_fullscreen(true);
    }
    if let Some(w) = wins.first() {
        let _ = w.set_focus();
    }
    // 广播遮罩周期开始：遮罩窗口复用（不销毁重建），各窗口监听此事件
    // 重置 UI 与倒计时起点（双屏对齐），否则第二轮遮罩是白屏/已过期状态。
    let _ = app.emit(
        "overlay-shown",
        serde_json::json!({ "start_at": ScheduleCore::now_ms() }),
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

// ---- 排程命令：全部是 HookEvent 的薄翻译，决策在 panel_core::hook::apply ----

#[tauri::command]
fn set_reminder_interval(app: AppHandle, minutes: u32) -> Result<(), String> {
    intake(&app, HookEvent::IntervalChanged(minutes));
    Ok(())
}

#[tauri::command]
fn overlay_done(app: AppHandle, completed: bool) -> Result<(), String> {
    eprintln!("[keepmyeyes] overlay_done invoked, completed={}", completed);
    klog(&format!("overlay done, completed={completed}"));
    intake(&app, HookEvent::OverlayDone { completed });
    Ok(())
}

/// 遮罩窗口挂载时拉取当前连续跳过计数（独立窗口 store 不共享，不能只靠事件）
#[tauri::command]
fn get_skip_count(state: State<'_, Mutex<ScheduleCore>>) -> Result<u32, String> {
    Ok(state.lock().unwrap().skip_count)
}

/// 遮罩 webview 就绪握手：OverlayWindow 挂载后调用。
/// 看门狗据此区分「正常休息中」和「webview 白屏卡死」——后者超时自动回滚重排。
#[tauri::command]
fn overlay_ready(app: AppHandle) -> Result<(), String> {
    intake(&app, HookEvent::OverlayReady);
    Ok(())
}

/// 跳过本轮休息（预告期/浮窗/首页入口）：计一次连续跳过并立刻重排。
#[tauri::command]
fn skip_rest_once(app: AppHandle) -> Result<(), String> {
    intake(&app, HookEvent::SkipRest);
    Ok(())
}

/// 延后本轮休息 N 分钟（预告期入口）：不计跳过，到新时间前仍会预告。
#[tauri::command]
fn postpone_rest(app: AppHandle, minutes: u32) -> Result<(), String> {
    intake(&app, HookEvent::PostponeRest(minutes));
    Ok(())
}

/// 同步「休息预告」开关（前端设置页）。
#[tauri::command]
fn set_pre_notice(app: AppHandle, enabled: bool) -> Result<(), String> {
    intake(&app, HookEvent::SetPreNotice(enabled));
    Ok(())
}

#[tauri::command]
fn pause_reminders(app: AppHandle, minutes: u32) -> Result<(), String> {
    intake(&app, HookEvent::Pause(minutes));
    Ok(())
}

#[tauri::command]
fn resume_reminders(app: AppHandle) -> Result<(), String> {
    intake(&app, HookEvent::Resume);
    Ok(())
}

/// 遮罩弹出范围（all | primary）
#[tauri::command]
fn set_overlay_screens(app: AppHandle, mode: String) -> Result<(), String> {
    intake(&app, HookEvent::SetOverlayScreens { primary_only: mode == "primary" });
    Ok(())
}

/// 列出当前运行中的应用（小写、去重），供设置页白名单点选
#[tauri::command]
fn list_running_apps() -> Vec<String> {
    platform::list_running_apps()
}

/// 查询当前是否处于免打扰状态（供眨眼不足提醒等系统通知遵守同一规则）。
/// 只读查询，不走 intake（不改变状态）。
#[tauri::command]
fn is_dnd_active(state: State<'_, Mutex<ScheduleCore>>) -> Result<bool, String> {
    let core = state.lock().map_err(|e| e.to_string())?;
    if !core.dnd_enabled {
        return Ok(false);
    }
    let info = platform::query_dnd();
    Ok(hook::classify_suppression(
        info.fullscreen,
        info.mic_in_use,
        info.idle_seconds,
        &info.foreground_app,
        &core.whitelist,
    )
    .is_some())
}

/// 智能免打扰开关 + 前台应用白名单
#[tauri::command]
fn set_dnd_config(
    app: AppHandle,
    enabled: bool,
    whitelist: Vec<String>,
) -> Result<(), String> {
    intake(&app, HookEvent::SetDndConfig { enabled, whitelist });
    Ok(())
}

/// 设置页「休息提醒」总开关（桌面模式同步到 Rust 权威状态）
#[tauri::command]
fn set_reminders_enabled(app: AppHandle, enabled: bool) -> Result<(), String> {
    intake(&app, HookEvent::SetRemindersEnabled(enabled));
    Ok(())
}

#[tauri::command]
fn trigger_rest_now(app: AppHandle) -> Result<(), String> {
    intake(&app, HookEvent::TriggerRestNow);
    Ok(())
}

#[tauri::command]
fn get_schedule_state(state: State<'_, Mutex<ScheduleCore>>) -> SchedulePayload {
    let core = state.lock().unwrap();
    SchedulePayload {
        interval_min: core.interval_min,
        next_at: core.next_at,
        paused_until: core.paused_until,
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
        .manage(Mutex::new(ScheduleCore::default()))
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

            // 浮窗「立即休息」「跳过」按钮：Rust 侧直接进 HookIntake 单一入口。
            // 此前经前端绕行（Rust emit → 前端监听 → invoke 命令），
            // 链路长且两条入口并存有双计风险；现在原生回调一步到位。
            #[cfg(target_os = "macos")]
            {
                let h = app.handle().clone();
                app.listen("floating-rest-now", move |_e| {
                    intake(&h, HookEvent::TriggerRestNow);
                });
                let h = app.handle().clone();
                app.listen("floating-skip", move |_e| {
                    intake(&h, HookEvent::SkipRest);
                });
            }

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
                    "rest-now" => intake(app, HookEvent::TriggerRestNow),
                    "pause" => {
                        // 托盘是切换语义：当前暂停中 → 恢复；否则暂停 1 小时。
                        // 决策（暂停与否）仍走 HookIntake，不再自带一份实现。
                        let state: State<Mutex<ScheduleCore>> = app.state();
                        let paused_now = state.lock().unwrap().paused_until.is_some();
                        intake(
                            app,
                            if paused_now { HookEvent::Resume } else { HookEvent::Pause(60) },
                        );
                        let text = if paused_now { "暂停 1 小时" } else { "恢复提醒" };
                        let handles = app.state::<TrayHandles>();
                        let _ = handles.pause.set_text(text);
                    }
                    "quit" => {
                        app.exit(0);
                    }
                    _ => {}
                })
                .build(app)?;

            // deadline 单定时器（2026-12-16 CodeIsland 借鉴第 3 项）：
            // 取代旧 1s 轮询。唤醒计划由 panel-core::hook::next_deadline 纯函数
            // 给出（看门狗边界/预告点/到点/暂停到期/托盘刷新上限/浮窗提醒回落），
            // 睡到最近截止精确醒来发 Deadline 事件进 intake；任何事件改变状态
            // 后 intake 会 notify 唤醒重算——倒计时期从每秒 60 次唤醒降到每
            // 30s 一次，完全空闲（停用+无遮罩+无提醒）时零轮询挂起。
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let notify = DEADLINE_NOTIFY.get_or_init(tokio::sync::Notify::new);
                let mut last_tray_text = String::new();
                loop {
                    // 浮窗提醒态到期回落（panel-core 纯函数语义；提前醒来调用无害）
                    #[cfg(target_os = "macos")]
                    platform::floating::alert_tick();

                    // 锁内快照：托盘文案 + 下一唤醒点
                    let (deadline, text) = {
                        let state: State<Mutex<ScheduleCore>> = handle.state();
                        let core = state.lock().unwrap();
                        let now = ScheduleCore::now_ms();
                        (merged_deadline(&core, now), hook::tray_text(&core, now))
                    };

                    if text != last_tray_text {
                        let handles = handle.state::<TrayHandles>();
                        let _ = handles.countdown.set_text(&text);
                        last_tray_text = text;
                    }

                    let Some(dl) = deadline else {
                        // 完全空闲：挂起，状态一变即被 intake 的 poke 唤醒
                        notify.notified().await;
                        continue;
                    };

                    let wait_ms = dl.saturating_sub(ScheduleCore::now_ms());
                    // 先注册通知兴趣再入睡：防错过「快照之后、入睡之前」到达的事件
                    let mut notified = std::pin::pin!(notify.notified());
                    notified.as_mut().enable();
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_millis(wait_ms)) => {
                            // 截止到达：判定（暂停到期/看门狗/预告/到点）在
                            // apply() 一处，事件照常走 HookIntake
                            eprintln!("[kme:deadline] reached {dl} after {wait_ms}ms");
                            intake(&handle, HookEvent::Deadline);
                        }
                        _ = notified.as_mut() => {
                            // 状态被外部事件修改（间隔/暂停/跳过/遮罩结束…）：重算唤醒计划
                        }
                    }
                }
            });

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

/// 托盘可变文案项句柄（MenuItem 可 Clone，setup 时存入，事件/节拍里直接更新）
struct TrayHandles {
    countdown: MenuItem<tauri::Wry>,
    pause: MenuItem<tauri::Wry>,
}
