import { useEffect } from "react";
import { useAppStore } from "../store";
import { getAllBlinkEvents } from "./db";
import { notify } from "./notify";
import { shellIsDndActive, shellPopFloating } from "./shell";
import {
  canRemind,
  clearDetectionStart,
  evaluateLowBlink,
  getDetectionStart,
  markDetectionStart,
  recordReminded,
} from "./lowBlink";

/** 检查周期：60s（低频，避免频繁读库与系统状态查询） */
const CHECK_INTERVAL_MS = 60_000;

/**
 * 眨眼不足提醒调度：仅在「持续检测 + 摄像头 + 提醒开关」全开时运行。
 * 窗口 10 分钟低于 8 次/分 → 柔和通知引导做完整眨眼（2-2-2），
 * 并遵守节流（45min 间隔 / 每日 4 次）、免打扰、遮罩/训练中不打扰。
 */
export function useLowBlinkReminder({
  runningTraining,
}: {
  runningTraining: boolean;
}) {
  const lowBlinkReminderEnabled = useAppStore((s) => s.settings.lowBlinkReminderEnabled);
  const continuousBlinkEnabled = useAppStore((s) => s.settings.continuousBlinkEnabled);
  const cameraEnabled = useAppStore((s) => s.settings.cameraEnabled);
  const floatingEnabled = useAppStore((s) => s.settings.floatingEnabled);
  const overlayOpen = useAppStore((s) => s.overlayOpen);

  const detecting = continuousBlinkEnabled && cameraEnabled;

  // 维护检测起始时刻：开启时记录，关闭时清除（开关抖动不重置）
  useEffect(() => {
    if (detecting) markDetectionStart();
    else clearDetectionStart();
  }, [detecting]);

  useEffect(() => {
    if (!lowBlinkReminderEnabled || !detecting) return;

    const check = async () => {
      // 遮罩中 / 训练中 / 页面不可见 → 不打扰
      if (overlayOpen || runningTraining) return;
      if (typeof document !== "undefined" && document.hidden) return;
      try {
        // 免打扰（全屏 / 麦克风 / 空闲 / 白名单应用）
        if (await shellIsDndActive()) return;
        if (!canRemind(Date.now())) return;

        const events = await getAllBlinkEvents();
        const verdict = evaluateLowBlink(events, Date.now(), getDetectionStart());
        if (!verdict.eligible || !verdict.low || verdict.rate == null) return;

        recordReminded(Date.now());
        if (floatingEnabled) {
          // 浮窗开着时用它展开提醒（更柔和），避免系统通知双重打扰。
          await shellPopFloating(
            "该眨眼了",
            `最近约 ${Math.round(verdict.rate)} 次/分 · 试试 2-2-2`
          );
        } else {
          await notify(
            "该眨眨眼了",
            `最近 10 分钟约 ${Math.round(verdict.rate)} 次/分（放松时约 15）。试试完整眨眼：轻闭 2 秒 → 再闭 2 秒 → 紧闭 2 秒。`
          );
        }
      } catch {
        // 通知失败不影响主流程
      }
    };

    // 启动后先不立即打扰：等一个检查周期，让判定窗口/节流状态就绪
    const timer = setInterval(() => void check(), CHECK_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [lowBlinkReminderEnabled, detecting, floatingEnabled, overlayOpen, runningTraining]);
}
