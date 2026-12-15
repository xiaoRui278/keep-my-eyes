import { classifyBlink } from "./classify";
import type { BlinkConfig, BlinkEvent, BlinkSource, EarSample } from "./types";
import { DEFAULT_BLINK_CONFIG } from "./types";

type EyeState = "open" | "closed";

/**
 * 迟滞判定状态机（迭代 0 验证口径）：
 * - 开眼态：EAR < close×基线 → 进入闭眼
 * - 闭眼态：记录 trough；EAR > open×基线 → 恢复，产出事件
 * 覆盖比例 = 1 − trough/基线。事件是否产出由 classifyBlink 决定（不达最短时长的
 * 抖动会被过滤为 no-op，不进统计）。
 */
export class BlinkDetector {
  private state: EyeState = "open";
  private closeStart = 0;
  private trough = 1;

  constructor(
    private config: BlinkConfig = DEFAULT_BLINK_CONFIG,
    /** 开眼 EAR 基线（标定值；0 = 未标定） */
    private openBaseline = 0,
    private source: BlinkSource = "monitor",
    private now: () => number = () => performance.now()
  ) {}

  setOpenBaseline(baseline: number) {
    this.openBaseline = baseline;
  }

  setSource(source: BlinkSource) {
    this.source = source;
  }

  /** 热更新判定配置（灵敏度切换用）；同步重置状态机避免跨配置残留中间态 */
  setConfig(config: BlinkConfig) {
    this.config = config;
    this.reset();
  }

  reset() {
    this.state = "open";
    this.trough = 1;
  }

  /** 基线兜底：未标定时用经验默认（demo 同款 0.30） */
  private get baseline(): number {
    return this.openBaseline > 0 ? this.openBaseline : 0.3;
  }

  /** 每帧喂 EAR，返回恢复睁眼时产出的完整事件（无事件返回 null） */
  feed(ear: number): BlinkEvent | null {
    const t = this.now();
    const base = this.baseline;

    if (this.state === "open") {
      if (ear < this.config.earCloseThreshold * base) {
        this.state = "closed";
        this.closeStart = t;
        this.trough = ear;
      }
      return null;
    }

    this.trough = Math.min(this.trough, ear);
    if (ear <= this.config.earOpenThreshold * base) return null;

    // 恢复睁眼
    const durationMs = t - this.closeStart;
    const coverage = 1 - this.trough / base;
    this.state = "open";
    this.trough = 1;

    if (durationMs < this.config.minCloseDurationMs) return null; // 抖动过滤
    const quality = classifyBlink(coverage, durationMs, this.config);
    return {
      timestamp: t,
      durationMs,
      coverage: Math.max(0, Math.min(1, coverage)),
      quality,
      isLong: durationMs >= this.config.longBlinkDurationMs,
      source: this.source,
    };
  }

  get eyeState(): EyeState {
    return this.state;
  }
}

/** 统计口径收口：按 source 分档独立计算，页面不得现算 */
export interface BlinkTally {
  total: number;
  complete: number;
  incomplete: number;
  long: number;
  completeRatio: number;
}

export function tallyBlinks(events: BlinkEvent[], source?: BlinkSource): BlinkTally {
  const pool = source ? events.filter((e) => e.source === source) : events;
  const complete = pool.filter((e) => e.quality === "complete").length;
  const tally: BlinkTally = {
    total: pool.length,
    complete,
    incomplete: pool.length - complete,
    long: pool.filter((e) => e.isLong).length,
    completeRatio: pool.length ? complete / pool.length : 0,
  };
  return tally;
}

export type { EarSample };
