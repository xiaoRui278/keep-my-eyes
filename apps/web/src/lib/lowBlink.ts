/**
 * 眨眼不足判定（固定保守阈值方案）。
 * 证据口径：放松时约 15 次/分（AAO），专注屏幕时 5–7 次/分属常见；
 * < 8 次/分视为明显偏低的提醒线。强调「完整眨眼」而非单纯增加次数
 * （Portello 2013：频率翻倍未改善症状，不完整眨眼比例才与症状相关）。
 * 本模块只做纯计算 + 节流状态，不碰 React / 通知 / 数据库，便于单测。
 */

/** 滑动观察窗口（毫秒）：10 分钟 */
export const LOW_BLINK_WINDOW_MS = 10 * 60_000;
/** 提醒线：低于 8 次/分 */
export const LOW_BLINK_THRESHOLD_PER_MIN = 8;
/** 两次提醒最小间隔：45 分钟 */
export const LOW_BLINK_MIN_INTERVAL_MS = 45 * 60_000;
/** 每日提醒上限 */
export const LOW_BLINK_DAILY_CAP = 4;

const KEY_SINCE = "kme-continuous-blink-since";
const KEY_STATE = "kme-low-blink-remind-state";

export interface LowBlinkVerdict {
  /** 判定前提是否满足（检测开启满 10 分钟） */
  eligible: boolean;
  /** 是否低于提醒线 */
  low: boolean;
  /** 次/分，样本不足时为 null */
  rate: number | null;
  /** 窗口内 monitor 眨眼数 */
  blinks: number;
  reason: "not-started" | "warming-up" | "normal" | "low";
}

/**
 * 纯函数：根据窗口内事件与持续检测开启时刻算出判定结果。
 * @param events 眨眼事件（只需 timestamp / source）
 * @param now 当前毫秒时间戳
 * @param continuousSince 持续检测开启时刻（null = 未开启）
 */
export function evaluateLowBlink(
  events: Array<{ timestamp: number; source: string }>,
  now: number,
  continuousSince: number | null
): LowBlinkVerdict {
  if (continuousSince == null || continuousSince > now) {
    return { eligible: false, low: false, rate: null, blinks: 0, reason: "not-started" };
  }
  // 观察不足一个完整窗口：不做判定，避免刚开启就误报
  if (now - continuousSince < LOW_BLINK_WINDOW_MS) {
    return { eligible: false, low: false, rate: null, blinks: 0, reason: "warming-up" };
  }
  const from = now - LOW_BLINK_WINDOW_MS;
  const blinks = events.filter(
    (e) => e.source === "monitor" && e.timestamp >= from && e.timestamp <= now
  ).length;
  const rate = blinks / (LOW_BLINK_WINDOW_MS / 60_000);
  const low = rate < LOW_BLINK_THRESHOLD_PER_MIN;
  return { eligible: true, low, rate, blinks, reason: low ? "low" : "normal" };
}

/** 记录持续检测开启时刻（已存在则不覆盖，避免开关抖动重置观察窗口） */
export function markDetectionStart(): void {
  if (localStorage.getItem(KEY_SINCE) == null) {
    localStorage.setItem(KEY_SINCE, String(Date.now()));
  }
}

export function clearDetectionStart(): void {
  localStorage.removeItem(KEY_SINCE);
}

export function getDetectionStart(): number | null {
  const raw = localStorage.getItem(KEY_SINCE);
  if (raw == null) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

interface RemindState {
  lastAt: number;
  day: string;
  count: number;
}

function localDay(now: number): string {
  const d = new Date(now);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function readState(): RemindState {
  try {
    const raw = localStorage.getItem(KEY_STATE);
    if (raw) return JSON.parse(raw) as RemindState;
  } catch {
    /* 损坏的本地数据按初始值处理 */
  }
  return { lastAt: 0, day: "", count: 0 };
}

/** 是否满足节流条件（间隔 + 每日上限） */
export function canRemind(now: number): boolean {
  const s = readState();
  if (now - s.lastAt < LOW_BLINK_MIN_INTERVAL_MS) return false;
  const count = s.day === localDay(now) ? s.count : 0;
  return count < LOW_BLINK_DAILY_CAP;
}

/** 记一次提醒（跨天自动重置计数） */
export function recordReminded(now: number): void {
  const s = readState();
  const day = localDay(now);
  const count = s.day === day ? s.count : 0;
  const next: RemindState = { lastAt: now, day, count: count + 1 };
  localStorage.setItem(KEY_STATE, JSON.stringify(next));
}

/** 今天的提醒次数（供 UI 展示） */
export function todayRemindCount(now: number): number {
  const s = readState();
  return s.day === localDay(now) ? s.count : 0;
}
