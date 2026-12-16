import { create } from "zustand";
import { persist } from "zustand/middleware";

export interface Settings {
  /** 提醒间隔（分钟），默认 20 */
  intervalMin: number;
  reminderEnabled: boolean;
  /** 摄像头检测总开关（PRD 9：必须有开关） */
  cameraEnabled: boolean;
  theme: "dark" | "light";
  /** 标定后的开眼基线（0 = 未标定） */
  openBaseline: number;
  /** 眨眼检测灵敏度档位（应对未真人标定的误报；默认 medium） */
  blinkSensitivity: "low" | "medium" | "high";
  /** 智能免打扰开关（桌面模式） */
  dndEnabled: boolean;
  /** 前台应用白名单（用户自配，桌面模式） */
  whitelist: string[];
  /** 遮罩弹出范围：all（每块屏）| primary（仅主屏），默认 all */
  overlayScreens: "all" | "primary";
  /** 扩展训练开关（默认关，PRD 迭代 3） */
  extendedTrainingEnabled: boolean;
  /** 习惯提醒：屏幕距离 + 坐姿检测（主窗口常驻摄像头，默认关） */
  postureEnabled: boolean;
  /** 持续眨眼检测：主窗口常驻摄像头统计日常眨眼（默认关，独立于坐姿检测） */
  continuousBlinkEnabled: boolean;
  /** 眨眼不足提醒：持续检测下频率偏低时柔和提醒做完整眨眼（默认关） */
  lowBlinkReminderEnabled: boolean;
  /** 习惯提醒：热敷提醒开关 */
  warmCompressEnabled: boolean;
  /** 热敷提醒间隔（分钟） */
  warmCompressIntervalMin: number;
  /** 悬浮轻提醒（实验性）：可拖动的小浮窗，默认关闭 */
  floatingEnabled: boolean;
  /** 休息预告：到点前 30 秒提前提醒，可跳过/延后（默认开） */
  preNoticeEnabled: boolean;
}

export type MonitorStatus = "idle" | "starting" | "running" | "no-camera" | "error";

interface AppState {
  settings: Settings;
  updateSettings: (patch: Partial<Settings>) => void;
  /** 今日眨眼实时计数：检测事件直接递增，切页时从 IndexedDB 重新初始化，不持久化 */
  liveBlinkCount: number;
  setLiveBlinkCount: (n: number) => void;
  bumpLiveBlink: () => void;
  /** 常驻摄像头检测状态（首页展示，让用户知道检测是否真的在跑） */
  monitorStatus: MonitorStatus;
  setMonitorStatus: (v: MonitorStatus) => void;
  overlayOpen: boolean;
  setOverlayOpen: (v: boolean) => void;
  /** 下次提醒时间戳（Date.now 基准），null = 未排程 */
  nextReminderAt: number | null;
  scheduleNext: () => void;
  /** 连续跳过次数（完成休息/训练则清零）——≥3 次跳过需长按确认 */
  consecutiveSkips: number;
  /** 休息预告期：到点前 30 秒置位，跳过/延后/遮罩弹出时复位 */
  restApproaching: boolean;
  setRestApproaching: (v: boolean) => void;
  /** 桌面模式：Rust 排程快照同步入口（Web 模式不使用） */
  syncSchedule: (nextAt: number | null) => void;
}

export const useAppStore = create<AppState>()(
  persist(
    (set, get) => ({
      settings: {
        intervalMin: 20,
        reminderEnabled: true,
        cameraEnabled: true,
        theme: "dark",
        openBaseline: 0,
        blinkSensitivity: "medium",
        dndEnabled: true,
        whitelist: [],
        overlayScreens: "all",
        extendedTrainingEnabled: false,
        postureEnabled: false,
        continuousBlinkEnabled: false,
        lowBlinkReminderEnabled: false,
        warmCompressEnabled: false,
        warmCompressIntervalMin: 120,
        floatingEnabled: false,
        preNoticeEnabled: true,
      },
      updateSettings: (patch) => set((s) => ({ settings: { ...s.settings, ...patch } })),
      liveBlinkCount: 0,
      setLiveBlinkCount: (n) => set({ liveBlinkCount: n }),
      bumpLiveBlink: () => set((s) => ({ liveBlinkCount: s.liveBlinkCount + 1 })),
      monitorStatus: "idle",
      setMonitorStatus: (v) => set({ monitorStatus: v }),
      overlayOpen: false,
      setOverlayOpen: (v) => set({ overlayOpen: v }),
      nextReminderAt: null,
      scheduleNext: () => {
        const interval = get().settings.intervalMin;
        // 关闭提醒开关时不排程
        if (!get().settings.reminderEnabled) {
          set({ nextReminderAt: null });
          return;
        }
        set({ nextReminderAt: Date.now() + interval * 60_000 });
      },
      syncSchedule: (nextAt) => set({ nextReminderAt: nextAt }),
      consecutiveSkips: 0,
      restApproaching: false,
      setRestApproaching: (v) => set({ restApproaching: v }),
    }),
    {
      name: "keepmyeyes-settings",
      // 只持久化 settings；nextReminderAt 不落盘——刷新后由 App 重新排程
      partialize: (s) => ({ settings: s.settings }),
      // 关键：把持久化数据与默认值合并。老版本 localStorage 的 settings 缺少
      // 后来新增的字段（如 openBaseline / blinkSensitivity），默认浅合并会整体
      // 替换 settings，导致缺失字段为 undefined——设置页 .toFixed() 抛错使整个
      // React 树崩溃白屏。这里逐层合并，新增字段一律回落到默认值。
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as Partial<AppState>;
        return {
          ...current,
          ...p,
          settings: { ...current.settings, ...(p.settings ?? {}) },
        };
      },
    }
  )
);
