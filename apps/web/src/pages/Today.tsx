import { useEffect, useMemo, useState } from "react";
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
  const [now, setNow] = useState(Date.now());
  const [todayBlinks, setTodayBlinks] = useState(0);
  const [todayTrainings, setTodayTrainings] = useState(0);
  const [todayRests, setTodayRests] = useState(0);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    Promise.all([getAllBlinkEvents(), getAllTrainingRecords(), getAllRestSessions()]).then(
      ([blinks, trainings, rests]) => {
        const since = start.getTime();
        setTodayBlinks(blinks.filter((e) => e.timestamp >= since).length);
        setTodayTrainings(
          trainings.filter((r) => r.timestamp >= since && r.outcome === "completed").length
        );
        // 每次远眺结束（完成/跳过）都算一次休息——100% 可靠，不依赖摄像头
        setTodayRests(rests.filter((r) => r.timestamp >= since).length);
      }
    );
  }, [dataVersion]);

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

      {/* 数据速览：休息次数来自遮罩落库，100% 可靠；不依赖摄像头 */}
      <div className="grid grid-cols-3 gap-3">
        <MiniStat icon="coffee" label="今日休息" value={todayRests} unit="次" tone="accent" />
        <MiniStat icon="check" label="完成训练" value={todayTrainings} unit="次" tone="ok" />
        <MiniStat icon="rotate" label="连续跳过" value={consecutiveSkips} unit="次" tone="warn" />
      </div>

      {/* 眨眼数据诚实化：只有摄像头真的采到数据才报数，否则说明来源而非显示 0 */}
      <div className="flex items-center gap-2.5 rounded-xl border border-line bg-panel/60 px-4 py-3">
        <Icon name="camera" size={16} className="shrink-0 text-muted" />
        {todayBlinks > 0 ? (
          <p className="text-xs leading-relaxed text-muted">
            摄像头检测到今日眨眼 <span className="font-semibold text-fg tabular-nums">{todayBlinks}</span> 次（训练 / 习惯监测）
          </p>
        ) : settings.postureEnabled || settings.cameraEnabled ? (
          <p className="text-xs leading-relaxed text-muted">
            今日暂无眨眼检测数据——开启摄像头习惯监测后，才会统计日常眨眼
          </p>
        ) : (
          <p className="text-xs leading-relaxed text-muted">
            眨眼统计依赖摄像头；当前未开启检测，因此不显示次数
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
}: {
  icon: "eye" | "check" | "rotate" | "coffee";
  label: string;
  value: number;
  unit: string;
  tone: "accent" | "ok" | "warn";
}) {
  const color = { accent: "text-accent", ok: "text-ok", warn: "text-warn" }[tone];
  return (
    <Card hover className="!p-4">
      <div className={`mb-2.5 flex h-8 w-8 items-center justify-center rounded-lg bg-panel2 ${color}`}>
        <Icon name={icon} size={17} />
      </div>
      <div className="flex items-baseline gap-1">
        <span className="text-2xl font-semibold tabular-nums leading-none">{value}</span>
        <span className="text-[11px] text-muted">{unit}</span>
      </div>
      <div className="mt-1.5 text-[11px] text-muted">{label}</div>
    </Card>
  );
}
