//! 悬浮面板状态机的纯函数核心。
//!
//! 设计动机（2026-12-16 CodeIsland 源码研究借鉴）：此前状态文案/回落规则散落在
//! ObjC（KMESetRobotState / drawRect 回落）与前端 effect 两处，「该眨眼了卡住不回落」
//! 就是多源真相的代价。现在状态语义只在这里定义：
//!
//! - 枚举与编码：`PanelStatus`（0~4，与原生 FFI、前端 shellSetFloatingState 共用）
//! - 文案映射：`status_text`（Rust 权威计算后推送给原生渲染）
//! - 提醒态回落：`effective_status`（纯函数，输入时刻即可判定，测试无需窗口）
//! - 入站分类：`classify_status`（常态 = 更新基态；提醒态 = 启动/续期提醒）
//!
//! 原生侧（FloatingPanel.m）只做渲染，不持语义；Rust 侧（floating.rs）持运行时、
//! 调纯函数做决策，到期回落由 deadline 单定时器精确唤醒。
//!
//! `hook` 模块是同一哲学在排程层的落地（HookIntake 单一入口）：所有入站事件
//! （前端命令/托盘/浮窗按钮/deadline 定时器/免打扰查询回流）都收敛到 `hook::apply()`
//! 一个纯函数决策点，守卫只写一处，副作用以 Effect 列表交运行时锁外执行。

pub mod hook;

/// 提醒态持续时长：机器人跳起挥手 / 文案高亮 6 秒后自动回落到基态。
pub const ALERT_DURATION_MS: u64 = 6_000;

/// 悬浮面板机器人状态。数值编码与原生 FFI / 前端推送共用，不可重排。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PanelStatus {
    /// 0 待机：慢眨眼
    Standby = 0,
    /// 1 检测中：呼吸摆天线
    Monitoring = 1,
    /// 2 提醒·眨眼不足：该眨眼了
    BlinkAlert = 2,
    /// 3 休息：闭眼打盹
    Resting = 3,
    /// 4 提醒·休息预告：该休息了（到点前 30s；此前误用 2「该眨眼了」）
    RestApproaching = 4,
}

impl PanelStatus {
    pub fn from_i32(v: i32) -> Option<Self> {
        match v {
            0 => Some(Self::Standby),
            1 => Some(Self::Monitoring),
            2 => Some(Self::BlinkAlert),
            3 => Some(Self::Resting),
            4 => Some(Self::RestApproaching),
            _ => None,
        }
    }

    pub fn as_i32(self) -> i32 {
        self as i32
    }

    /// 提醒态：限时展示，到期回落到基态。2 与 4 同为琥珀高亮。
    pub fn is_alert(self) -> bool {
        matches!(self, Self::BlinkAlert | Self::RestApproaching)
    }
}

/// 状态徽标文案。单一真相：Rust 算好推给原生，原生不再自带映射表。
pub fn status_text(s: PanelStatus) -> &'static str {
    match s {
        PanelStatus::Standby => "待机",
        PanelStatus::Monitoring => "守护中",
        PanelStatus::BlinkAlert => "该眨眼了",
        PanelStatus::Resting => "休息中",
        PanelStatus::RestApproaching => "该休息了",
    }
}

/// 入站状态指令的分类结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StatusCommand {
    /// 常态（0/1/3）：成为新的基态；提醒进行中时只更新基态、不打断提醒文案。
    SetBase(PanelStatus),
    /// 提醒态（2/4）：启动/续期 6 秒提醒，基态保持不变。
    StartAlert(PanelStatus),
}

pub fn classify_status(s: PanelStatus) -> StatusCommand {
    if s.is_alert() {
        StatusCommand::StartAlert(s)
    } else {
        StatusCommand::SetBase(s)
    }
}

