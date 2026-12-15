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
}: {
  dataVersion: number;
  onRestNow: () => void;
  onOpenTrainings: () => void;
}) {
  const { nextReminderAt, settings, overlayOpen, consecutiveSkips } = useAppStore();
  const liveBlinkCount = useAppStore((s) => s.liveBlinkCount);
  const setLiveBlinkCount = useAppStore((s) => s.setLiveBlinkCount);
  const monitorStatus = useAppStore((s) => s.monitorStatus);
  const [now, setNow] = useState(Date.now());
  const [todayBlinks, setTodayBlinks] = useState(0);
  const [todayTrainings, setTodayTrainings] = useState(0);
  const [todayRests, setTodayRests] = useState(0);
  const blinkBaseReady = useRef(false);
  const continuousOn = settings.continuousBlinkEnabled && settings.cameraEnabled;
  // 检测开着时优先显示事件直达的实时计数；DB 轮询值兜底（跨来源/刷新校准）
  const displayBlinks = continuousOn ? Math.max(liveBlinkCount, todayBlinks) : todayBlinks;

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const loadBlinks = useCallback(() => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    getAllBlinkEvents().then((blinks) => {
      const todayCount = blinks.filter((e) => e.timestamp >= start.getTime()).length;
      setTodayBlinks(todayCount);
      // 检测开启后的首次读取作为实时计数基线；之后只由检测事件递增，
      // 避免每轮轮询把实时数字拽回旧值。切走再回来会重新校准。
      const s = useAppStore.getState();
      if (
        s.settings.continuousBlinkEnabled &&
        s.settings.cameraEnabled &&
        !blinkBaseReady.current
      ) {
        blinkBaseReady.current = true;
        s.setLiveBlinkCount(todayCount);
      }
    });
  }, [setLiveBlinkCount]);

  useEffect(() => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const since = start.getTime();
    Promise.all([getAllTrainingRecords(), getAllRestSessions()]).then(([trainings, rests]) => {
      setTodayTrainings(
        trainings.filter((r) => r.timestamp >= since && r.outcome === "completed").length
      );
      // 每次远眺结束（完成/跳过）都算一次休息——100% 可靠，不依赖摄像头
      setTodayRests(rests.filter((r) => r.timestamp >= since).length);
    });
    loadBlinks();
  }, [dataVersion, loadBlinks]);

  // 持续检测开启时：首次从 DB 取基线，之后靠事件直达计数即时更新；
  // 低频轮询只做跨来源校准，不再覆盖实时数字。
  useEffect(() => {
    if (!continuousOn) {
      blinkBaseReady.current = false;
      return;
    }
    loadBlinks();
    const t = setInterval(loadBlinks, 1500);
    return () => clearInterval(t);
  }, [continuousOn, loadBlinks]);

  const remainMs = nextReminderAt ? nextReminderAt - now : null;
  const intervalMs = settings.intervalMin * 60_000;
  const progress = remainMs != null ? Math.min(1, Math.max(0, 1 - remainMs / intervalMs)) : 0;
  const circumference = 2 * Math.PI * 84;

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
      : remainMs != null && remainMs < 60_000
        ? `${Math.max(1, Math.ceil(remainMs / 1000))}`
        : `${Math.max(0, Math.ceil((remainMs ?? 0) / 60_000))}`;
  const countdownUnit = overlayOpen || !settings.reminderEnabled ? "" : remainMs != null && remainMs < 60_000 ? "秒" : "分钟";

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
                stroke="var(--color-accent)"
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
              <span className="mt-2 text-[11px] tracking-wide text-muted">
                {overlayOpen ? "正在远眺" : settings.reminderEnabled ? "距离下次休息" : "提醒已关闭"}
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
              持续检测已开启，正在实时统计日常眨眼
              <span className="ml-1 inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-ok align-middle" />
            </p>
          ) : monitorStatus === "no-camera" || monitorStatus === "error" ? (
            <p className="text-xs leading-relaxed text-warn">
              摄像头未就绪，实时统计暂不可用。请检查系统摄像头权限后重试。
            </p>
          ) : (
            <p className="text-xs leading-relaxed text-muted">摄像头启动中…</p>
          )
        ) : todayBlinks > 0 ? (
          <p className="text-xs leading-relaxed text-muted">
            今日已记录 <span className="font-semibold text-fg tabular-nums">{todayBlinks}</span> 次眨眼（来自训练）；在设置中开启「持续眨眼检测」可统计全天日常眨眼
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
