/**
 * MediaPipe Face Landmarker 封装（依赖 @mediapipe/tasks-vision，仅此文件接触平台细节）。
 * wasmRoot / modelPath 由调用方注入（apps/web 指向 public 静态资源）。
 * 注意：帧去重（video.currentTime 判重）由调用方 rAF 循环负责。
 */
import type { FaceLandmarker } from "@mediapipe/tasks-vision";
import { dist, earOfFace, type Landmark } from "./ear";

export type { FaceLandmarker };

export interface LandmarkerOptions {
  wasmRoot: string;
  modelPath: string;
  delegate?: "GPU" | "CPU";
  numFaces?: number;
  /** 输出头姿变换矩阵（习惯提醒：屏幕距离/坐姿检测需要） */
  outputFacialTransformationMatrixes?: boolean;
}

export async function createFaceLandmarker(opts: LandmarkerOptions): Promise<FaceLandmarker> {
  const { FaceLandmarker, FilesetResolver } = await import("@mediapipe/tasks-vision");
  const fileset = await FilesetResolver.forVisionTasks(opts.wasmRoot);
  return FaceLandmarker.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: opts.modelPath, delegate: opts.delegate ?? "GPU" },
    runningMode: "VIDEO",
    numFaces: opts.numFaces ?? 1,
    outputFacialTransformationMatrixes: opts.outputFacialTransformationMatrixes ?? false,
  });
}

/** 逐帧检测结果：双眼 EAR 均值 + landmarks + 头姿矩阵（可选）；无人脸时 ear 为 NaN */
export interface FrameResult {
  ear: number;
  landmarks: Landmark[] | null;
  /** 4x4 row-major 变换矩阵（outputFacialTransformationMatrixes 开启时返回） */
  matrix: Float32Array | null;
}

export function detectEar(landmarker: FaceLandmarker, video: HTMLVideoElement, ts: number): FrameResult {
  const res = landmarker.detectForVideo(video, ts);
  if (!res.faceLandmarks?.length) return { ear: NaN, landmarks: null, matrix: null };
  const lm = res.faceLandmarks[0];
  const raw = res.facialTransformationMatrixes?.[0]?.data;
  const matrix = raw ? Float32Array.from(raw) : null;
  return { ear: earOfFace(lm), landmarks: lm, matrix };
}

/**
 * 屏幕距离粗估：双眼眼角距（33↔133）归一化跨度。
 * 值越大 = 脸离屏幕越近。设备相关，需相对基线判断（太近 = > 基线×1.3）。
 */
export function faceDistanceRatio(lm: Landmark[]): number {
  return dist(lm[33], lm[133]);
}

export interface HeadPoseDeg {
  /** 低头为正（度） */
  pitch: number;
  /** 右倾为正（度） */
  roll: number;
}

/**
 * 头姿：从 4x4 变换矩阵（row-major）分解 ZYX 欧拉角。
 * 经验阈值：|pitch| > 20°（过度低头）或 |roll| > 15°（侧倾）提示坐姿。
 * MediaPipe 矩阵与世界坐标系约定相关，阈值需实测微调（spec 6.4）。
 */
export function headPose(matrix: Float32Array): HeadPoseDeg {
  // row-major: R[r][c] = matrix[r*4+c]
  const r21 = matrix[2 * 4 + 1];
  const r22 = matrix[2 * 4 + 2];
  const r10 = matrix[1 * 4 + 0];
  const r00 = matrix[0 * 4 + 0];
  const pitch = Math.atan2(r21, r22) * (180 / Math.PI);
  const roll = Math.atan2(r10, r00) * (180 / Math.PI);
  return { pitch, roll };
}

/**
 * 开眼基线标定：采样 durationMs 内 EAR 取中位数（抗眨眼干扰，迭代 0 口径）。
 * 调用前提：用户睁眼注视屏幕。
 */
export async function calibrateOpenBaseline(
  landmarker: FaceLandmarker,
  video: HTMLVideoElement,
  durationMs = 1000
): Promise<number | null> {
  const samples: number[] = [];
  const t0 = performance.now();
  while (performance.now() - t0 < durationMs) {
    const r = detectEar(landmarker, video, performance.now());
    if (!Number.isNaN(r.ear)) samples.push(r.ear);
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
  if (!samples.length) return null;
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)];
}
