import { AnimatePresence, motion } from "framer-motion";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Icon } from "./Icon";
import { useAppStore } from "../store";
import { saveRestSession } from "../lib/db";
import { isDesktopShell, shellGetSkipCount } from "../lib/shell";

const OVERLAY_MS = 20_000; // 20-20-20：远眺 20s
const LONG_PRESS_MS = 1500; // 连续跳过 ≥3 次后需长按确认

/** 遮罩结束结果（完成/跳过 + 实际停留时长），供上层更新跳过计数与落库 */
export interface RestOutcome {
  completed: boolean;
  durationSec: number;
}

/** 环境自适应：19:00–7:00 用夜间深灰，其余白天深灰；浅色主题下走浅灰 */
function overlayTheme(): "day" | "night" {
  const h = new Date().getHours();
  return h >= 19 || h < 7 ? "night" : "day";
}

/**
 * 全屏提醒遮罩（PRD 规范：中性深灰，禁纯白纯黑/大绿大黄，400ms 淡入淡出）。
 * 规范内精致化：留白节奏、焦点呼吸、倒计时 Font Feature、长按进度反馈。
 * 20s 自然结束 = completed；跳过 = skipped（≥3 连续跳过后需长按确认）。
 */
export function Overlay({
  onDone,
  authoritative = true,
  startAt,
}: {
  onDone: (outcome: RestOutcome) => void;
  /** 是否为权威窗口：双屏时只有 overlay-0 落库休息会话（其余窗口纯展示防双计） */
  authoritative?: boolean;
  /** 本轮遮罩周期起点（epoch ms，Rust overlay-shown 事件下发）：双屏倒计时对齐 */
  startAt?: number;
}) {
  const [left, setLeft] = useState(OVERLAY_MS);
  const consecutiveSkips = useAppStore((s) => s.consecutiveSkips);
  const theme = useAppStore((s) => s.settings.theme);
  const needLongPress = consecutiveSkips >= 3;
  const [holdProgress, setHoldProgress] = useState(0);
  const holdTimer = useRef(0);
  const holdStart = useRef(0);
  const envTheme = useMemo(overlayTheme, []);
  // 周期起点统一用墙钟 epoch：Rust overlay-shown 事件对齐双屏起点；
  // 组件按 cycleKey 重挂载，ref 初始值即本轮起点。
  const t0 = useRef(startAt ?? Date.now());
  const doneOnce = useRef(false);

  // 桌面遮罩是独立窗口、store 不共享：必须自己订阅 Rust 的 skip-changed，
  // 否则 consecutiveSkips 恒为 0，"连续跳过≥3需长按"在桌面模式永远不触发。
  useEffect(() => {
    if (!isDesktopShell()) return;
    // 先主动拉当前值：遮罩窗口每次挂载 consecutiveSkips 都是内存初始值，
    // 只订阅事件拿不到"已经在 Rust 累加到 2"的历史状态 → 第 3 次跳过不会触发长按
    void shellGetSkipCount().then((n) =>
      useAppStore.setState({ consecutiveSkips: n })
    );
    let unlisten: (() => void) | null = null;
    import("@tauri-apps/api/event").then(({ listen }) => {
      listen<number>("skip-changed", (e) =>
        useAppStore.setState({ consecutiveSkips: e.payload })
      ).then((f) => (unlisten = f));
    });
    return () => unlisten?.();
  }, []);

  /** 统一结束出口：防重复上报 + 落库休息会话 + 通知主窗口刷新 */
  const finish = useCallback(
    (completed: boolean) => {
      if (doneOnce.current) return;
      doneOnce.current = true;
      const durationSec = Math.max(1, Math.round((Date.now() - t0.current) / 1000));
      const outcome: RestOutcome = { completed, durationSec };

      // 完成/跳过都落库：skipped 供统计页完成率分析与趋势校准。
      // 注意「今日休息」的展示口径只统计 completed（跳过不计入次数），
      // 数据层保留双状态是刻意的，不要在这里过滤。
      // 非权威窗口（双屏的 overlay-1+）只做展示，绝不落库，防止一次休息存两条。
      if (authoritative) {
        void saveRestSession({
          timestamp: Date.now(),
          outcome: completed ? "completed" : "skipped",
          durationSec,
          source: isDesktopShell() ? "desktop" : "web",
        }).then(() => {
          // 桌面：Rust 广播给主窗口；Web：本窗口自定义事件
          if (isDesktopShell()) {
            void import("@tauri-apps/api/event").then(({ emit }) => emit("rest-changed"));
          } else {
            window.dispatchEvent(new Event("rest-changed"));
          }
        });
      }

      onDone(outcome);
    },
    [onDone, authoritative]
  );

  useEffect(() => {
    let raf = 0;
    const tick = () => {
      const remain = OVERLAY_MS - (Date.now() - t0.current);
      if (remain <= 0) {
        finish(true);
        return;
      }
      setLeft(remain);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [finish]);

  const stopHold = useCallback(() => {
    cancelAnimationFrame(holdTimer.current);
    setHoldProgress(0);
  }, []);

  const startHold = useCallback(() => {
    if (!needLongPress) {
      finish(false);
      return;
    }
    holdStart.current = performance.now();
    const tick = () => {
      const p = Math.min(1, (performance.now() - holdStart.current) / LONG_PRESS_MS);
      if (p >= 1) {
        stopHold();
        finish(false);
        return;
      }
      setHoldProgress(p);
      holdTimer.current = requestAnimationFrame(tick);
    };
    holdTimer.current = requestAnimationFrame(tick);
  }, [needLongPress, finish, stopHold]);

  const seconds = Math.ceil(left / 1000);
  const progress = left / OVERLAY_MS;
  // 进度环几何：半径 108、周长常量；端点光点位置随进度顺时针移动（起点 12 点方向）
  const RING_R = 108;
  const RING_C = 2 * Math.PI * RING_R;
  const dotAngle = progress * 2 * Math.PI;

  return (
    <motion.div
      className="overlay-surface fixed inset-0 z-50 flex flex-col items-center justify-center px-6"
      data-theme={theme === "light" ? "light" : envTheme}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.4, ease: "easeInOut" }}
    >
      {/* 远处焦点：小面积品牌色点缀，缓动呼吸 */}
      <motion.div
        className="h-2.5 w-2.5 rounded-full"
        style={{ background: "var(--overlay-brand)" }}
        animate={{ scale: [1.15, 0.85, 1.15], opacity: [0.9, 0.55, 0.9] }}
        transition={{ duration: 5, repeat: Infinity, ease: "easeInOut" }}
      />

      {/* 倒计时：进度环随时间收缩 + 端点光点 + 呼吸底环 + 大数字 */}
      <div className="relative mt-10 flex h-60 w-60 items-center justify-center">
        {/* 呼吸底环：缓慢吞吐，给静态画面生命力（配合"深呼吸"引导） */}
        <motion.div
          className="absolute h-52 w-52 rounded-full"
          style={{ border: "1px solid var(--overlay-brand)", opacity: 0.12 }}
          animate={{ scale: [1, 1.09, 1], opacity: [0.05, 0.16, 0.05] }}
          transition={{ duration: 6, repeat: Infinity, ease: "easeInOut" }}
        />
        <svg className="absolute inset-0 -rotate-90" width="240" height="240" viewBox="0 0 240 240">
          <defs>
            <linearGradient id="ringGradient" x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="var(--overlay-brand)" />
              <stop offset="100%" stopColor="var(--overlay-brand)" stopOpacity="0.55" />
            </linearGradient>
          </defs>
          {/* 轨道底环 */}
          <circle cx="120" cy="120" r={RING_R} fill="none"
            stroke="var(--overlay-text-secondary)" strokeOpacity="0.15" strokeWidth="3" />
          {/* 进度环：rAF 每帧直驱，无 CSS transition 滞后；随剩余时间从满收缩到空 */}
          <circle cx="120" cy="120" r={RING_R} fill="none"
            stroke="url(#ringGradient)" strokeWidth="3.5" strokeLinecap="round"
            strokeDasharray={RING_C} strokeDashoffset={RING_C * (1 - progress)} />
        </svg>
        {/* 端点光点：跟随进度弧末端，随呼吸微缩放 */}
        <motion.div
          className="absolute"
          style={{
            // SVG 起点经 -rotate-90 落在 12 点方向；末端相对 12 点顺时针 progress 圈
            left: `calc(50% + ${RING_R * Math.sin(dotAngle)}px)`,
            top: `calc(50% - ${RING_R * Math.cos(dotAngle)}px)`,
            width: 9, height: 9, marginLeft: -4.5, marginTop: -4.5,
            borderRadius: "50%", background: "var(--overlay-brand)",
            boxShadow: "0 0 12px 2px color-mix(in srgb, var(--overlay-brand) 45%, transparent)",
          }}
          animate={{ scale: [1, 1.35, 1] }}
          transition={{ duration: 2.4, repeat: Infinity, ease: "easeInOut" }}
        />
        {/* 大数字：每秒切换时轻微呼吸，tabular-nums 防跳动 */}
        <motion.div
          key={seconds}
          initial={{ opacity: 0.55, scale: 0.94 }}
          animate={{ opacity: 1, scale: 1 }}
          transition={{ duration: 0.35, ease: "easeOut" }}
          className="text-[80px] font-light leading-none"
          style={{ color: "var(--overlay-text-countdown)", fontVariantNumeric: "tabular-nums" }}
        >
          {seconds}
        </motion.div>
      </div>

      <p
        className="mt-8 text-center text-base tracking-wide"
        style={{ color: "var(--overlay-text-primary)" }}
      >
        看向 6 米外的物体，让眼睛休息一下
      </p>
      <p className="mt-2 text-xs" style={{ color: "var(--overlay-text-secondary)" }}>
        放松肩颈，缓慢深呼吸
      </p>

      {/* 跳过：低调；长按时品牌色进度填充 */}
      <div
        className="relative mt-12 overflow-hidden rounded-xl"
        style={{ background: "color-mix(in srgb, var(--overlay-text-secondary) 12%, transparent)" }}
      >
        <button
          className="relative z-10 flex w-40 items-center justify-center gap-2 px-5 py-2.5 text-sm font-medium select-none"
          style={{ color: "var(--overlay-text-secondary)" }}
          onPointerDown={startHold}
          onPointerUp={stopHold}
          onPointerLeave={stopHold}
          type="button"
        >
          {needLongPress && <Icon name="shield" size={15} />}
          {needLongPress ? "长按跳过" : "跳过"}
        </button>
        {holdProgress > 0 && (
          <div
            className="absolute inset-y-0 left-0"
            style={{
              width: `${holdProgress * 100}%`,
              background: "var(--overlay-brand)",
              opacity: 0.28,
            }}
          />
        )}
      </div>

      <p className="mt-10 text-xs" style={{ color: "var(--overlay-text-secondary)", opacity: 0.65 }}>
        如有不适请停止
      </p>
    </motion.div>
  );
}

/** 遮罩挂载动画容器 */
export function OverlayHost({ open, children }: { open: boolean; children: ReactNode }) {
  return <AnimatePresence>{open ? children : null}</AnimatePresence>;
}
