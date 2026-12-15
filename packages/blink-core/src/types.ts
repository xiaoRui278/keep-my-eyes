/** 眨眼质量（PRD 5.3） */
export type BlinkQuality = "complete" | "incomplete";

/** 眨眼事件来源分档——统计口径必须按档独立计算，禁止跨档混算 */
export type BlinkSource = "training" | "overlay" | "monitor";

export interface BlinkConfig {
  /** 闭眼判定阈值（EAR / 开眼基线），默认 0.45 */
  earCloseThreshold: number;
  /** 睁眼恢复阈值（EAR / 开眼基线），默认 0.60 */
  earOpenThreshold: number;
  /** 最短闭眼持续时间 ms，默认 100 */
  minCloseDurationMs: number;
  /** 完整眨眼覆盖比例，默认 0.75 */
  completeCoverageRatio: number;
  /** long 标注阈值（训练式闭眼），默认 1000ms */
  longBlinkDurationMs: number;
}

/**
 * 检测灵敏度档位（PRD 风险缓解：EAR 阈值未真人标定时，让用户按自身场景自助调节）。
 * 阈值越高越容易判定闭眼（更灵敏、也更容易误报）；minCloseDurationMs 越短越容易抓到快眨。
 * - low：保守，只认明显的大眨眼（少误报，适合光线差/戴眼镜/易晃动场景）
 * - medium：默认，等同 demo 经验值
 * - high：灵敏，能抓轻微/快速眨眼（误报略增，适合光线良好、头部稳定场景）
 */
export type BlinkSensitivity = "low" | "medium" | "high";

export const BLINK_SENSITIVITY_PRESETS: Record<BlinkSensitivity, BlinkConfig> = {
  low: {
    earCloseThreshold: 0.32,
    earOpenThreshold: 0.48,
    minCloseDurationMs: 150,
    completeCoverageRatio: 0.75,
    longBlinkDurationMs: 1000,
  },
  medium: {
    earCloseThreshold: 0.45,
    earOpenThreshold: 0.6,
    minCloseDurationMs: 100,
    completeCoverageRatio: 0.75,
    longBlinkDurationMs: 1000,
  },
  high: {
    earCloseThreshold: 0.58,
    earOpenThreshold: 0.7,
    minCloseDurationMs: 80,
    completeCoverageRatio: 0.75,
    longBlinkDurationMs: 1000,
  },
};

export const DEFAULT_BLINK_SENSITIVITY: BlinkSensitivity = "medium";

export const DEFAULT_BLINK_CONFIG: BlinkConfig = BLINK_SENSITIVITY_PRESETS.medium;

/** 一次完整眨眼事件（闭眼→恢复后产出） */
export interface BlinkEvent {
  /** 恢复睁眼时刻（performance.now 或注入时钟） */
  timestamp: number;
  /** 闭眼持续 ms */
  durationMs: number;
  /** 覆盖比例 = 1 − 闭眼期最低EAR/基线，0~1 */
  coverage: number;
  quality: BlinkQuality;
  /** ≥ longBlinkDurationMs 的训练式闭眼 */
  isLong: boolean;
  source: BlinkSource;
}

/** 每帧测量值 */
export interface EarSample {
  t: number;
  ear: number;
}
