import Foundation

/// 眨眼质量（PRD 5.3）——与 packages/blink-core/src/types.ts 对齐
public enum BlinkQuality: String {
    case complete
    case incomplete
}

/// 每帧判定配置——阈值均为相对开眼基线的比例，与 TS 版逐字段一致
public struct BlinkConfig {
    /// 闭眼判定阈值（EAR / 开眼基线）
    public var earCloseThreshold: Double
    /// 睁眼恢复阈值（EAR / 开眼基线）
    public var earOpenThreshold: Double
    /// 最短闭眼持续时间 ms
    public var minCloseDurationMs: Double
    /// 完整眨眼覆盖比例
    public var completeCoverageRatio: Double
    /// long 标注阈值（训练式闭眼）ms
    public var longBlinkDurationMs: Double

    public init(earCloseThreshold: Double, earOpenThreshold: Double,
                minCloseDurationMs: Double, completeCoverageRatio: Double,
                longBlinkDurationMs: Double) {
        self.earCloseThreshold = earCloseThreshold
        self.earOpenThreshold = earOpenThreshold
        self.minCloseDurationMs = minCloseDurationMs
        self.completeCoverageRatio = completeCoverageRatio
        self.longBlinkDurationMs = longBlinkDurationMs
    }
}

/// 灵敏度档位——数值与 BLINK_SENSITIVITY_PRESETS 逐项一致
public enum BlinkSensitivity: String {
    case low, medium, high

    public var config: BlinkConfig {
        switch self {
        case .low:
            return BlinkConfig(earCloseThreshold: 0.32, earOpenThreshold: 0.48,
                               minCloseDurationMs: 150, completeCoverageRatio: 0.75,
                               longBlinkDurationMs: 1000)
        case .medium:
            return BlinkConfig(earCloseThreshold: 0.45, earOpenThreshold: 0.60,
                               minCloseDurationMs: 100, completeCoverageRatio: 0.75,
                               longBlinkDurationMs: 1000)
        case .high:
            return BlinkConfig(earCloseThreshold: 0.58, earOpenThreshold: 0.70,
                               minCloseDurationMs: 80, completeCoverageRatio: 0.75,
                               longBlinkDurationMs: 1000)
        }
    }
}

/// 一次完整眨眼事件（闭眼→恢复后产出）
public struct BlinkEvent {
    /// 恢复睁眼时刻（ms，注入时钟）
    public var timestamp: Double
    /// 闭眼持续 ms
    public var durationMs: Double
    /// 覆盖比例 = 1 − 闭眼期最低 EAR / 基线，0~1
    public var coverage: Double
    public var quality: BlinkQuality
    /// ≥ longBlinkDurationMs 的训练式闭眼
    public var isLong: Bool
}

/// 纯函数分类——与 classify.ts 逐行一致
public func classifyBlink(coverageRatio: Double, closeDurationMs: Double, config: BlinkConfig) -> BlinkQuality {
    if coverageRatio < config.completeCoverageRatio { return .incomplete }
    if closeDurationMs < config.minCloseDurationMs { return .incomplete }
    return .complete
}
