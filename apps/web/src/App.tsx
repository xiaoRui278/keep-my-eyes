import { useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence } from "framer-motion";
import type { TrainingDefinition } from "@keepmyeyes/training-core";
import { Overlay, OverlayHost, type RestOutcome } from "./components/Overlay";
import { TrainingRunner, TrainingRunnerHost } from "./components/TrainingRunner";
import { Today } from "./pages/Today";
import { Trainings } from "./pages/Trainings";
import { Stats } from "./pages/Stats";
import { Settings } from "./pages/Settings";
import { getAllRestSessions, saveDndRecord } from "./lib/db";
import { notify } from "./lib/notify";
import { useLowBlinkReminder } from "./lib/useLowBlinkReminder";
import { CameraMonitor } from "./components/CameraMonitor";
import { Icon, type IconName } from "./components/Icon";
import {
  isDesktopShell,
  shellGetSchedule,
  shellHideFloating,
  shellOnFloatingEvent,
  shellOnRestApproaching,
  shellOnScheduleChanged,
  shellOverlayDone,
  shellShowFloating,
  shellSetDndConfig,
  shellSetInterval,
  shellSetRemindersEnabled,
  shellSetPreNotice,
  shellSetFloatingState,
  shellSetFloatingDetectEnabled,
  shellSetFloatingCount,
  shellSetFloatingRestCount,
  shellSkipRest,
  shellPostponeRest,
  shellTriggerRestNow,
} from "./lib/shell";
import { useAppStore } from "./store";

type Tab = "today" | "trainings" | "stats" | "settings";

const TABS: { id: Tab; label: string; icon: IconName }[] = [
  { id: "today", label: "今日", icon: "sparkles" },
  { id: "trainings", label: "训练", icon: "activity" },
  { id: "stats", label: "统计", icon: "bar-chart" },
  { id: "settings", label: "设置", icon: "settings" },
];

/** 入口：遮罩窗口与主窗口分流（本组件无 hook，保证各窗口 hook 顺序独立） */
export function App() {
  if (location.hash === "#/overlay") return <OverlayWindow />;
  return <MainApp />;
}

/** 遮罩窗口内容：Tauri 遮罩用；Web 模式不会走到这里。纯 UI，不碰摄像头。
 * 结束先播淡出动画再 invoke overlay_done（Rust 藏窗+重排）。 */
function OverlayWindow() {
  const { setOverlayOpen, scheduleNext } = useAppStore();
  const [uiVisible, setUiVisible] = useState(true);
  // 淡出是异步的：先把结束结果存住，onExitComplete 时再带给 Rust 做权威计数
  const outcomeRef = useRef<RestOutcome | null>(null);

  // 遮罩窗口 body 透明，由 .overlay-surface 自带底色覆盖
  useEffect(() => {
    document.body.style.background = "transparent";
  }, []);

  const done = useCallback((outcome: RestOutcome) => {
    outcomeRef.current = outcome;
    setUiVisible(false);
  }, []);

  return (
    <AnimatePresence
      onExitComplete={() => {
        if (isDesktopShell()) {
          void shellOverlayDone(outcomeRef.current?.completed ?? true);
        } else {
          setOverlayOpen(false);
          scheduleNext();
        }
      }}
    >
      {uiVisible ? <Overlay onDone={done} /> : null}
    </AnimatePresence>
  );
}

