//! HookIntake：排程状态的单一事件入口（CodeIsland 源码研究借鉴第 2 项，
//! 2026-12-16）。
//!
//! CodeIsland 的核心纪律：hook/按钮/定时器等一切入站事件先经过统一的
//! intake 归一化，再由状态机决策——外部世界只产生「事件」，不直接改状态。
//!
//! 本模块落地同一纪律：`ScheduleCore` 是纯数据状态，`HookEvent` 是所有
//! 入站事件（前端命令、托盘、浮窗按钮、deadline 定时器、免打扰查询结果）的唯一
//! 语言，`apply()` 是唯一的决策点，副作用以 `Effect` 列表返回、由运行时
//! 在锁外执行。
//!
//! 此前 `ScheduleState` 的变更散落在 13 个 tauri command + 托盘菜单 +
//! tick 看门狗，每处自带一套锁内改状态的 ad-hoc 逻辑——托盘暂停菜单
//! 甚至完整复制了一份 pause/resume 实现。「跳过双计」「休息双计」这类
//! bug 的共同根因就是多入口各写各的守卫。现在守卫只存在于 `apply()`
//! 一处，纯函数可单测覆盖。
//!
//! 驱动模型为 deadline 单定时器（借鉴第 3 项）：`next_deadline()` 纯函数
//! 给出下一次必须醒来的时刻，定时器睡到那一刻发 `HookEvent::Deadline`，
//! 状态被任何事件修改时由运行时 notify 立即重算——取代 1s 轮询。
//!
//! 运行时契约（lib.rs::intake）：
//! - 锁内：`apply(&mut core, event, now)` → 拿到 `Vec<Effect>`；
//! - 锁外：按 Effect 执行 emit / 建窗 / 平台查询 / FFI / 日志；
//! - 平台查询结果以 `HookEvent::DndResolved` **再次进入同一入口**，
//!   与 CodeIsland 的 hook→intake 回路同构；
//! - 每次 intake 后 notify 定时器（状态可能已变，需重算唤醒计划）。

use std::time::{SystemTime, UNIX_EPOCH};

use crate::PanelStatus;

/// 智能免打扰的抑制原因（来自平台查询，编码为事件负载）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SuppressionReason {
    /// 前台应用有全屏窗口
    Fullscreen,
    /// 麦克风被其他应用占用
    Mic,
    /// 用户离开超过 5 分钟
    Idle,
    /// 前台应用命中白名单
    Whitelist,
}

impl SuppressionReason {
    pub fn as_str(self) -> &'static str {
        match self {
            SuppressionReason::Fullscreen => "fullscreen",
            SuppressionReason::Mic => "mic",
            SuppressionReason::Idle => "idle",
            SuppressionReason::Whitelist => "whitelist",
        }
    }
}

/// 排程核心状态：纯数据，无 Tauri/平台类型，可任意构造做单测。
///
/// 迁移自 lib.rs 的 `ScheduleState`，字段语义保持一一对应；
/// 新增 `dnd_in_flight`（免打扰查询在途标记，见 Tick 的处理）。
#[derive(Debug, Clone)]
pub struct ScheduleCore {
    pub interval_min: u32,
    pub next_at: Option<u64>,
    pub paused_until: Option<u64>,
    pub overlay_open: bool,
    /// 遮罩弹出范围：false = 每块屏，true = 仅主屏
    pub overlay_primary_only: bool,
    /// 智能免打扰总开关
    pub dnd_enabled: bool,
    /// 前台应用白名单（lowercase 子串匹配）
    pub whitelist: Vec<String>,
    /// 本轮提醒是否已被免打扰推迟过（防抑制记录刷屏）
    pub postponed_once: bool,
    /// 连续跳过计数（权威；完成休息清零、跳过 +1）
    pub skip_count: u32,
    /// 休息预告：到点前 30s 提前提醒
    pub pre_notice_enabled: bool,
    /// 本轮周期是否已发过预告（每次重排后复位）
    pub approach_notified: bool,
    /// 遮罩乐观置位的时间戳：看门狗据此检测 webview 卡死
    pub overlay_shown_at: Option<u64>,
    /// 遮罩 webview 是否已确认就绪（overlay_ready 握手置位）
    pub overlay_confirmed: bool,
    /// 免打扰平台查询在途：期间 Tick 不得重复派发查询
    pub dnd_in_flight: bool,
}

impl Default for ScheduleCore {
    fn default() -> Self {
        Self {
            interval_min: 20,
            next_at: None,
            paused_until: None,
            overlay_open: false,
            overlay_primary_only: false,
            dnd_enabled: true,
            // 白名单完全由用户在设置页配置（前端持久化后同步），不写死
            whitelist: Vec::new(),
            postponed_once: false,
            skip_count: 0,
            pre_notice_enabled: true,
            approach_notified: false,
            overlay_shown_at: None,
            overlay_confirmed: false,
            dnd_in_flight: false,
        }
    }
}

impl ScheduleCore {
    pub fn now_ms() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64
    }

    /// 以 now 为基准重排下一轮，并复位本轮的一次性标记。
    fn schedule_from_now(&mut self, now: u64) {
        self.next_at = Some(now + self.interval_min as u64 * 60_000);
        self.postponed_once = false;
        self.approach_notified = false;
    }

    /// 清空遮罩乐观置位的三个标记（看门狗回滚 / 遮罩结束共用）。
    fn clear_overlay(&mut self) {
        self.overlay_open = false;
        self.overlay_shown_at = None;
        self.overlay_confirmed = false;
    }
}

