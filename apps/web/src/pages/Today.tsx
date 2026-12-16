import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { motion } from "framer-motion";
import { Button, Card, Chip, SectionTitle } from "../components/ui";
import { Icon } from "../components/Icon";
import { useAppStore } from "../store";
import { getAllBlinkEvents, getAllRestSessions, getAllTrainingRecords } from "../lib/db";

/** 今日概览：环形倒计时 + 数据速览 + 快捷入口 */
export function Today({
  dataVersion,
  onRestNow,
  onOpenTrainings,
  onSkipRest,
  onPostponeRest,
}: {
  dataVersion: number;
  onRestNow: () => void;
  onOpenTrainings: () => void;
  onSkipRest: () => void;
  onPostponeRest: () => void;
}) {
  const { nextReminderAt, settings, overlayOpen, consecutiveSkips, restApproaching } = useAppStore();
  const liveBlinkCount = useAppStore((s) => s.liveBlinkCount);
  const monitorStatus = useAppStore((s) => s.monitorStatus);
  const [now, setNow] = useState(Date.now());
  const [todayTrainBlinks, setTodayTrainBlinks] = useState(0); // 训练/遮罩来源的今日眨眼数
  const [todayTrainings, setTodayTrainings] = useState(0);
  const [todayRests, setTodayRests] = useState(0);
  const continuousOn = settings.continuousBlinkEnabled && settings.cameraEnabled;
  // 今日眨眼 = 全来源总数（monitor 实时/历史 + 训练/遮罩来源）。
  // 此前按检测开关切换数据源，开关一切换数字就从 102 跳到 0，像数据丢了。
  const displayBlinks = liveBlinkCount + todayTrainBlinks;

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const loadBlinks = useCallback(() => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    getAllBlinkEvents().then((blinks) => {
      // 只统计训练/遮罩来源：日常实时监测数由 CameraMonitor 单独维护到
      // liveBlinkCount，二者绝不混用——这正是此前「显示训练数冒充实时数」的根因。
      const trainCount = blinks.filter(
        (e) => e.timestamp >= start.getTime() && e.source !== "monitor"
      ).length;
      setTodayTrainBlinks(trainCount);
    });
  }, []);

  useEffect(() => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const since = start.getTime();
    Promise.all([getAllTrainingRecords(), getAllRestSessions()]).then(([trainings, rests]) => {
      setTodayTrainings(
        trainings.filter((r) => r.timestamp >= since && r.outcome === "completed").length
      );
      // 今日休息只统计真正完成的远眺（20s 自然结束），跳过的不参与计数；
      // skipped 会话仍落库，供统计页完成率分析
      setTodayRests(
        rests.filter((r) => r.timestamp >= since && r.outcome === "completed").length
      );
    });
    loadBlinks();
  }, [dataVersion, loadBlinks]);

  // 注：持续检测的实时眨眼数由 CameraMonitor 单独维护（liveBlinkCount），
  // 这里不再轮询覆盖，避免把训练来源或旧基线混入实时数字。

  const remainMs = nextReminderAt ? nextReminderAt - now : null;
  const intervalMs = settings.intervalMin * 60_000;
  const progress = remainMs != null ? Math.min(1, Math.max(0, 1 - remainMs / intervalMs)) : 0;
  const circumference = 2 * Math.PI * 84;
  // 预告期：到点前 30 秒（桌面由 Rust 事件置位，Web 由轮询置位）
  const approaching = restApproaching && !overlayOpen && settings.reminderEnabled;

  const greeting = useMemo(() => {
    const h = new Date().getHours();
    if (h < 6) return "夜深了";
    if (h < 11) return "早上好";
    if (h < 14) return "中午好";
    if (h < 18) return "下午好";
    return "晚上好";
  }, []);

  const countdownLabel = overlayOpen
    ? "休息中"
    : !settings.reminderEnabled
      ? "已暂停"
      : remainMs == null
        ? "—" // 未排程（遮罩打开/暂停中），不显示误导性的 0
        : approaching || remainMs < 60_000
          ? `${Math.max(1, Math.ceil(remainMs / 1000))}`
          : `${Math.max(0, Math.ceil(remainMs / 60_000))}`;
  const countdownUnit =
    overlayOpen || !settings.reminderEnabled || remainMs == null
      ? ""
      : approaching || remainMs < 60_000
        ? "秒"
        : "分钟";

  const R = 84;
  const SZ = 200;

  return (
    <div className="space-y-5">
      {/* 主视觉：下次休息 */}
      <Card className="relative overflow-hidden !p-6">
        <div className="pointer-events-none absolute -right-16 -top-16 h-52 w-52 rounded-full bg-accent-soft ui-breathe" />
        <div className="relative flex flex-col items-center gap-6 sm:flex-row sm:items-center sm:gap-10">
          {/* 环形倒计时 */}
          <div className="relative shrink-0">
            <svg width={SZ} height={SZ} className="-rotate-90">
              <circle cx={SZ / 2} cy={SZ / 2} r={R} fill="none" stroke="var(--color-line)" strokeWidth="10" />
              <motion.circle
                cx={SZ / 2}
                cy={SZ / 2}
                r={R}
                fill="none"
                stroke={approaching ? "var(--color-warn)" : "var(--color-accent)"}
                strokeWidth="10"
                strokeLinecap="round"
                strokeDasharray={circumference}
                animate={{ strokeDashoffset: circumference * (1 - progress) }}
                transition={{ duration: 0.9, ease: "easeOut" }}
              />
            </svg>
            <div className="absolute inset-0 flex flex-col items-center justify-center">
              <div className="flex items-baseline gap-1.5">
                <span className="text-[42px] font-semibold leading-none tabular-nums tracking-tight">
                  {countdownLabel}
                </span>
                {countdownUnit && <span className="text-sm text-muted">{countdownUnit}</span>}
              </div>
              <span className={`mt-2 text-[11px] tracking-wide ${approaching ? "text-warn" : "text-muted"}`}>
                {overlayOpen
                  ? "正在远眺"
                  : approaching
                    ? "即将休息"
                    : settings.reminderEnabled
                      ? "距离下次休息"
                      : "提醒已关闭"}
              </span>
            </div>
          </div>

          {/* 文案与操作 */}
          <div className="min-w-0 flex-1 text-center sm:text-left">
            <div className="mb-1 flex items-center justify-center gap-2 text-accent sm:justify-start">
              <Icon name="sparkles" size={17} />
              <span className="text-xs font-medium tracking-wide">{greeting}</span>
            </div>
            <h1 className="text-2xl font-semibold tracking-tight">给眼睛一个呼吸的间隙</h1>
            <p className="mt-2 text-sm leading-relaxed text-muted">
              每隔 {settings.intervalMin} 分钟，花 20 秒看向 6 米外的地方。
              <br className="hidden sm:block" />
              现在就可以主动休息一次，或挑一个训练来做。
            </p>
            <div className="mt-5 flex flex-wrap justify-center gap-2.5 sm:justify-start">
              <Button icon="coffee" onClick={onRestNow}>立即休息</Button>
              <Button variant="ghost" icon="book" onClick={onOpenTrainings}>训练库</Button>
            </div>
          </div>
        </div>
      </Card>

      {/* 预告期操作条：到点前 30 秒出现——把选择权交给用户，而不是到点硬弹遮罩 */}
      {approaching && (
        <Card className="!p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-panel2 text-warn">
                <Icon name="bell" size={16} />
              </span>
              <div>
                <p className="text-sm font-medium">马上就要休息了</p>
                <p className="mt-0.5 text-xs leading-relaxed text-muted">
                  正在忙？跳过这一次或稍后再休息，由你决定。
                </p>
              </div>
            </div>
            <div className="flex gap-2.5">
              <Button variant="ghost" icon="clock" onClick={onPostponeRest}>
                延后 5 分钟
              </Button>
              <Button variant="ghost" icon="chevron-right" onClick={onSkipRest}>
                跳过这次
              </Button>
            </div>
          </div>
        </Card>
      )}

      {/* 数据速览：休息次数来自遮罩落库，100% 可靠；眨眼来自摄像头检测 */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <MiniStat icon="eye" label="今日眨眼" value={displayBlinks} unit="次" tone="eye" live={continuousOn && monitorStatus === "running"} />
        <MiniStat icon="coffee" label="今日休息" value={todayRests} unit="次" tone="accent" />
        <MiniStat icon="check" label="完成训练" value={todayTrainings} unit="次" tone="ok" />
        <MiniStat icon="rotate" label="连续跳过" value={consecutiveSkips} unit="次" tone="warn" />
      </div>

      {/* 眨眼数据来源说明：持续检测实时统计，否则只在训练中采集，诚实告知不虚构 */}
      <div className="flex items-center gap-2.5 rounded-xl border border-line bg-panel/60 px-4 py-3">
        <Icon name="eye" size={16} className="shrink-0 text-muted" />
        {continuousOn ? (
          monitorStatus === "running" ? (
            <p className="text-xs leading-relaxed text-muted">
              持续检测已开启，今日日常眨眼 <span className="font-semibold text-fg tabular-nums">{liveBlinkCount}</span> 次（实时统计中）
              <span className="ml-1 inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-ok align-middle" />
            </p>
          ) : monitorStatus === "no-camera" || monitorStatus === "error" ? (
            <p className="text-xs leading-relaxed text-warn">
              摄像头未就绪，实时统计暂不可用。请检查系统摄像头权限后重试。
            </p>
          ) : (
            <p className="text-xs leading-relaxed text-muted">摄像头启动中…</p>
          )
        ) : todayTrainBlinks > 0 ? (
          <p className="text-xs leading-relaxed text-muted">
            今日已记录 <span className="font-semibold text-fg tabular-nums">{todayTrainBlinks}</span> 次眨眼（来自训练）；在设置中开启「持续眨眼检测」可统计全天日常眨眼
          </p>
        ) : (
          <p className="text-xs leading-relaxed text-muted">
            眨眼统计依赖摄像头；在设置中开启「持续眨眼检测」后即可实时统计全天眨眼
          </p>
        )}
      </div>

      {/* 小贴士 */}
      <Card>
        <SectionTitle icon="info">护眼小贴士</SectionTitle>
        <ul className="space-y-2.5">
          {[
            { icon: "eye" as const, text: "完整眨眼能让泪膜均匀铺开，缓解眼干" },
            { icon: "monitor" as const, text: "屏幕顶部略低于视线，距离保持 50–70cm" },
            { icon: "heart" as const, text: "本应用是习惯提醒工具，不构成医疗建议" },
          ].map((tip) => (
            <li key={tip.text} className="flex items-start gap-3 text-sm text-muted">
              <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-panel2 text-accent">
                <Icon name={tip.icon} size={14} />
              </span>
              <span className="leading-relaxed">{tip.text}</span>
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}

function MiniStat({
  icon,
  label,
  value,
  unit,
  tone,
  live = false,
}: {
  icon: "eye" | "check" | "rotate" | "coffee";
  label: string;
  value: number;
  unit: string;
  tone: "accent" | "ok" | "warn" | "eye";
  live?: boolean;
}) {
  const color = { accent: "text-accent", ok: "text-ok", warn: "text-warn", eye: "text-accent" }[tone];
  return (
    <Card hover className="!p-4">
      <div className={`mb-2.5 flex h-8 w-8 items-center justify-center rounded-lg bg-panel2 ${color}`}>
        <Icon name={icon} size={17} />
      </div>
      <div className="flex items-baseline gap-1">
        <span className="text-2xl font-semibold tabular-nums leading-none">{value}</span>
        <span className="text-[11px] text-muted">{unit}</span>
        {live && <span className="ml-0.5 h-1.5 w-1.5 animate-pulse rounded-full bg-ok" />}
      </div>
      <div className="mt-1.5 text-[11px] text-muted">{label}</div>
    </Card>
  );
}