function MainApp() {
  const [tab, setTab] = useState<Tab>("today");
  const [runningTraining, setRunningTraining] = useState<TrainingDefinition | null>(null);
  const { settings, overlayOpen, setOverlayOpen, scheduleNext } = useAppStore();
  const [desktop] = useState(() => isDesktopShell());
  // 休息落库后触发统计页/首页重读（桌面遮罩是独立窗口，主窗口需要被动刷新）
  const [dataVersion, setDataVersion] = useState(0);

  // 眨眼不足提醒：持续检测下频率偏低时引导完整眨眼（内部做门控与节流）
  useLowBlinkReminder({ runningTraining: runningTraining != null });

  useEffect(() => {
    const refresh = () => setDataVersion((v) => v + 1);
    if (desktop) {
      let unlisten: (() => void) | null = null;
      import("@tauri-apps/api/event").then(({ listen }) => {
        listen("rest-changed", refresh).then((f) => (unlisten = f));
      });
      return () => unlisten?.();
    }
    window.addEventListener("rest-changed", refresh);
    return () => window.removeEventListener("rest-changed", refresh);
  }, [desktop]);

  // 主题（settings.theme → html class）
  useEffect(() => {
    const el = document.documentElement;
    el.classList.toggle("dark", settings.theme === "dark");
    el.classList.toggle("light", settings.theme === "light");
  }, [settings.theme]);

  // 桌面模式：排程权威在 Rust——事件即时更新 + 3s 轮询兜底。
  // 只靠事件会在启动时序竞态下永久丢状态：挂载时 get_schedule 快照可能
  // 取到 next_at=null（Rust 首个 tick 尚未排程），而设置回推触发的
  // schedule-changed 事件又可能早于监听器异步注册完成被丢失——
  // 之后没有任何重试，倒计时永远显示「—」。轮询兜底保证 ≤3s 内自愈。
  useEffect(() => {
    if (!desktop) return;
    const pull = () => {
      void shellGetSchedule().then((s) => {
        if (s) useAppStore.getState().syncSchedule(s.next_at);
      });
    };
    pull();
    const poll = setInterval(pull, 3000);
    const un = shellOnScheduleChanged((s) => {
      useAppStore.getState().syncSchedule(s.next_at);
      // 排程快照变化（跳过/延后重排、遮罩打开 next_at=null）都意味着预告期结束
      useAppStore.getState().setRestApproaching(false);
    });
    return () => {
      clearInterval(poll);
      un.then((f) => f());
    };
  }, [desktop]);

  useEffect(() => {
    if (!desktop) return;
    void shellSetInterval(settings.intervalMin);
  }, [desktop, settings.intervalMin]);

  useEffect(() => {
    if (!desktop) return;
    void shellSetRemindersEnabled(settings.reminderEnabled);
  }, [desktop, settings.reminderEnabled]);

  // 休息预告开关同步（预告期给用户跳过/延后的窗口，而不是到点硬弹遮罩）
  useEffect(() => {
    if (!desktop) return;
    void shellSetPreNotice(settings.preNoticeEnabled);
  }, [desktop, settings.preNoticeEnabled]);

  // 休息预告：Rust 到点前 30s 触发；遮罩弹出时自动复位
  useEffect(() => {
    if (!desktop) return;
    let off: (() => void) | null = null;
    void shellOnRestApproaching(() => {
      useAppStore.getState().setRestApproaching(true);
    }).then((fn) => (off = fn));
    return () => off?.();
  }, [desktop]);

  useEffect(() => {
    if (overlayOpen) useAppStore.getState().setRestApproaching(false);
  }, [overlayOpen]);

  useEffect(() => {
    if (!desktop) return;
    void shellSetDndConfig(settings.dndEnabled, settings.whitelist, settings.overlayScreens);
  }, [desktop, settings.dndEnabled, settings.whitelist, settings.overlayScreens]);

  // 悬浮轻提醒开关（实验性）：打开显示原生浮窗，关闭隐藏
  useEffect(() => {
    if (!desktop) return;
    if (settings.floatingEnabled) void shellShowFloating();
    else void shellHideFloating();
  }, [desktop, settings.floatingEnabled]);

  // 浮窗机器人状态：休息中 > 提醒 > 检测中 > 待机。
  // 提醒态由原生 pop 自己设置并在 6 秒后回落，这里只负责常态三态。
  const monitorStatus = useAppStore((s) => s.monitorStatus);
  useEffect(() => {
    if (!desktop || !settings.floatingEnabled) return;
    if (overlayOpen) {
      void shellSetFloatingState(3); // 休息：闭眼打盹
    } else if (monitorStatus === "running") {
      void shellSetFloatingState(1); // 检测中：呼吸摆天线
    } else {
      void shellSetFloatingState(0); // 待机：慢眨眼
    }
  }, [desktop, settings.floatingEnabled, overlayOpen, monitorStatus]);

  // 实时检测开关 → 浮窗切换按钮（eye / eye.slash）。设置页与浮窗按钮共用同一设置项，
  // 无论从哪里改，这里都会把最新状态同步给原生按钮。
  const continuousBlinkEnabled = useAppStore((s) => s.settings.continuousBlinkEnabled);
  useEffect(() => {
    if (!desktop) return;
    void shellSetFloatingDetectEnabled(continuousBlinkEnabled);
  }, [desktop, continuousBlinkEnabled]);

  // 浮窗数据格：今日实时眨眼数 + 今日休息数（休息落库后 dataVersion 递增触发刷新）
  const liveBlinkCount = useAppStore((s) => s.liveBlinkCount);
  useEffect(() => {
    if (!desktop || !settings.floatingEnabled) return;
    void shellSetFloatingCount(liveBlinkCount);
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    void getAllRestSessions().then((rests) =>
      shellSetFloatingRestCount(rests.filter((r) => r.timestamp >= start.getTime()).length)
    );
  }, [desktop, settings.floatingEnabled, liveBlinkCount, dataVersion]);

  /** 跳过本轮休息：桌面走 Rust 权威（计数+重排），Web 本地计数并重排 */
  const skipRest = useCallback(() => {
    if (isDesktopShell()) {
      void shellSkipRest();
    } else {
      const { consecutiveSkips } = useAppStore.getState();
      useAppStore.setState({ consecutiveSkips: consecutiveSkips + 1 });
      scheduleNext();
    }
    useAppStore.getState().setRestApproaching(false);
  }, [scheduleNext]);

  /** 延后本轮休息 5 分钟：不计跳过，新时间点前仍会预告 */
  const postponeRest = useCallback(() => {
    if (isDesktopShell()) {
      void shellPostponeRest(5);
    } else {
      const { nextReminderAt } = useAppStore.getState();
      if (nextReminderAt) {
        useAppStore.setState({ nextReminderAt: nextReminderAt + 5 * 60_000 });
      }
    }
    useAppStore.getState().setRestApproaching(false);
  }, []);

  // 原生浮窗按钮：「立即休息」「跳过这次」走权威入口；「关闭」同步关掉设置开关
  useEffect(() => {
    if (!desktop) return;
    let off: (() => void) | null = null;
    void shellOnFloatingEvent((event) => {
      if (event === "rest-now") void shellTriggerRestNow();
      else if (event === "skip") void skipRest();
      else if (event === "toggle-detect") {
        // 状态徽标点击：翻转持续眨眼检测。CameraMonitor 订阅该设置自动启停摄像头，
        // monitorStatus 变化又回流到浮窗徽标文案（待机↔检测中），无需在此直接操作浮窗。
        const cur = useAppStore.getState().settings.continuousBlinkEnabled;
        useAppStore.getState().updateSettings({ continuousBlinkEnabled: !cur });
      } else useAppStore.getState().updateSettings({ floatingEnabled: false });
    }).then((fn) => (off = fn));
    return () => off?.();
  }, [desktop, skipRest]);

  // Rust 权威跳过计数 → 主窗口 UI（长按确认阈值判断用）
  useEffect(() => {
    if (!desktop) return;
    let unlisten: (() => void) | null = null;
    import("@tauri-apps/api/event").then(({ listen }) => {
      listen<number>("skip-changed", (e) =>
        useAppStore.setState({ consecutiveSkips: e.payload })
      ).then((f) => (unlisten = f));
    });
    return () => unlisten?.();
  }, [desktop]);

  // 热敷提醒：定时系统通知（PRD 6.5；桌面通知插件 / Web Notification API）
  useEffect(() => {
    if (!settings.warmCompressEnabled) return;
    const nextWarmAt = { current: Date.now() + settings.warmCompressIntervalMin * 60_000 };
    const timer = setInterval(() => {
      if (Date.now() >= nextWarmAt.current) {
        void notify("热敷提醒", "热敷眼睑 10 分钟，改善睑板腺功能。软件只做提醒，不替代热敷工具。");
        nextWarmAt.current = Date.now() + settings.warmCompressIntervalMin * 60_000;
      }
    }, 30_000);
    return () => clearInterval(timer);
  }, [settings.warmCompressEnabled, settings.warmCompressIntervalMin]);

  // 首次挂载排程提醒（Web 模式；桌面模式由 Rust 负责且启动即排程）
  useEffect(() => {
    if (desktop) return;
    if (useAppStore.getState().nextReminderAt == null) scheduleNext();
  }, [desktop, scheduleNext]);

  // 提醒定时器：1s 轮询——仅 Web 模式（桌面模式 Rust 定时器直接弹遮罩窗口）。
  // 开启预告时：到点前 30s 先进入预告期（首页可跳过/延后），到点无人处理才弹遮罩。
  useEffect(() => {
    if (desktop) return;
    const timer = setInterval(() => {
      const st = useAppStore.getState();
      const { nextReminderAt, overlayOpen: open, settings: s, restApproaching } = st;
      if (!s.reminderEnabled || open || !nextReminderAt) return;
      if (runningTraining) return; // 训练中不打扰
      const remain = nextReminderAt - Date.now();
      if (s.preNoticeEnabled && remain > 0 && remain <= 30_000 && !restApproaching) {
        st.setRestApproaching(true);
        return;
      }
      if (Date.now() >= nextReminderAt) {
        st.setRestApproaching(false);
        setOverlayOpen(true);
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [desktop, setOverlayOpen, runningTraining]);

  /** 遮罩结束（完成或跳过）：排下一次 + 连续跳过计数 */
  const closeOverlay = useCallback(
    (outcome: RestOutcome) => {
      const { consecutiveSkips } = useAppStore.getState();
      useAppStore.setState({
        consecutiveSkips: outcome.completed ? 0 : consecutiveSkips + 1,
      });
      setOverlayOpen(false);
      scheduleNext();
    },
    [setOverlayOpen, scheduleNext]
  );

  /** 主动休息：桌面走 Rust 权威弹窗，Web 直接开遮罩 */
  const restNow = useCallback(() => {
    if (isDesktopShell()) void shellTriggerRestNow();
    else setOverlayOpen(true);
  }, [setOverlayOpen]);

  // 桌面模式：免打扰抑制事件落库
  useEffect(() => {
    if (!desktop) return;
    let unlisten: (() => void) | null = null;
    import("@tauri-apps/api/event").then(({ listen }) => {
      listen<{ timestamp: number; reason: string; app: string }>(
        "dnd-suppressed",
        (e) => void saveDndRecord(e.payload)
      ).then((f) => (unlisten = f));
    });
    return () => unlisten?.();
  }, [desktop]);

  return (
    <div className="min-h-full pb-8">
      <header className="sticky top-0 z-40 border-b border-line bg-bg/85 backdrop-blur-xl">
        <div className="mx-auto flex max-w-3xl items-center justify-between gap-4 px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-accent text-[#0c1a13] shadow-[0_4px_14px_color-mix(in_srgb,var(--color-accent)_35%,transparent)]">
              <Icon name="eye" size={21} strokeWidth={2} />
            </div>
            <div className="leading-tight">
              <div className="text-[15px] font-semibold tracking-wide">护眼之伴</div>
              <div className="text-[10px] tracking-[0.12em] text-muted">KEEP MY EYES</div>
            </div>
          </div>
          <nav className="flex items-center gap-1 rounded-2xl border border-line bg-panel/70 p-1">
            {TABS.map((t) => {
              const active = tab === t.id;
              return (
                <button
                  key={t.id}
                  onClick={() => setTab(t.id)}
                  aria-current={active ? "page" : undefined}
                  className={`flex items-center gap-1.5 rounded-xl px-3 py-2 text-[13px] font-medium transition-all ${
                    active
                      ? "bg-accent-soft text-accent shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_22%,transparent)]"
                      : "text-muted hover:bg-panel2 hover:text-fg"
                  }`}
                >
                  <Icon name={t.icon} size={16} />
                  <span className="hidden sm:inline">{t.label}</span>
                </button>
              );
            })}
          </nav>
        </div>
      </header>

      {/* 常驻监测：持续眨眼统计 + 屏幕距离/坐姿提醒（各自独立开关，默认关） */}
      <CameraMonitor />

      <main className="mx-auto max-w-3xl px-5 py-7">
        {tab === "today" && (
          <Today
            dataVersion={dataVersion}
            onRestNow={restNow}
            onOpenTrainings={() => setTab("trainings")}
            onSkipRest={skipRest}
            onPostponeRest={postponeRest}
          />
        )}
        {tab === "trainings" && (
          <Trainings
            onStart={(t) => {
              setRunningTraining(t);
              setOverlayOpen(false);
            }}
          />
        )}
        {tab === "stats" && <Stats dataVersion={dataVersion} />}
        {tab === "settings" && <Settings />}
      </main>

      <OverlayHost open={overlayOpen}>
        <Overlay onDone={closeOverlay} />
      </OverlayHost>

      <TrainingRunnerHost open={!!runningTraining}>
        {runningTraining && (
          <TrainingRunner
            training={runningTraining}
            cameraEnabled={settings.cameraEnabled}
            openBaseline={settings.openBaseline}
            onExit={() => setRunningTraining(null)}
          />
        )}
      </TrainingRunnerHost>
    </div>
  );
}
