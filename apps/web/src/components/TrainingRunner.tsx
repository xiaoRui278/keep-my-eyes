import { AnimatePresence, motion } from "framer-motion";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  CAUTION_TEXT,
  type TrainingDefinition,
  type TrainingRecord,
} from "@keepmyeyes/training-core";
import type { BlinkEvent } from "@keepmyeyes/blink-core";
import { saveBlinkEvent, saveTrainingRecord } from "../lib/db";
import { useBlinkTracker } from "../lib/useBlinkTracker";
import { Button, Chip } from "./ui";
import { Icon } from "./Icon";

/** 眨眼引导：不用图形，直接用大字提示当前动作，跟随步骤淡入淡出。 */
function BlinkGuide({ stepIndex }: { stepIndex: number }) {
  const cues = ["闭 眼", "保 持", "睁 眼"];
  return (
    <div className="relative z-10 flex items-center justify-center">
      <AnimatePresence mode="wait">
        <motion.span
          key={stepIndex}
          className="text-5xl font-medium tracking-[0.28em] text-accent"
          initial={{ opacity: 0, scale: 0.9 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={{ opacity: 0, scale: 1.1 }}
          transition={{ duration: 0.4, ease: "easeInOut" }}
        >
          {cues[stepIndex] ?? "眨 眼"}
        </motion.span>
      </AnimatePresence>
    </div>
  );
}

/**
 * 训练执行器：步骤脚本计时驱动（loop 型循环至总时长），摄像头训练实时判定。
 * 事件 source=training；结束/跳过均落 TrainingRecord 且只落一次。
 */
export function TrainingRunner({
  training,
  cameraEnabled,
  openBaseline,
  onExit,
}: {
  training: TrainingDefinition;
  cameraEnabled: boolean;
  openBaseline: number;
  onExit: () => void;
}) {
  const [stepIndex, setStepIndex] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const [completeBlinks, setCompleteBlinks] = useState(0);
  const [latestEvent, setLatestEvent] = useState<BlinkEvent | null>(null);

  const endedRef = useRef(false);
  const completeBlinksRef = useRef(0);
  completeBlinksRef.current = completeBlinks;

  const useCamera = training.camera !== "off" && cameraEnabled;

  const handleEvent = useCallback((ev: BlinkEvent) => {
    saveBlinkEvent(ev);
    setLatestEvent(ev);
    if (ev.quality === "complete") setCompleteBlinks((n) => n + 1);
  }, []);

  const finish = useCallback(
    (outcome: TrainingRecord["outcome"]) => {
      if (endedRef.current) return;
      endedRef.current = true;
      saveTrainingRecord({
        trainingId: training.id,
        timestamp: Date.now(),
        outcome,
        completeBlinks: completeBlinksRef.current,
      } satisfies TrainingRecord);
      onExit();
    },
    [training.id, onExit]
  );

  const tracker = useBlinkTracker({
    enabled: useCamera,
    source: "training",
    openBaseline,
    onEvent: handleEvent,
  });

  useEffect(() => {
    const t0 = performance.now();
    setElapsed(0);
    setStepIndex(0);
    endedRef.current = false;
    let raf = 0;

    const stepTotal = training.steps.reduce((s, x) => s + x.durationMs, 0);
    const tick = () => {
      const t = performance.now() - t0;
      if (t >= training.durationMs) {
        finish("completed");
        return;
      }
      setElapsed(t);
      const pos = training.loop ? t % stepTotal : t;
      let acc = 0;
      for (let i = 0; i < training.steps.length; i++) {
        acc += training.steps[i].durationMs;
        if (pos < acc) {
          setStepIndex(i);
          break;
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [training, finish]);

  const step = training.steps[stepIndex];
  const remainSec = Math.ceil((training.durationMs - elapsed) / 1000);
  const progress = Math.min(1, elapsed / training.durationMs);
  const breath = step?.breath;

  const eyesClosed =
    tracker.ear != null && tracker.ear < (tracker.baseline || 0.3) * 0.45;

  return (
    <motion.div
      className="fixed inset-0 z-50 flex flex-col bg-bg"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
    >
      {/* 顶部进度条 */}
      <div className="absolute inset-x-0 top-0 h-1 bg-panel2">
        <motion.div
          className="h-full bg-accent"
          animate={{ width: `${progress * 100}%` }}
          transition={{ duration: 0.2, ease: "linear" }}
        />
      </div>

      {/* 顶部栏 */}
      <div className="flex items-center justify-between gap-4 px-6 py-5">
        <div className="flex items-center gap-2 text-accent">
          <Icon name="eye" size={20} />
          <span className="text-sm font-medium">{training.name}</span>
        </div>
        <div className="flex items-center gap-3">
          <span className="text-sm tabular-nums text-muted">
            {Math.floor(remainSec / 60)}:{String(remainSec % 60).padStart(2, "0")}
          </span>
          <Button variant="ghost" icon="x" onClick={() => finish("skipped")} className="!px-3 !py-1.5">
            结束
          </Button>
        </div>
      </div>

      {/* 引导区 */}
      <div className="flex flex-1 flex-col items-center justify-center gap-8 px-6 pb-8">
        <div className="relative flex h-64 w-64 items-center justify-center">
          <div className="absolute inset-0 rounded-full bg-accent-soft ui-breathe" />

          {breath === "in" && (
            <motion.div
              className="relative h-32 w-32 rounded-full bg-accent/70"
              initial={{ scale: 0.7 }}
              animate={{ scale: 1.15 }}
              transition={{ duration: step.durationMs / 1000, ease: "easeInOut" }}
            />
          )}
          {breath === "out" && (
            <motion.div
              className="relative h-32 w-32 rounded-full bg-accent/70"
              initial={{ scale: 1.15 }}
              animate={{ scale: 0.7 }}
              transition={{ duration: step.durationMs / 1000, ease: "easeInOut" }}
            />
          )}
          {training.camera === "blink" && step && (
            <BlinkGuide stepIndex={stepIndex} />
          )}
          {step?.motion === "dot-near" && (
            <motion.div
              className="relative h-28 w-28 rounded-full bg-accent"
              animate={{ scale: [1, 1.1, 1] }}
              transition={{ duration: 2, repeat: Infinity, ease: "easeInOut" }}
            />
          )}
          {step?.motion === "dot-far" && (
            <motion.div
              className="relative h-10 w-10 rounded-full bg-accent"
              animate={{ scale: [1, 0.9, 1], opacity: [1, 0.7, 1] }}
              transition={{ duration: 2, repeat: Infinity, ease: "easeInOut" }}
            />
          )}
          {step?.motion === "orbit" && (
            <motion.div
              className="relative h-8 w-8 rounded-full bg-accent"
              animate={{ x: [0, 60, 0, -60, 0, 0, 0], y: [0, 0, 60, 0, -60, 0, 0] }}
              transition={{ duration: 8, repeat: Infinity, ease: "easeInOut" }}
            />
          )}
          {step?.motion === "alternate" && (
            <div className="relative flex gap-16">
              <motion.div
                className="h-10 w-10 rounded-full bg-accent"
                animate={{ opacity: [1, 0.15, 1] }}
                transition={{ duration: 3, repeat: Infinity, times: [0, 0.5, 1] }}
              />
              <motion.div
                className="h-10 w-10 rounded-full bg-warn"
                animate={{ opacity: [0.15, 1, 0.15] }}
                transition={{ duration: 3, repeat: Infinity, times: [0, 0.5, 1] }}
              />
            </div>
          )}
        </div>

        <AnimatePresence mode="wait">
          <motion.p
            key={stepIndex}
            className="max-w-lg text-center text-xl font-medium tracking-wide"
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            transition={{ duration: 0.35 }}
          >
            {step?.label}
          </motion.p>
        </AnimatePresence>

        {useCamera && (
          <div className="flex flex-col items-center gap-2.5">
            <video
              ref={tracker.videoRef}
              autoPlay
              muted
              playsInline
              className="h-24 w-32 -scale-x-100 rounded-xl border border-line object-cover"
            />
            <div className="flex flex-wrap justify-center gap-2">
              <Chip icon="camera">
                {tracker.status === "running"
                  ? "检测中"
                  : tracker.status === "starting"
                    ? "启动中…"
                    : "不可用"}
              </Chip>
              {training.camera === "blink" && (
                <>
                  <Chip className="text-ok">完整眨眼 {completeBlinks}</Chip>
                  {latestEvent && (
                    <Chip className={latestEvent.quality === "complete" ? "text-ok" : "text-bad"}>
                      {latestEvent.quality === "complete" ? "完整" : "不完整"}{" "}
                      {Math.round(latestEvent.coverage * 100)}%
                    </Chip>
                  )}
                </>
              )}
              {training.camera === "closed" && (
                <Chip icon="check" className={eyesClosed ? "text-ok" : "text-warn"}>
                  {eyesClosed ? "闭眼中，保持" : "请闭眼"}
                </Chip>
              )}
            </div>
          </div>
        )}
        {training.camera !== "off" && !cameraEnabled && (
          <p className="text-xs text-warn">设置中已关闭摄像头检测，本训练以纯引导模式进行</p>
        )}
      </div>

      <p className="pb-6 text-center text-xs text-muted">{CAUTION_TEXT}</p>
    </motion.div>
  );
}

export function TrainingRunnerHost({ open, children }: { open: boolean; children: ReactNode }) {
  return <AnimatePresence>{open ? children : null}</AnimatePresence>;
}
