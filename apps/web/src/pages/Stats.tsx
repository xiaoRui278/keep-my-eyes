import { useEffect, useMemo, useState } from "react";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { tallyBlinks, type BlinkSource } from "@keepmyeyes/blink-core";
import {
  getAllBlinkEvents,
  getAllDndRecords,
  getAllRestSessions,
  getAllTrainingRecords,
} from "../lib/db";
import { Card, Chip, SectionTitle } from "../components/ui";
import { Icon } from "../components/Icon";
import { TRAINING_V1, TRAINING_EXTENDED } from "@keepmyeyes/training-core";
import {
  evaluateLowBlink,
  getDetectionStart,
  LOW_BLINK_THRESHOLD_PER_MIN,
  LOW_BLINK_WINDOW_MS,
} from "../lib/lowBlink";

// 来源标签是数据来源的名词，不是状态；用「训练中」会让人误以为训练还在进行
const SOURCE_LABEL: Record<BlinkSource, string> = {
  training: "眨眼训练",
  overlay: "休息遮罩",
  monitor: "日常监测",
};

/** 统计页：计算统一走 blink-core 的 tallyBlinks */
export function Stats({ dataVersion = 0 }: { dataVersion?: number }) {
  const [blinkEvents, setBlinkEvents] = useState<any[]>([]);
  const [trainings, setTrainings] = useState<any[]>([]);
  const [dndRecords, setDndRecords] = useState<any[]>([]);
  const [restSessions, setRestSessions] = useState<any[]>([]);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    getAllBlinkEvents().then(setBlinkEvents);
    getAllTrainingRecords().then(setTrainings);
    getAllDndRecords().then(setDndRecords);
    getAllRestSessions().then(setRestSessions);
  }, [dataVersion]);

  const today = useMemo(() => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    return blinkEvents.filter((e) => e.timestamp >= start.getTime());
  }, [blinkEvents]);

  // 修复：monitor（日常摄像头监测）是唯一常态有数据的来源，此前被排除导致整卡永远空白
  const bySource = useMemo(
    () =>
      (["monitor", "training", "overlay"] as BlinkSource[])
        .map((s) => ({ source: s, tally: tallyBlinks(today, s) }))
        .filter((x) => x.tally.total > 0),
    [today]
  );

  const last7Days = useMemo(() => {
    const days: { day: string; count: number }[] = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      d.setHours(0, 0, 0, 0);
      const next = new Date(d);
      next.setDate(d.getDate() + 1);
      const count = blinkEvents.filter(
        (e) => e.timestamp >= d.getTime() && e.timestamp < next.getTime()
      ).length;
      days.push({ day: `${d.getMonth() + 1}/${d.getDate()}`, count });
    }
    return days;
  }, [blinkEvents]);

  const trainingStats = useMemo(() => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const todayRecs = trainings.filter((r) => r.timestamp >= start.getTime());
    return TRAINING_V1.concat(TRAINING_EXTENDED)
      .map((t) => ({
        id: t.id,
        name: t.name,
        completed: todayRecs.filter((r) => r.trainingId === t.id && r.outcome === "completed").length,
        skipped: todayRecs.filter((r) => r.trainingId === t.id && r.outcome === "skipped").length,
      }))
      .filter((t) => t.completed + t.skipped > 0);
  }, [trainings]);

  const todaySkips = useMemo(() => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    return trainings.filter(
      (r) => r.timestamp >= start.getTime() && r.outcome === "skipped"
    ).length;
  }, [trainings]);

  const todayDndCount = useMemo(() => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    return dndRecords.filter((r) => r.timestamp >= start.getTime()).length;
  }, [dndRecords]);

  /** 休息会话：每次遮罩结束都落库（含跳过，供完成率分析）；
   *  「今日休息」口径只统计真正完成的远眺，跳过不计入次数 */
  const restStats = useMemo(() => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const since = start.getTime();
    const todays = restSessions.filter((r) => r.timestamp >= since);
    const completions = todays.filter((r) => r.outcome === "completed");
    return {
      total: todays.length,
      completed: completions.length,
      skipped: todays.filter((r) => r.outcome === "skipped").length,
      // 平均时长只按完成会话算：跳过通常 1s 左右，混入会严重拉低
      avgSec:
        completions.length > 0
          ? Math.round(completions.reduce((a, r) => a + (r.durationSec || 0), 0) / completions.length)
          : 0,
    };
  }, [restSessions]);

  const restLast7Days = useMemo(() => {
    const days: { day: string; count: number }[] = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      d.setHours(0, 0, 0, 0);
      const next = new Date(d);
      next.setDate(d.getDate() + 1);
      days.push({
        day: `${d.getMonth() + 1}/${d.getDate()}`,
        // 趋势图与「今日休息」同口径：只统计完成，跳过不计
        count: restSessions.filter(
          (r) =>
            r.timestamp >= d.getTime() &&
            r.timestamp < next.getTime() &&
            r.outcome === "completed"
        ).length,
      });
    }
    return days;
  }, [restSessions]);

  const totalToday = today.length;

  // 近 10 分钟眨眼频率判定（与提醒用同一口径）
  const blinkVerdict = useMemo(
    () => evaluateLowBlink(blinkEvents, now, getDetectionStart()),
    [blinkEvents, now]
  );
  const recentMonitor = useMemo(() => {
    const from = now - LOW_BLINK_WINDOW_MS;
    return blinkEvents.filter(
      (e) => e.source === "monitor" && e.timestamp >= from && e.timestamp <= now
    );
  }, [blinkEvents, now]);
  const recentTally = tallyBlinks(recentMonitor);

  return (
    <div className="space-y-5">
      {/* 顶部数字卡：休息次数为主指标（落库可靠），眨眼仅在有数据时展示 */}
      <div className="grid grid-cols-3 gap-3">
        <MetricCard icon="coffee" label="今日休息" value={restStats.completed} tone="accent" />
        <MetricCard icon="check" label="免打扰" value={todayDndCount} tone="ok" />
        <MetricCard icon="rotate" label="跳过训练" value={todaySkips} tone="warn" />
      </div>

      <Card>
        <SectionTitle icon="coffee" aside={<Chip>共 {restStats.total} 次 · 跳过 {restStats.skipped}</Chip>}>今日休息</SectionTitle>
        {restStats.total === 0 ? (
          <EmptyHint icon="coffee" text="今天还没有休息记录，完成一次 20 秒远眺或点首页「立即休息」就会记在这里。" />
        ) : (
          <div className="rounded-2xl border border-line bg-panel2 p-4">
            <div className="flex items-baseline justify-between">
              <div>
                <div className="text-3xl font-semibold tabular-nums leading-none">{restStats.completed}</div>
                <div className="mt-2 text-xs text-muted">
                  次完成远眺{restStats.skipped > 0 ? ` · 跳过 ${restStats.skipped} 次未计入` : ""}
                </div>
              </div>
              <div className="text-right">
                <div className="text-lg font-medium tabular-nums">{restStats.avgSec}<span className="ml-0.5 text-xs text-muted">秒</span></div>
                <div className="mt-1 text-xs text-muted">平均时长</div>
              </div>
            </div>
            <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-bg">
              <div
                className="h-full rounded-full bg-ok"
                style={{ width: `${restStats.total ? (restStats.completed / restStats.total) * 100 : 0}%` }}
              />
            </div>
            <p className="mt-2 text-[11px] text-muted">完成率 {restStats.total ? Math.round((restStats.completed / restStats.total) * 100) : 0}%</p>
          </div>
        )}
      </Card>

      <Card>
        <SectionTitle icon="eye" aside={totalToday > 0 ? undefined : <Chip>需摄像头</Chip>}>今日眨眼 · 按来源分档</SectionTitle>
        {bySource.length === 0 ? (
          <EmptyHint icon="eye" text="今日暂无眨眼检测数据。眨眼靠摄像头采集，开启习惯监测或做眨眼训练后才会显示。" />
        ) : (
          <div className="grid gap-3 sm:grid-cols-2">
            {bySource.map(({ source, tally }) => (
              <div key={source} className="rounded-2xl border border-line bg-panel2 p-4">
                <div className="flex items-center justify-between">
                  <span className="text-xs text-muted">{SOURCE_LABEL[source]}</span>
                  <Chip>{Math.round(tally.completeRatio * 100)}% 完整</Chip>
                </div>
                <div className="mt-2 text-3xl font-semibold tabular-nums leading-none">{tally.total}</div>
                <div className="mt-2.5 text-xs text-muted">
                  完整 {tally.complete} · 不完整 {tally.incomplete}
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      <Card>
        <SectionTitle
          icon="activity"
          aside={
            blinkVerdict.eligible ? (
              <Chip>{blinkVerdict.low ? "偏低" : "正常"}</Chip>
            ) : undefined
          }
        >近 10 分钟眨眼频率</SectionTitle>
        {!blinkVerdict.eligible ? (
          <EmptyHint
            icon="eye"
            text={
              blinkVerdict.reason === "warming-up"
                ? "持续眨眼检测需开启满 10 分钟，才会计算频率并给出判定。"
                : "开启「持续眨眼检测」后，这里会显示近 10 分钟的频率与完整率。"
            }
          />
        ) : (
          <div>
            <div className="grid grid-cols-3 gap-3">
              <div className="rounded-2xl border border-line bg-panel2 p-4">
                <div className="text-3xl font-semibold tabular-nums leading-none">
                  {blinkVerdict.rate?.toFixed(1) ?? "—"}
                </div>
                <div className="mt-2 text-xs text-muted">次 / 分钟</div>
              </div>
              <div className="rounded-2xl border border-line bg-panel2 p-4">
                <div className="text-3xl font-semibold tabular-nums leading-none">
                  {recentMonitor.length > 0 ? Math.round(recentTally.completeRatio * 100) : "—"}
                  {recentMonitor.length > 0 && <span className="ml-0.5 text-lg text-muted">%</span>}
                </div>
                <div className="mt-2 text-xs text-muted">完整眨眼占比</div>
              </div>
              <div className="rounded-2xl border border-line bg-panel2 p-4">
                <div className="text-3xl font-semibold tabular-nums leading-none">
                  {LOW_BLINK_THRESHOLD_PER_MIN}
                </div>
                <div className="mt-2 text-xs text-muted">提醒线 / 分</div>
              </div>
            </div>
            <p className="mt-3 text-[11px] leading-relaxed text-muted">
              {blinkVerdict.low
                ? "低于提醒线。比起次数，更要练「完整眨眼」：轻闭 2 秒 → 再闭 2 秒 → 紧闭 2 秒。"
                : "放松时约 15 次/分，专注屏幕时 5–7 次/分较常见。频率只是参考，眨得完整更重要。"}
            </p>
          </div>
        )}
      </Card>

      <Card>
        <SectionTitle
          icon="bar-chart"
          aside={<Chip>最近 7 天</Chip>}
        >眨眼趋势</SectionTitle>
        <ResponsiveContainer width="100%" height={190}>
          <BarChart data={last7Days} margin={{ top: 8, right: 4, left: -18, bottom: 0 }}>
            <CartesianGrid strokeDasharray="3 5" stroke="var(--color-line)" vertical={false} />
            <XAxis
              dataKey="day"
              tick={{ fill: "var(--color-muted)", fontSize: 11 }}
              axisLine={false}
              tickLine={false}
            />
            <YAxis
              tick={{ fill: "var(--color-muted)", fontSize: 11 }}
              axisLine={false}
              tickLine={false}
              allowDecimals={false}
            />
            <Tooltip
              cursor={{ fill: "var(--color-accent-soft)" }}
              contentStyle={{
                background: "var(--color-panel)",
                border: "1px solid var(--color-line)",
                borderRadius: 14,
                color: "var(--color-fg)",
                boxShadow: "var(--shadow-card)",
                fontSize: 12,
              }}
              labelStyle={{ color: "var(--color-muted)" }}
            />
            <Bar dataKey="count" name="眨眼数" fill="var(--color-accent)" radius={[7, 7, 0, 0]} maxBarSize={38} />
          </BarChart>
        </ResponsiveContainer>
      </Card>

      <Card>
        <SectionTitle icon="bar-chart" aside={<Chip>最近 7 天</Chip>}>休息趋势</SectionTitle>
        <ResponsiveContainer width="100%" height={170}>
          <BarChart data={restLast7Days} margin={{ top: 8, right: 4, left: -18, bottom: 0 }}>
            <CartesianGrid strokeDasharray="3 5" stroke="var(--color-line)" vertical={false} />
            <XAxis
              dataKey="day"
              tick={{ fill: "var(--color-muted)", fontSize: 11 }}
              axisLine={false}
              tickLine={false}
            />
            <YAxis
              tick={{ fill: "var(--color-muted)", fontSize: 11 }}
              axisLine={false}
              tickLine={false}
              allowDecimals={false}
            />
            <Tooltip
              cursor={{ fill: "var(--color-accent-soft)" }}
              contentStyle={{
                background: "var(--color-panel)",
                border: "1px solid var(--color-line)",
                borderRadius: 14,
                color: "var(--color-fg)",
                boxShadow: "var(--shadow-card)",
                fontSize: 12,
              }}
              labelStyle={{ color: "var(--color-muted)" }}
            />
            <Bar dataKey="count" name="完成休息次数" fill="var(--color-accent)" radius={[7, 7, 0, 0]} maxBarSize={38} />
          </BarChart>
        </ResponsiveContainer>
      </Card>

      <Card>
        <SectionTitle icon="check">今日训练完成度</SectionTitle>
        {trainingStats.length === 0 ? (
          <EmptyHint icon="activity" text="还没有训练记录，去训练页做一组吧。" />
        ) : (
          <div className="space-y-2">
            {trainingStats.map((t) => (
              <div
                key={t.id}
                className="flex items-center justify-between rounded-xl bg-panel2 px-3.5 py-2.5 text-sm"
              >
                <span className="font-medium">{t.name}</span>
                <span className="flex items-center gap-3 text-xs">
                  <span className="text-ok">完成 {t.completed}</span>
                  <span className="text-warn">跳过 {t.skipped}</span>
                </span>
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}

function MetricCard({
  icon,
  label,
  value,
  tone,
}: {
  icon: "eye" | "check" | "rotate" | "coffee";
  label: string;
  value: number;
  tone: "accent" | "ok" | "warn";
}) {
  const color = { accent: "text-accent", ok: "text-ok", warn: "text-warn" }[tone];
  return (
    <Card hover className="!p-4">
      <div className={`mb-3 flex h-8 w-8 items-center justify-center rounded-lg bg-panel2 ${color}`}>
        <Icon name={icon} size={17} />
      </div>
      <div className="text-2xl font-semibold tabular-nums leading-none">{value}</div>
      <div className="mt-1.5 text-[11px] text-muted">{label}</div>
    </Card>
  );
}

function EmptyHint({ icon, text }: { icon: "eye" | "activity" | "coffee"; text: string }) {
  return (
    <div className="flex items-center gap-3 rounded-xl border border-dashed border-line px-4 py-5">
      <Icon name={icon} size={20} className="shrink-0 text-muted" />
      <p className="text-sm text-muted">{text}</p>
    </div>
  );
}