/// 提醒态到期判定的纯函数：给定时刻，算出此刻应显示的状态。
///
/// 规则：
/// - 无进行中的提醒（`alert_until` 为 None）→ 显示 `current`；
/// - 提醒进行中（`now < alert_until`）→ 显示提醒态 `current`；
/// - 提醒到期（`now >= alert_until`）→ 回落到 `base`。
///
/// 防御性约定：`current` 不是提醒态但 `alert_until` 有值（运行时残留）时
/// 以 `current` 为准——文本与状态不一致比残留计时器更糟。
pub fn effective_status(
    now_ms: u64,
    current: PanelStatus,
    base: PanelStatus,
    alert_until_ms: Option<u64>,
) -> PanelStatus {
    match alert_until_ms {
        Some(t) if current.is_alert() && now_ms < t => current,
        Some(_) if current.is_alert() => base,
        _ => current,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_text_covers_all_states() {
        assert_eq!(status_text(PanelStatus::Standby), "待机");
        assert_eq!(status_text(PanelStatus::Monitoring), "守护中");
        assert_eq!(status_text(PanelStatus::BlinkAlert), "该眨眼了");
        assert_eq!(status_text(PanelStatus::Resting), "休息中");
        assert_eq!(status_text(PanelStatus::RestApproaching), "该休息了");
    }

    /// 回归：休息预告曾是状态 2「该眨眼了」，语义驴唇不对马嘴。
    #[test]
    fn rest_approaching_is_not_blink_alert() {
        assert_ne!(
            status_text(PanelStatus::RestApproaching),
            status_text(PanelStatus::BlinkAlert)
        );
    }

    #[test]
    fn i32_roundtrip_and_invalid() {
        for v in 0..=4 {
            assert_eq!(PanelStatus::from_i32(v).unwrap().as_i32(), v);
        }
        assert!(PanelStatus::from_i32(5).is_none());
        assert!(PanelStatus::from_i32(-1).is_none());
    }

    #[test]
    fn alert_flags_and_classification() {
        assert!(PanelStatus::BlinkAlert.is_alert());
        assert!(PanelStatus::RestApproaching.is_alert());
        assert!(!PanelStatus::Standby.is_alert());
        assert!(!PanelStatus::Monitoring.is_alert());
        assert!(!PanelStatus::Resting.is_alert());

        assert_eq!(
            classify_status(PanelStatus::Monitoring),
            StatusCommand::SetBase(PanelStatus::Monitoring)
        );
        assert_eq!(
            classify_status(PanelStatus::RestApproaching),
            StatusCommand::StartAlert(PanelStatus::RestApproaching)
        );
    }

    #[test]
    fn effective_status_no_alert_shows_current() {
        assert_eq!(
            effective_status(1_000, PanelStatus::Monitoring, PanelStatus::Standby, None),
            PanelStatus::Monitoring
        );
    }

    #[test]
    fn effective_status_active_alert_stays() {
        assert_eq!(
            effective_status(
                1_000,
                PanelStatus::RestApproaching,
                PanelStatus::Standby,
                Some(1_000 + ALERT_DURATION_MS)
            ),
            PanelStatus::RestApproaching
        );
        // 恰好到期的边界：到期即回落
        assert_eq!(
            effective_status(
                1_000 + ALERT_DURATION_MS,
                PanelStatus::RestApproaching,
                PanelStatus::Standby,
                Some(1_000 + ALERT_DURATION_MS)
            ),
            PanelStatus::Standby
        );
    }

    #[test]
    fn effective_status_expired_reverts_to_base() {
        assert_eq!(
            effective_status(
                8_000,
                PanelStatus::BlinkAlert,
                PanelStatus::Monitoring,
                Some(1_000)
            ),
            PanelStatus::Monitoring
        );
    }

    /// 防御：current 非提醒态但 alert_until 残留有值 → 以 current 为准。
    #[test]
    fn effective_status_stale_alert_timer_is_ignored() {
        assert_eq!(
            effective_status(1_000, PanelStatus::Resting, PanelStatus::Standby, Some(500)),
            PanelStatus::Resting
        );
    }

    /// 回归：提醒态回落曾只改机器人动画不改文字，状态文案永久卡住。
    /// 该规则现在由纯函数定义，运行时（floating.rs）每秒判定并回落。
    #[test]
    fn alert_duration_is_six_seconds() {
        assert_eq!(ALERT_DURATION_MS, 6_000);
    }
}
