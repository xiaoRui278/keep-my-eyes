import Foundation

/// 迟滞判定状态机——packages/blink-core/src/detector.ts 的忠实移植。
/// 语义不变：开眼态 EAR < close×基线 进入闭眼；闭眼态记录 trough，
/// EAR > open×基线 恢复并产出事件；不达最短时长的抖动被过滤。
public final class BlinkDetector {
    private enum EyeState { case open, closed }

    private var state: EyeState = .open
    private var closeStart: Double = 0
    private var trough: Double = 1
    private var config: BlinkConfig
    private var openBaseline: Double
    private let now: () -> Double

    public init(config: BlinkConfig, openBaseline: Double = 0, now: @escaping () -> Double) {
        self.config = config
        self.openBaseline = openBaseline
        self.now = now
    }

    public func setOpenBaseline(_ baseline: Double) {
        openBaseline = baseline
    }

    /// 热更新判定配置；同步重置状态机避免跨配置残留中间态
    public func setConfig(_ config: BlinkConfig) {
        self.config = config
        reset()
    }

    public func reset() {
        state = .open
        trough = 1
    }

    /// 基线兜底：未标定时用经验默认 0.30
    private var baseline: Double { openBaseline > 0 ? openBaseline : 0.3 }

    /// 每帧喂 EAR，返回恢复睁眼时产出的完整事件（无事件返回 nil）
    public func feed(ear: Double) -> BlinkEvent? {
        let t = now()
        let base = baseline

        if state == .open {
            if ear < config.earCloseThreshold * base {
                state = .closed
                closeStart = t
                trough = ear
            }
            return nil
        }

        trough = min(trough, ear)
        if ear <= config.earOpenThreshold * base { return nil }

        // 恢复睁眼
        let durationMs = t - closeStart
        let coverage = 1 - trough / base
        state = .open
        trough = 1

        if durationMs < config.minCloseDurationMs { return nil } // 抖动过滤
        let quality = classifyBlink(coverageRatio: coverage, closeDurationMs: durationMs, config: config)
        return BlinkEvent(
            timestamp: t,
            durationMs: durationMs,
            coverage: max(0, min(1, coverage)),
            quality: quality,
            isLong: durationMs >= config.longBlinkDurationMs
        )
    }

    public var eyeState: String { state == .open ? "open" : "closed" }
}