/// 入站事件：外部世界与排程状态机对话的唯一语言。
#[derive(Debug, Clone)]
pub enum HookEvent {
    /// deadline 单定时器唤醒：到点判定（暂停到期/看门狗/休息预告/弹遮罩）
    /// 全在这一个事件里。定时器由 next_deadline() 的唤醒计划驱动，
    /// 状态被任何事件修改时通过 notify 立即重算——不再 1s 轮询。
    Deadline,
    /// 免打扰平台查询结果回流（再次进入 intake 的回路事件）
    DndResolved {
        /// 前台应用名（emit dnd-suppressed 负载用）
        app: String,
        /// Some = 被抑制；None = 不抑制，到点弹遮罩
        suppress: Option<SuppressionReason>,
    },
    /// 设置页修改提醒间隔（分钟）
    IntervalChanged(u32),
    /// 遮罩结束（完成休息 completed=true / 跳过 completed=false）。
    /// 幂等：双屏都会上报，第一轮之后的一切调用被守卫吞掉。
    OverlayDone { completed: bool },
    /// 遮罩 webview 就绪握手（看门狗据此区分正常与卡死）
    OverlayReady,
    /// 跳过本轮休息（预告期/浮窗/首页入口；遮罩进行中无效）
    SkipRest,
    /// 延后本轮休息 N 分钟（不计跳过）
    PostponeRest(u32),
    /// 暂停提醒 N 分钟
    Pause(u32),
    /// 恢复提醒（设置页恢复 / 托盘菜单 / 开启总开关共用）
    Resume,
    /// 设置页「休息提醒」总开关。false = 无限期停用
    /// （paused_until = u64::MAX，暂停到期逻辑永远不会触发）
    SetRemindersEnabled(bool),
    /// 立即休息（首页入口 / 托盘 / 浮窗按钮）
    TriggerRestNow,
    /// 遮罩建窗失败（运行时回报）：回滚乐观置位并 1 分钟后重试。
    /// 若不回滚，overlay_open 永远为 true——「再也不弹遮罩」的卡死根因。
    ShowOverlayFailed,
    /// 同步「休息预告」开关
    SetPreNotice(bool),
    /// 同步遮罩弹出范围
    SetOverlayScreens { primary_only: bool },
    /// 智能免打扰开关 + 前台应用白名单
    SetDndConfig { enabled: bool, whitelist: Vec<String> },
}

