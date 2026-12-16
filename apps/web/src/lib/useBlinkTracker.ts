import { useCallback, useEffect, useRef, useState } from "react";
import {
  BlinkDetector,
  BLINK_SENSITIVITY_PRESETS,
  calibrateOpenBaseline,
  createFaceLandmarker,
  detectEar,
  faceDistanceRatio,
  type BlinkEvent,
  type BlinkSource,
  type FaceLandmarker,
} from "@keepmyeyes/blink-core";
import { useAppStore } from "../store";

export type TrackerStatus = "idle" | "starting" | "running" | "no-camera" | "error";

export interface FrameInfo {
  ear: number | null;
  /** 4x4 头姿矩阵（仅 needPose=true 时有值） */
  matrix: Float32Array | null;
  /** 眼角距归一化跨度（距离粗估） */
  distanceRatio: number | null;
}

interface TrackerOptions {
  /** 是否需要摄像头（camera=off 的训练/页面传 false，不申请权限） */
  enabled: boolean;
  source: BlinkSource;
  /** 标定基线（0 = 未标定） */
  openBaseline: number;
  onEvent: (ev: BlinkEvent) => void;
  /** 需要头姿矩阵（坐姿/距离检测）；开启时 landmarker 多输出矩阵 */
  needPose?: boolean;
  /** 每帧回调（ear + 矩阵 + 距离跨度） */
  onFrame?: (info: FrameInfo) => void;
}

/**
 * 摄像头眨眼检测 hook：landmarker 初始化、rAF 帧循环、detector 事件产出。
 * source 变化时切换 detector 分档（不重启摄像头）。
 * enabled=false 时完全停止（前后台/页面切换必须停摄像头——移动端红线，桌面同理）。
 */
export function useBlinkTracker({ enabled, source, openBaseline, onEvent, needPose, onFrame }: TrackerOptions) {
  const sensitivity = useAppStore((s) => s.settings.blinkSensitivity);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const landmarkerRef = useRef<FaceLandmarker | null>(null);
  const detectorRef = useRef<BlinkDetector | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef(0);
  /** 自适应基线窗口：最近 120 帧的睁眼 EAR（只计 detector 处于 open 态的帧） */
  const recentEarRef = useRef<number[]>([]);
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;
  const onFrameRef = useRef(onFrame);
  onFrameRef.current = onFrame;
  /** needPose 变化需重建 landmarker——记录生效值 */
  const poseRef = useRef(needPose ?? false);

  const [status, setStatus] = useState<TrackerStatus>("idle");
  const [ear, setEar] = useState<number | null>(null);
  const [baseline, setBaseline] = useState(openBaseline);

  // source / baseline 变化热更新
  useEffect(() => {
    detectorRef.current?.setSource(source);
  }, [source]);
  useEffect(() => {
    detectorRef.current?.setOpenBaseline(openBaseline);
    setBaseline(openBaseline);
  }, [openBaseline]);

  // 灵敏度档位变化热更新（无需重启摄像头）
  useEffect(() => {
    detectorRef.current?.setConfig(BLINK_SENSITIVITY_PRESETS[sensitivity]);
  }, [sensitivity]);

  const stop = useCallback(() => {
    cancelAnimationFrame(rafRef.current);
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    detectorRef.current?.reset();
    landmarkerRef.current = null;
    recentEarRef.current = [];
    setStatus("idle");
    setEar(null);
  }, []);

  useEffect(() => {
    if (!enabled) {
      stop();
      return;
    }
    let cancelled = false;
    setStatus("starting");

    (async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { width: 640, height: 480, facingMode: "user" },
          audio: false,
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;

        if (!landmarkerRef.current) {
          landmarkerRef.current = await createFaceLandmarker({
            wasmRoot: "/wasm",
            modelPath: "/models/face_landmarker.task",
            outputFacialTransformationMatrixes: poseRef.current,
          });
        }
        if (cancelled) return;

        const video = videoRef.current;
        if (!video) {
          // video 元素未挂载时绝不能无声卡死在 starting——
          // 显式报错，让首页/浮窗状态可见。
          setStatus("error");
          return;
        }
        video.srcObject = stream;
        await video.play();

        // 创建时用当前灵敏度档位（从 store 直接取，避免 sensitivity 进入 effect 依赖导致摄像头重启；
        // 后续档位变化由上方 effect 调 setConfig 热更新）
        const config = BLINK_SENSITIVITY_PRESETS[useAppStore.getState().settings.blinkSensitivity];
        const detector = new BlinkDetector(config, baseline, source);
        detectorRef.current = detector;

        let lastVideoTime = -1;
        setStatus("running");

        const loop = () => {
          if (!streamRef.current || !landmarkerRef.current) return;
          if (video.currentTime !== lastVideoTime) {
            lastVideoTime = video.currentTime;
            const r = detectEar(landmarkerRef.current, video, performance.now());
            if (Number.isNaN(r.ear)) {
              setEar(null);
              onFrameRef.current?.({ ear: null, matrix: null, distanceRatio: null });
            } else {
              setEar(r.ear);
              // 自适应基线（未手动标定时启用，openBaseline>0 则完全尊重标定值）：
              // 取最近 120 帧睁眼 EAR 的中位数。只计 detector 处于 open 态时喂入的帧，
              // 闭眼/休息遮罩期间的帧绝不入窗，否则中位数会被拉塌导致判定失灵。
              // spike（Vision 链路）已验证此方案显著提升个体适配度。
              const wasOpen = detectorRef.current!.eyeState === "open";
              const ev = detectorRef.current!.feed(r.ear);
              if (wasOpen && useAppStore.getState().settings.openBaseline === 0) {
                const win = recentEarRef.current;
                win.push(r.ear);
                if (win.length > 120) win.shift();
                if (win.length >= 30) {
                  const sorted = [...win].sort((a, b) => a - b);
                  detectorRef.current!.setOpenBaseline(sorted[Math.floor(sorted.length / 2)]);
                }
              }
              if (ev) onEventRef.current(ev);
              onFrameRef.current?.({
                ear: r.ear,
                matrix: r.matrix,
                distanceRatio: r.landmarks ? faceDistanceRatio(r.landmarks) : null,
              });
            }
          }
          rafRef.current = requestAnimationFrame(loop);
        };
        rafRef.current = requestAnimationFrame(loop);
      } catch (e: any) {
        if (cancelled) return;
        const name = e?.name || "";
        setStatus(name === "NotAllowedError" || name === "NotFoundError" ? "no-camera" : "error");
      }
    })();

    return () => {
      cancelled = true;
      stop();
    };
    // baseline 仅作初始值；热更新走上方 effect。依赖数组故意不含 baseline/source。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, stop]);

  const calibrate = useCallback(async (): Promise<number | null> => {
    if (!landmarkerRef.current || !videoRef.current || !streamRef.current) return null;
    const b = await calibrateOpenBaseline(landmarkerRef.current, videoRef.current, 1000);
    if (b) {
      detectorRef.current?.setOpenBaseline(b);
      setBaseline(b);
    }
    return b;
  }, []);

  return { videoRef, status, ear, baseline, calibrate, detector: detectorRef };
}
