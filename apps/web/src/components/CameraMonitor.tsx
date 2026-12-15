import { useCallback, useEffect, useRef, useState } from "react";
import { headPose } from "@keepmyeyes/blink-core";
import { getAllBlinkEvents, saveBlinkEvent } from "../lib/db";
import { useBlinkTracker, type FrameInfo } from "../lib/useBlinkTracker";
import { useAppStore } from "../store";
import { Icon } from "./Icon";

/**
 * 主窗口常驻摄像头监测。两个职责完全解耦、共用一路摄像头流：
 * - 持续眨眼检测（continuousBlinkEnabled）：把 source=monitor 的眨眼事件落库，供首页/统计页统计。
 * - 坐姿/距离提醒（postureEnabled）：仅在角落轻提示，不弹窗（PRD 6.5）。
 * 任一开关打开即开启摄像头；两者都关则彻底停止。needPose 恒为 true，避免开关切换时重建 landmarker。
 */
export function CameraMonitor() {
  const { cameraEnabled, openBaseline, postureEnabled, continuousBlinkEnabled } = useAppStore(
    (s) => s.settings
  );
  const bumpLiveBlink = useAppStore((s) => s.bumpLiveBlink);
  const setLiveBlinkCount = useAppStore((s) => s.setLiveBlinkCount);
  const setMonitorStatus = useAppStore((s) => s.setMonitorStatus);
  const [hint, setHint] = useState<string | null>(null);
  const lastHintAt = useRef(0);
  const distanceWindow = useRef<number[]>([]);

  // liveBlinkCount 是「持续检测实时眨眼数」的唯一权威：只统计 source=monitor。
  // 开启检测时从 DB 读今日 monitor 数作基线（覆盖上次会话），关闭则归零。
  // 关键：基线只算 monitor，绝不能把训练/遮罩来源的眨眼混进来。
  useEffect(() => {
    if (!continuousBlinkEnabled) {
      setLiveBlinkCount(0);
      return;
    }
    let cancelled = false;
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    void getAllBlinkEvents().then((events) => {
      if (cancelled) return;
      const monitorCount = events.filter(
        (e) => e.source === "monitor" && e.timestamp >= start.getTime()
      ).length;
      setLiveBlinkCount(monitorCount);
    });
    return () => {
      cancelled = true;
    };
  }, [continuousBlinkEnabled, cameraEnabled, setLiveBlinkCount]);

  // 只有持续眨眼检测开启时才统计/落库；坐姿提醒不统计眨眼（职责解耦）。
  // 先递增 store 计数让首页即时反映，落库异步进行，刷新/切页后从 IndexedDB 校准。
  const handleEvent = useCallback(
    (ev: Parameters<typeof saveBlinkEvent>[0]) => {
      if (!continuousBlinkEnabled) return;
      bumpLiveBlink();
      void saveBlinkEvent(ev);
    },
    [continuousBlinkEnabled, bumpLiveBlink]
  );

  const showHint = useCallback((msg: string) => {
    const now = performance.now();
    if (now - lastHintAt.current < 60_000) return;
    lastHintAt.current = now;
    setHint(msg);
    setTimeout(() => setHint(null), 8000);
  }, []);

  const handleFrame = useCallback(
    (info: FrameInfo) => {
      // 坐姿/距离提示只在 postureEnabled 开启时处理；关掉后不做任何计算
      if (!postureEnabled) return;
      if (!info.matrix || info.distanceRatio == null) return;
      const { pitch, roll } = headPose(info.matrix);
      if (pitch > 20) {
        showHint("头有点低，注意坐姿");
      } else if (Math.abs(roll) > 15) {
        showHint("头有点歪，注意坐姿");
      }
      const r = info.distanceRatio;
      distanceWindow.current.push(r);
      if (distanceWindow.current.length > 150) distanceWindow.current.shift();
      const win = distanceWindow.current;
      if (win.length >= 60) {
        const sorted = [...win].sort((a, b) => a - b);
        const median = sorted[Math.floor(sorted.length / 2)];
        if (r > median * 1.35) {
          showHint("离屏幕太近了，往后坐一点");
        }
      }
    },
    [postureEnabled, showHint]
  );

  const tracker = useBlinkTracker({
    enabled: (continuousBlinkEnabled || postureEnabled) && cameraEnabled,
    source: "monitor",
    openBaseline,
    onEvent: handleEvent,
    needPose: true,
    onFrame: handleFrame,
  });

  // 把检测状态同步给首页：正在跑 / 摄像头不可用 / 尚未启动，用户一眼可见
  useEffect(() => {
    setMonitorStatus(tracker.status);
  }, [tracker.status, setMonitorStatus]);

  // video 必须真实挂载在 DOM 里（useBlinkTracker 靠它喂帧），
  // 用 1px + opacity 0 藏起来，不影响任何界面。
  return (
    <>
      <video
        ref={tracker.videoRef}
        autoPlay
        muted
        playsInline
        className="pointer-events-none fixed left-0 top-0 h-px w-px opacity-0"
      />
      {hint && (
        <div className="fixed right-4 top-20 z-40 flex items-center gap-2 rounded-xl border border-warn/40 bg-panel px-3.5 py-2 text-xs text-warn shadow-[var(--shadow-hover)]">
          <Icon name="info" size={15} />
          {hint}
        </div>
      )}
    </>
  );
}