/// apply 返回的副作用。运行时在锁外执行；纯函数只「声明」不动手。
#[derive(Debug, Clone, PartialEq)]
pub enum Effect {
    /// 前端同步排程（interval_min/next_at/paused_until 快照由运行时在锁内取）
    EmitSchedule,
    /// 连续跳过计数变化（主窗口 + 遮罩窗口长按阈值判断）
    EmitSkipChanged(u32),
    /// 休息预告（到点前 30s 一次）
    EmitRestApproaching { next_at: u64 },
    /// 免打扰抑制记录（同一轮只发一次）
    EmitDndSuppressed { reason: &'static str, app: String },
    /// 遮罩周期结束广播（非权威窗口收到即淡出，防 hide 被动画吞后残留）
    EmitOverlayClosed,
    /// 遮罩 webview 就绪确认广播
    EmitOverlayReady,
    /// 主线程建窗/显示遮罩（乐观置位已由 apply 完成）
    ShowOverlay,
    /// 主线程隐藏所有遮罩窗口
    HideOverlay,
    /// 发起免打扰平台查询（结果以 HookEvent::DndResolved 回流）
    QueryDnd,
    /// 浮窗机器人状态推送（panel-core 语义，FFI 在锁外）
    PanelSetState(PanelStatus),
    /// 浮窗展开 + 休息预告文案（标题/详情文案是渲染细节，运行时持有）
    PanelPopRestApproach,
    /// 关键事件落盘日志
    Log(String),
}

/// 平台查询结果的抑制分类（纯函数，供运行时翻译 DndInfo）。
///
/// 优先级与旧 tick_due_phase 一致：fullscreen > mic > idle > whitelist。
/// 前台应用名为空时不做白名单匹配。
pub fn classify_suppression(
    fullscreen: bool,
    mic_in_use: bool,
    idle_seconds: u64,
    fg_app: &str,
    whitelist: &[String],
) -> Option<SuppressionReason> {
    if fullscreen {
        Some(SuppressionReason::Fullscreen)
    } else if mic_in_use {
        Some(SuppressionReason::Mic)
    } else if idle_seconds > 300 {
        Some(SuppressionReason::Idle)
    } else if !fg_app.is_empty() && whitelist.iter().any(|w| fg_app.contains(w.as_str())) {
        Some(SuppressionReason::Whitelist)
    } else {
        None
    }
}

/// 托盘倒计时文案（纯函数，运行时每秒算一次并按变化刷新）。
pub fn tray_text(core: &ScheduleCore, now: u64) -> String {
    if core.overlay_open {
        return "休息中…".into();
    }
    if let Some(p) = core.paused_until {
        if now < p {
            return "提醒已暂停".into();
        }
    }
    match core.next_at {
        Some(t) => {
            let mins = t.saturating_sub(now) / 60_000;
            if mins == 0 {
                "即将提醒".into()
            } else {
                format!("下次提醒 {mins} 分钟后")
            }
        }
        None => "提醒已暂停".into(),
    }
}

/// deadline 单定时器的唤醒计划（纯函数）：给定状态与当前时刻，
/// 算出下一次「必须醒来」的时刻。
///
/// 此前是 1s 轮询 tick：每秒醒来逐项检查（2026-12-16 CodeIsland 借鉴第 3 项
/// 改为 deadline 驱动）。候选截止精确到各自的语义边界：
/// - 遮罩看门狗：shown_at + 10s（未握手）/ +180s（已握手）；
/// - 休息预告：next_at − 30s（未预告过时）；
/// - 到点：next_at；
/// - 暂停到期：paused_until（u64::MAX 视为无限期，不参与）；
/// - 免打扰查询在途：1s 兜底轮询（正常运行时 DndResolved 会先回流）；
/// - 托盘倒计时刷新：now + 30s 上限（文本按分钟变化，仅倒计时可见时）。
///
/// 返回 None = 完全空闲（提醒无限期停用、无遮罩、无倒计时）——定时器挂起，
/// 由运行时在 intake 后 notify 唤醒重算，真正零轮询。
pub fn next_deadline(core: &ScheduleCore, now: u64) -> Option<u64> {
    let mut candidates: Vec<u64> = Vec::new();

    if core.overlay_open {
        match core.overlay_shown_at {
            None => candidates.push(now), // 异常态：立即让看门狗复位
            Some(shown_at) => {
                let limit = if core.overlay_confirmed {
                    shown_at + 180_000
                } else {
                    shown_at + 10_000
                };
                candidates.push(limit);
            }
        }
    }

    if let Some(t) = core.next_at {
        if !core.dnd_in_flight {
            // 预告点若已过（到点 30s 内），立即醒来补发预告
            if core.pre_notice_enabled && !core.approach_notified {
                candidates.push(t.saturating_sub(30_000).max(now));
            }
            candidates.push(t);
        }
        // 查询在途时屏蔽到点候选：next_at 已过期，参与 min 会引发空转自旋，
        // 结果反正由 DndResolved 回流决策
    }

    if let Some(p) = core.paused_until {
        if p != u64::MAX {
            candidates.push(p);
        }
    }

    if core.dnd_in_flight {
        // 查询在途：1s 兜底轮询，防止查询线程异常挂起后 deadline 失联
        candidates.push(now + 1_000);
    }

    // 倒计时可见时兜底刷新托盘文案（按分钟变化，30s 上限足够）
    if core.next_at.is_some() && core.paused_until.is_none() && !core.overlay_open {
        candidates.push(now + 30_000);
    }

    if candidates.is_empty() {
        // 已暂停（含无限期停用）：无事可做 → 挂起等待 notify
        if core.paused_until.is_some() {
            return None;
        }
        // next_at 缺失且未暂停：Deadline 事件会让 reducer 就地重排
        return Some(now);
    }
    Some(candidates.into_iter().min().unwrap())
}

/// ⚠️ 唯一决策点：所有事件都从这里过，守卫只写在这一处。
///
/// 返回需要执行的副作用列表；调用方（运行时）在锁外执行它们。
pub fn apply(core: &mut ScheduleCore, event: HookEvent, now: u64) -> Vec<Effect> {
    match event {
        HookEvent::Deadline => on_deadline(core, now),
        HookEvent::DndResolved { app, suppress } => on_dnd_resolved(core, now, app, suppress),
        HookEvent::IntervalChanged(minutes) => {
            core.interval_min = minutes.max(1);
            // 遮罩进行中不重排（结束由 OverlayDone 统一重排）
            if !core.overlay_open {
                core.schedule_from_now(now);
            }
            vec![Effect::EmitSchedule]
        }
        HookEvent::OverlayDone { completed } => on_overlay_done(core, now, completed),
        HookEvent::OverlayReady => {
            if core.overlay_open && !core.overlay_confirmed {
                core.overlay_confirmed = true;
                vec![
                    Effect::EmitOverlayReady,
                    Effect::Log("overlay webview ready (handshake confirmed)".into()),
                ]
            } else {
                vec![]
            }
        }
        HookEvent::SkipRest => {
            // 遮罩已弹出时跳过必须走遮罩内流程，否则会双计
            if core.overlay_open {
                return vec![];
            }
            core.skip_count = core.skip_count.saturating_add(1);
            let n = core.skip_count;
            core.schedule_from_now(now);
            vec![Effect::EmitSchedule, Effect::EmitSkipChanged(n)]
        }
        HookEvent::PostponeRest(minutes) => {
            let delta = minutes.clamp(1, 60) as u64 * 60_000;
            core.next_at = Some(core.next_at.unwrap_or(now) + delta);
            core.approach_notified = false; // 新时间点前重新预告
            vec![Effect::EmitSchedule]
        }
        HookEvent::Pause(minutes) => {
            core.paused_until = Some(now + minutes as u64 * 60_000);
            core.next_at = None;
            vec![Effect::EmitSchedule]
        }
        HookEvent::Resume => {
            core.paused_until = None;
            core.schedule_from_now(now);
            vec![Effect::EmitSchedule]
        }
        HookEvent::SetRemindersEnabled(enabled) => {
            if enabled {
                core.paused_until = None;
                core.schedule_from_now(now);
            } else {
                core.paused_until = Some(u64::MAX);
                core.next_at = None;
            }
            vec![Effect::EmitSchedule]
        }
        HookEvent::TriggerRestNow => {
            if core.overlay_open {
                return vec![]; // 已在遮罩中，幂等
            }
            core.overlay_open = true;
            core.overlay_shown_at = Some(now);
            core.overlay_confirmed = false;
            core.next_at = None;
            vec![
                Effect::PanelSetState(PanelStatus::Resting),
                Effect::ShowOverlay,
                Effect::Log("rest now triggered, showing overlay".into()),
            ]
        }
        HookEvent::ShowOverlayFailed => {
            if !core.overlay_open {
                return vec![];
            }
            core.clear_overlay();
            core.next_at = Some(now + 60_000);
            vec![
                Effect::EmitSchedule,
                Effect::Log("show_overlay failed, rolled back and rescheduled +60s".into()),
            ]
        }
        HookEvent::SetPreNotice(enabled) => {
            core.pre_notice_enabled = enabled;
            vec![]
        }
        HookEvent::SetOverlayScreens { primary_only } => {
            core.overlay_primary_only = primary_only;
            vec![]
        }
        HookEvent::SetDndConfig { enabled, whitelist } => {
            core.dnd_enabled = enabled;
            core.whitelist = whitelist.into_iter().map(|w| w.to_lowercase()).collect();
            vec![]
        }
    }
}

/// 乐观置位 + 派发建窗。到点弹遮罩与「立即休息」共用。
fn show_overlay_now(core: &mut ScheduleCore, now: u64) -> Vec<Effect> {
    core.overlay_open = true;
    core.overlay_shown_at = Some(now);
    core.overlay_confirmed = false;
    core.next_at = None;
    core.postponed_once = false;
    vec![
        Effect::PanelSetState(PanelStatus::Resting),
        Effect::ShowOverlay,
        Effect::Log("timer due, showing overlay".into()),
    ]
}

fn on_deadline(core: &mut ScheduleCore, now: u64) -> Vec<Effect> {
    let mut fx = Vec::new();

    // 暂停到期自动恢复（u64::MAX = 无限期停用，永不到期）
    if let Some(p) = core.paused_until {
        if now >= p {
            core.paused_until = None;
            core.schedule_from_now(now);
            fx.push(Effect::EmitSchedule);
        }
    }

    // 看门狗：遮罩乐观置位后 webview 若始终未就绪（白屏/加载失败/JS 崩），
    // 没人调 overlay_done，overlay_open 永远为 true → 「再也不弹遮罩」。
    if core.overlay_open {
        match core.overlay_shown_at {
            None => {
                // overlay_open=true 却没有 shown_at（遗留/异常），直接复位防卡死
                core.clear_overlay();
                core.next_at = Some(now + 60_000);
                fx.push(Effect::EmitSchedule);
                fx.push(Effect::Log("WATCHDOG: overlay_open without shown_at, resetting".into()));
                return fx;
            }
            Some(shown_at) => {
                let elapsed = now.saturating_sub(shown_at);
                // 看门狗 A：未就绪 → 10s 回滚；看门狗 B：已就绪但 3 分钟未结束
                // （遮罩最长 20s + 长按余量）→ 强制回滚，绝不无限期遮屏
                let stuck = if core.overlay_confirmed {
                    elapsed > 180_000
                } else {
                    elapsed > 10_000
                };
                if stuck {
                    core.clear_overlay();
                    core.next_at = Some(now + 60_000);
                    fx.push(Effect::EmitSchedule);
                    fx.push(Effect::Log(format!(
                        "WATCHDOG: overlay stuck {elapsed}ms (confirmed={}), rolling back",
                        core.overlay_confirmed
                    )));
                    return fx;
                }
            }
        }
    }

    // 暂停中 / 遮罩中：只做看门狗，不做排程
    if core.overlay_open || core.paused_until.is_some() {
        return fx;
    }

    // 休息预告：到点前 30s 提醒一次（emit + 浮窗 pop），给用户跳过/延后的
    // 窗口；到点仍按原计划弹遮罩（护眼底线）。
    if core.pre_notice_enabled {
        if let Some(t) = core.next_at {
            if !core.approach_notified && t > now && t - now <= 30_000 {
                core.approach_notified = true;
                fx.push(Effect::EmitRestApproaching { next_at: t });
                fx.push(Effect::PanelPopRestApproach);
                fx.push(Effect::Log(format!("rest approaching, due in {}ms", t - now)));
            }
        }
    }

    let due = match core.next_at {
        Some(t) => now >= t,
        None => {
            // next_at 缺失（首启/异常）：就地重排，等下一轮
            core.schedule_from_now(now);
            fx.push(Effect::EmitSchedule);
            return fx;
        }
    };
    if !due {
        return fx;
    }

    // 到点：需要免打扰判断则先发查询（结果以 DndResolved 回流再决策），
    // 查询在途时后续 Tick 不得重复派发。
    if core.dnd_enabled {
        if core.dnd_in_flight {
            return fx;
        }
        core.dnd_in_flight = true;
        fx.push(Effect::QueryDnd);
        return fx;
    }
    show_overlay_now(core, now)
}

/// 免打扰查询结果回流：重新校验（等待期间状态可能被跳过/暂停/手动触发修改），
/// 再决定顺延还是弹遮罩。
fn on_dnd_resolved(
    core: &mut ScheduleCore,
    now: u64,
    app: String,
    suppress: Option<SuppressionReason>,
) -> Vec<Effect> {
    core.dnd_in_flight = false;
    if core.overlay_open || core.paused_until.is_some() {
        return vec![];
    }
    let still_due = matches!(core.next_at, Some(t) if now >= t);
    if !still_due {
        return vec![];
    }
    match suppress {
        Some(reason) => {
            let mut fx = Vec::new();
            // 同一轮只记一次抑制（防刷屏），但时间顺延每次都做。
            // 抑制详情的落盘日志由运行时在执行 EmitDndSuppressed 时顺带写。
            if !core.postponed_once {
                core.postponed_once = true;
                fx.push(Effect::EmitDndSuppressed {
                    reason: reason.as_str(),
                    app,
                });
            }
            core.next_at = Some(now + 60_000);
            fx.push(Effect::EmitSchedule);
            fx
        }
        None => show_overlay_now(core, now),
    }
}

fn on_overlay_done(core: &mut ScheduleCore, now: u64, completed: bool) -> Vec<Effect> {
    // 幂等守卫：双屏各有一个遮罩窗口，都会调 overlay_done（2026-12-16 案例：
    // 一次休息 skip_count +2、重排两次）。第一轮处理完后后续调用直接忽略。
    if !core.overlay_open {
        return vec![];
    }
    core.clear_overlay();
    // 浮窗机器人离开「休息中」：权威复位到「检测中」；
    // 若实际未开检测，前端下一次状态同步会修正为「待机」。
    let mut fx = vec![
        Effect::EmitOverlayClosed,
        Effect::HideOverlay,
        Effect::PanelSetState(PanelStatus::Monitoring),
    ];
    // 连续跳过计数：完成休息清零，跳过 +1
    core.skip_count = if completed {
        0
    } else {
        core.skip_count.saturating_add(1)
    };
    let n = core.skip_count;
    fx.push(Effect::EmitSkipChanged(n));
    core.schedule_from_now(now);
    fx.push(Effect::EmitSchedule);
    fx
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIN: u64 = 60_000;

    fn core_with_next(now: u64) -> ScheduleCore {
        let mut c = ScheduleCore::default();
        c.next_at = Some(now);
        c
    }

    /// 重排必须复位本轮一次性标记（postponed_once / approach_notified）。
    /// 回归：顺延过的周期重排后若不复位，下一轮免打扰抑制不再记录。
    #[test]
    fn reschedule_resets_once_flags() {
        let now = 1_000_000;
        let mut c = ScheduleCore::default();
        c.postponed_once = true;
        c.approach_notified = true;
        apply(&mut c, HookEvent::IntervalChanged(20), now);
        assert!(!c.postponed_once && !c.approach_notified);
        assert_eq!(c.next_at, Some(now + 20 * MIN));
    }

    /// 到点 + 免打扰开启 → 不直接弹遮罩，先派发查询（乐观置位留给
    /// DndResolved 之后的 show 路径），且在途期间 Tick 不重复派发。
    #[test]
    fn tick_due_with_dnd_emits_query_once() {
        let now = 1_000_000;
        let mut c = core_with_next(now);
        let fx = apply(&mut c, HookEvent::Deadline, now);
        assert!(fx.contains(&Effect::QueryDnd));
        assert!(c.dnd_in_flight);
        assert!(!c.overlay_open);
        assert!(c.next_at.is_some()); // 仍需 DndResolved 复验，未清空
        // 查询在途：后续 Tick 不得再次派发查询
        let fx = apply(&mut c, HookEvent::Deadline, now);
        assert!(fx.is_empty());
    }

    /// 免打扰关闭：到点直接弹遮罩（乐观置位 + 建窗 + 浮窗进休息态）。
    #[test]
    fn tick_due_without_dnd_shows_overlay() {
        let now = 1_000_000;
        let mut c = core_with_next(now);
        c.dnd_enabled = false;
        let fx = apply(&mut c, HookEvent::Deadline, now);
        assert!(fx.contains(&Effect::ShowOverlay));
        assert!(fx.contains(&Effect::PanelSetState(PanelStatus::Resting)));
        assert!(c.overlay_open);
        assert_eq!(c.overlay_shown_at, Some(now));
        assert_eq!(c.next_at, None);
    }

    /// 查询回流「不抑制」→ 弹遮罩；等待期间被暂停则丢弃结果。
    #[test]
    fn dnd_resolved_clear_shows_and_revalidates() {
        let now = 1_000_000;
        let mut c = core_with_next(now);
        apply(&mut c, HookEvent::Deadline, now); // QueryDnd
        let fx = apply(
            &mut c,
            HookEvent::DndResolved { app: "WeChat".into(), suppress: None },
            now,
        );
        assert!(fx.contains(&Effect::ShowOverlay));
        assert!(c.overlay_open);

        // 等待期间用户点了暂停 → 回流结果必须被复验拦下
        let mut c2 = core_with_next(now);
        apply(&mut c2, HookEvent::Deadline, now);
        apply(&mut c2, HookEvent::Pause(5), now);
        let fx = apply(
            &mut c2,
            HookEvent::DndResolved { app: String::new(), suppress: None },
            now,
        );
        assert!(fx.is_empty());
        assert!(!c2.overlay_open);
    }

    /// 被抑制：同轮只记录一次，但顺延每次都做。
    #[test]
    fn dnd_suppressed_records_once_but_postpones_every_time() {
        let now = 1_000_000;
        let mut c = core_with_next(now);
        apply(&mut c, HookEvent::Deadline, now);
        let fx = apply(
            &mut c,
            HookEvent::DndResolved { app: "IDE".into(), suppress: Some(SuppressionReason::Mic) },
            now,
        );
        assert_eq!(
            fx.iter().filter(|e| matches!(e, Effect::EmitDndSuppressed { .. })).count(),
            1
        );
        assert_eq!(c.next_at, Some(now + MIN));
        assert!(c.postponed_once);

        // 新一轮到点再次被抑制：不再重复记录（防刷屏），仍顺延
        apply(&mut c, HookEvent::Deadline, now + MIN);
        let fx = apply(
            &mut c,
            HookEvent::DndResolved { app: "IDE".into(), suppress: Some(SuppressionReason::Idle) },
            now + MIN,
        );
        assert!(fx.iter().all(|e| !matches!(e, Effect::EmitDndSuppressed { .. })));
        assert!(fx.contains(&Effect::EmitSchedule));
        assert_eq!(c.next_at, Some(now + 2 * MIN));
    }

    /// 回归：遮罩结束的幂等守卫——双屏各上报一次，第二笔必须被吞。
    #[test]
    fn overlay_done_is_idempotent() {
        let now = 1_000_000;
        let mut c = core_with_next(now);
        c.overlay_open = true;
        let fx = apply(&mut c, HookEvent::OverlayDone { completed: false }, now);
        assert!(fx.contains(&Effect::HideOverlay));
        assert!(fx.contains(&Effect::EmitOverlayClosed));
        assert_eq!(c.skip_count, 1);
        assert_eq!(c.next_at, Some(now + 20 * MIN));
        // 第二笔上报：无任何效果，跳过不双计
        let fx = apply(&mut c, HookEvent::OverlayDone { completed: false }, now);
        assert!(fx.is_empty());
        assert_eq!(c.skip_count, 1);
    }

    /// 完成休息清零跳过计数，跳过 +1（旧 bug：无论如何都清零，长按阈值永不触发）。
    #[test]
    fn overlay_done_skip_semantics() {
        let now = 1_000_000;
        let mut c = ScheduleCore::default();
        c.overlay_open = true;
        c.skip_count = 2;
        apply(&mut c, HookEvent::OverlayDone { completed: true }, now);
        assert_eq!(c.skip_count, 0);

        c.overlay_open = true;
        apply(&mut c, HookEvent::OverlayDone { completed: false }, now);
        assert_eq!(c.skip_count, 1);
    }

    /// 看门狗 A：webview 未握手，10s 未确认即回滚重排。
    #[test]
    fn watchdog_rolls_back_unconfirmed_after_10s() {
        let now = 1_000_000;
        let mut c = ScheduleCore::default();
        c.overlay_open = true;
        c.overlay_shown_at = Some(now);
        // 9s：正常休息中，不干预
        let fx = apply(&mut c, HookEvent::Deadline, now + 9_000);
        assert!(fx.is_empty());
        // 10s：卡死判定，回滚 + 1 分钟后重试
        let fx = apply(&mut c, HookEvent::Deadline, now + 10_001);
        assert!(fx.contains(&Effect::EmitSchedule));
        assert!(!c.overlay_open);
        assert_eq!(c.next_at, Some(now + 10_001 + MIN));
    }

    /// 看门狗 B：已握手但 3 分钟未结束（遮罩最长 20s + 余量）→ 强制回滚。
    #[test]
    fn watchdog_rolls_back_confirmed_after_180s() {
        let now = 1_000_000;
        let mut c = ScheduleCore::default();
        c.overlay_open = true;
        c.overlay_shown_at = Some(now);
        c.overlay_confirmed = true;
        let fx = apply(&mut c, HookEvent::Deadline, now + 60_000);
        assert!(fx.is_empty()); // 正常：用户长按确认久坐中
        let fx = apply(&mut c, HookEvent::Deadline, now + 180_001);
        assert!(fx.contains(&Effect::EmitSchedule));
        assert!(!c.overlay_open);
    }

    /// 看门狗兜底：overlay_open=true 却无 shown_at（遗留/异常）→ 直接复位。
    #[test]
    fn watchdog_resets_overlay_without_shown_at() {
        let now = 1_000_000;
        let mut c = ScheduleCore::default();
        c.overlay_open = true;
        let fx = apply(&mut c, HookEvent::Deadline, now);
        assert!(fx.contains(&Effect::EmitSchedule));
        assert!(!c.overlay_open);
    }

    /// 休息预告：到点前 30s 内发一次，绝不重复；预告不改变到点弹遮罩。
    #[test]
    fn pre_notice_fires_once_in_30s_window() {
        let now = 1_000_000;
        let mut c = ScheduleCore::default();
        c.next_at = Some(now + 20_000);
        let fx = apply(&mut c, HookEvent::Deadline, now);
        assert!(fx.contains(&Effect::EmitRestApproaching { next_at: now + 20_000 }));
        assert!(fx.contains(&Effect::PanelPopRestApproach));
        assert!(c.approach_notified);
        // 第二个 Tick：不重复预告
        let fx = apply(&mut c, HookEvent::Deadline, now + 1);
        assert!(fx.iter().all(|e| !matches!(e, Effect::EmitRestApproaching { .. })));
        // 预告开关关闭则完全不发
        let mut c2 = ScheduleCore::default();
        c2.pre_notice_enabled = false;
        c2.next_at = Some(now + 10_000);
        let fx = apply(&mut c2, HookEvent::Deadline, now);
        assert!(fx.iter().all(|e| !matches!(e, Effect::EmitRestApproaching { .. })));
    }

    /// 暂停后到点不弹遮罩；到期自动恢复并重排。u64::MAX = 无限期停用。
    #[test]
    fn pause_blocks_and_expires() {
        let now = 1_000_000;
        let mut c = ScheduleCore::default();
        c.next_at = Some(now);
        apply(&mut c, HookEvent::Pause(1), now);
        assert_eq!(c.next_at, None);
        let fx = apply(&mut c, HookEvent::Deadline, now + 2 * MIN);
        // 暂停到期：自动恢复 + 重排，但不弹遮罩
        assert!(fx.contains(&Effect::EmitSchedule));
        assert!(!c.overlay_open);
        assert!(c.paused_until.is_none());
        assert_eq!(c.next_at, Some(now + 2 * MIN + 20 * MIN));

        // 无限期停用（总开关关）：永不自动恢复
        let mut c2 = ScheduleCore::default();
        apply(&mut c2, HookEvent::SetRemindersEnabled(false), now);
        assert_eq!(c2.paused_until, Some(u64::MAX));
        let fx = apply(&mut c2, HookEvent::Deadline, now + 3_600_000);
        assert!(fx.is_empty());
    }

    /// 跳过守卫：遮罩进行中 SkipRest 无效（防止跳过双计的另一条路径）。
    #[test]
    fn skip_rest_is_ignored_during_overlay() {
        let now = 1_000_000;
        let mut c = ScheduleCore::default();
        c.overlay_open = true;
        let fx = apply(&mut c, HookEvent::SkipRest, now);
        assert!(fx.is_empty());
        assert_eq!(c.skip_count, 0);
    }

    /// 延后：钳制 1~60 分钟，不计跳过，新时间点前重新预告。
    #[test]
    fn postpone_clamps_and_rearms_notice() {
        let now = 1_000_000;
        let mut c = ScheduleCore::default();
        c.next_at = Some(now + 5 * MIN);
        c.approach_notified = true;
        apply(&mut c, HookEvent::PostponeRest(0), now); // 0 → 钳为 1
        assert_eq!(c.next_at, Some(now + 6 * MIN));
        assert!(!c.approach_notified);
        apply(&mut c, HookEvent::PostponeRest(100), now + 6 * MIN); // 100 → 钳为 60
        assert_eq!(c.next_at, Some(now + 66 * MIN));
    }

    /// 立即休息：遮罩中幂等；成功时乐观置位 + 清 next_at + 浮窗进休息态。
    #[test]
    fn trigger_rest_now_guards_and_optimistic_set() {
        let now = 1_000_000;
        let mut c = ScheduleCore::default();
        c.next_at = Some(now + 5 * MIN);
        let fx = apply(&mut c, HookEvent::TriggerRestNow, now);
        assert!(fx.contains(&Effect::ShowOverlay));
        assert!(fx.contains(&Effect::PanelSetState(PanelStatus::Resting)));
        assert!(c.overlay_open);
        // 遮罩中再点「立即休息」（浮窗/托盘重复点击）：无效果
        let fx = apply(&mut c, HookEvent::TriggerRestNow, now);
        assert!(fx.is_empty());
    }

    /// 建窗失败回报：回滚乐观置位并 1 分钟后重试；无遮罩时幂等忽略。
    /// 回归：弹出失败若不回滚，overlay_open 永久为 true，再也不弹遮罩。
    #[test]
    fn show_overlay_failed_rolls_back() {
        let now = 1_000_000;
        let mut c = ScheduleCore::default();
        c.next_at = Some(now + 5 * MIN);
        apply(&mut c, HookEvent::TriggerRestNow, now);
        assert!(c.overlay_open);
        let fx = apply(&mut c, HookEvent::ShowOverlayFailed, now);
        assert!(fx.contains(&Effect::EmitSchedule));
        assert!(!c.overlay_open && c.overlay_shown_at.is_none());
        assert_eq!(c.next_at, Some(now + MIN));
        // 无遮罩时的失败回报（重复回报/异常路径）：忽略
        let fx = apply(&mut c, HookEvent::ShowOverlayFailed, now);
        assert!(fx.is_empty());
    }

    /// 握手：仅遮罩进行中且未确认时生效一次。
    #[test]
    fn overlay_ready_handshake() {
        let mut c = ScheduleCore::default();
        // 无遮罩时的握手：忽略
        assert!(apply(&mut c, HookEvent::OverlayReady, 0).is_empty());
        c.overlay_open = true;
        let fx = apply(&mut c, HookEvent::OverlayReady, 0);
        assert!(fx.contains(&Effect::EmitOverlayReady));
        assert!(c.overlay_confirmed);
        // 已确认后再握手：忽略（幂等）
        assert!(apply(&mut c, HookEvent::OverlayReady, 0).is_empty());
    }

    /// 抑制分类优先级：fullscreen > mic > idle > whitelist > 无。
    #[test]
    fn classify_suppression_priority() {
        let wl = vec!["weChat".to_lowercase(), "zoom".to_lowercase()];
        assert_eq!(
            classify_suppression(true, true, 999, "zoom", &wl),
            Some(SuppressionReason::Fullscreen)
        );
        assert_eq!(
            classify_suppression(false, true, 999, "zoom", &wl),
            Some(SuppressionReason::Mic)
        );
        assert_eq!(
            classify_suppression(false, false, 301, "zoom", &wl),
            Some(SuppressionReason::Idle)
        );
        // 平台返回的前台应用名已是 lowercase（DndInfo 契约）
        assert_eq!(
            classify_suppression(false, false, 10, "wechat", &wl),
            Some(SuppressionReason::Whitelist)
        );
        assert_eq!(classify_suppression(false, false, 10, "Finder", &wl), None);
        // 前台应用名为空：不做白名单匹配
        assert_eq!(classify_suppression(false, false, 10, "", &wl), None);
    }

    /// 托盘文案：休息中 > 暂停 > 倒计时分钟 > 即将提醒。
    #[test]
    fn tray_text_states() {
        let now = 1_000_000;
        let mut c = ScheduleCore::default();
        assert_eq!(tray_text(&c, now), "提醒已暂停"); // 无 next_at
        c.next_at = Some(now + 5 * MIN);
        assert_eq!(tray_text(&c, now), "下次提醒 5 分钟后");
        c.next_at = Some(now + 30_000);
        assert_eq!(tray_text(&c, now), "即将提醒");
        c.paused_until = Some(now + 1_000);
        assert_eq!(tray_text(&c, now), "提醒已暂停");
        c.overlay_open = true;
        assert_eq!(tray_text(&c, now), "休息中…");
    }

    /// 遮罩中修改间隔：不重排（OverlayDone 统一重排），interval 仍生效。
    #[test]
    fn interval_change_during_overlay_defers_reschedule() {
        let now = 1_000_000;
        let mut c = ScheduleCore::default();
        c.overlay_open = true;
        let fx = apply(&mut c, HookEvent::IntervalChanged(25), now);
        assert_eq!(fx, vec![Effect::EmitSchedule]);
        assert_eq!(c.interval_min, 25);
        assert_eq!(c.next_at, None);
        // 遮罩结束后按新间隔重排
        apply(&mut c, HookEvent::OverlayDone { completed: true }, now);
        assert_eq!(c.next_at, Some(now + 25 * MIN));
    }

    /// ---- next_deadline：deadline 单定时器的唤醒计划 ----

    /// 正常倒计时：最近截止是托盘刷新上限 30s（到点/预告点都还远）。
    #[test]
    fn next_deadline_countdown_capped_by_tray_refresh() {
        let now = 1_000_000;
        let mut c = ScheduleCore::default();
        c.next_at = Some(now + 20 * MIN);
        assert_eq!(next_deadline(&c, now), Some(now + 30_000));
    }

    /// 预告点进入 30s 窗口：必须在预告点醒来，不能被托盘上限拖延。
    #[test]
    fn next_deadline_wakes_at_pre_notice_point() {
        let now = 1_000_000;
        let mut c = ScheduleCore::default();
        c.next_at = Some(now + 45 * 1000);
        // 预告点 = now + 15s，早于 30s 托盘上限
        assert_eq!(next_deadline(&c, now), Some(now + 15_000));
        // 预告点已过（到点 30s 内）：立即醒来补发
        let mut c2 = ScheduleCore::default();
        c2.next_at = Some(now + 10 * 1000);
        assert_eq!(next_deadline(&c2, now), Some(now));
        // 已预告过：只需到点醒来
        c2.approach_notified = true;
        assert_eq!(next_deadline(&c2, now), Some(now + 10 * 1000));
    }

    /// 到点与看门狗边界精确到语义时刻。
    #[test]
    fn next_deadline_exact_boundaries() {
        let now = 1_000_000;
        // 到点
        let mut c = ScheduleCore::default();
        c.next_at = Some(now + 5_000);
        c.pre_notice_enabled = false;
        assert_eq!(next_deadline(&c, now), Some(now + 5_000));
        // 看门狗：未握手 10s
        let mut c2 = ScheduleCore::default();
        c2.overlay_open = true;
        c2.overlay_shown_at = Some(now);
        assert_eq!(next_deadline(&c2, now), Some(now + 10_000));
        // 已握手 180s
        c2.overlay_confirmed = true;
        assert_eq!(next_deadline(&c2, now), Some(now + 180_000));
        // overlay_open 却无 shown_at：立即醒来复位
        let mut c3 = ScheduleCore::default();
        c3.overlay_open = true;
        assert_eq!(next_deadline(&c3, now), Some(now));
    }

    /// 暂停：有限到期参与计划；无限期停用 + 无其他活动 → 挂起（None）。
    #[test]
    fn next_deadline_pause_and_idle() {
        let now = 1_000_000;
        let mut c = ScheduleCore::default();
        apply(&mut c, HookEvent::Pause(5), now);
        assert_eq!(next_deadline(&c, now), Some(now + 5 * MIN));
        // 无限期停用：完全空闲 → None（真正零轮询挂起）
        let mut c2 = ScheduleCore::default();
        apply(&mut c2, HookEvent::SetRemindersEnabled(false), now);
        assert_eq!(next_deadline(&c2, now), None);
        // 停用但遮罩开着：仍要看门狗
        let mut c3 = c2.clone();
        c3.overlay_open = true;
        c3.overlay_shown_at = Some(now);
        assert_eq!(next_deadline(&c3, now), Some(now + 10_000));
    }

    /// 免打扰查询在途：1s 兜底轮询，防止查询挂起后 deadline 失联。
    #[test]
    fn next_deadline_dnd_in_flight_polls_1s() {
        let now = 1_000_000;
        let mut c = ScheduleCore::default();
        c.next_at = Some(now);
        apply(&mut c, HookEvent::Deadline, now); // QueryDnd，dnd_in_flight=true
        assert_eq!(next_deadline(&c, now), Some(now + 1_000));
    }

    /// next_at 缺失且无其他活动：立即醒来让 reducer 就地重排。
    #[test]
    fn next_deadline_missing_next_at_wakes_immediately() {
        let now = 1_000_000;
        let c = ScheduleCore::default();
        assert_eq!(next_deadline(&c, now), Some(now));
    }
}
