import { useCallback, useRef, useState } from "react";
import { headPose } from "@keepmyeyes/blink-core";
import { saveBlinkEvent } from "../lib/db";
import { useBlinkTracker, type FrameInfo } from "../lib/useBlinkTracker";
import { useAppStore } from "../store";
import { Icon } from "./Icon";

/**
 * 习惯提醒：屏幕距离 + 坐姿/头前倾（桌面/浏览器主窗口常驻摄像头检测，默认关）。
 * 只在页面角落浮动 chip 提示，不弹窗不遮罩（PRD 6.5）。
 * 提示节流：同类提示 60s 内不重复。
 */
export function PostureWatcher() {
  const { cameraEnabled, openBaseline, postureEnabled } = useAppStore((s) => s.settings);
  const [hint, setHint] = useState<string | null>(null);
  const lastHintAt = useRef(0);
  const distanceWindow = useRef<number[]>([]);

  const handleEvent = useCallback((ev: Parameters<typeof saveBlinkEvent>[0]) => {
    void saveBlinkEvent(ev);
  }, []);

  const showHint = useCallback((msg: string) => {
    const now = performance.now();
    if (now - lastHintAt.current < 60_000) return;
    lastHintAt.current = now;
    setHint(msg);
    setTimeout(() => setHint(null), 8000);
  }, []);

  const handleFrame = useCallback(
    (info: FrameInfo) => {
      if (!info.matrix || info.distanceRatio == null) return;
      // 坐姿：pitch>20°（低头）/ |roll|>15°（侧倾）——经验阈值，spec 6.4 待实测微调
      const { pitch, roll } = headPose(info.matrix);
      if (pitch > 20) {
        showHint("头有点低，注意坐姿");
      } else if (Math.abs(roll) > 15) {
        showHint("头有点歪，注意坐姿");
      }
      // 屏幕距离：眼角距跨度 vs 最近 ~5s 滚动中位数（自标定），>1.35× = 太近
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
    [showHint]
  );

  useBlinkTracker({
    enabled: postureEnabled && cameraEnabled,
    source: "monitor",
    openBaseline,
    onEvent: handleEvent,
    needPose: true,
    onFrame: handleFrame,
  });

  if (!hint) return null;
  return (
    <div className="fixed right-4 top-20 z-40 flex items-center gap-2 rounded-xl border border-warn/40 bg-panel px-3.5 py-2 text-xs text-warn shadow-[var(--shadow-hover)]">
      <Icon name="info" size={15} />
      {hint}
    </div>
  );
}
