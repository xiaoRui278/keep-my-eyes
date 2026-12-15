/**
 * MediaPipe FaceMesh 478 关键点眼部编号。
 * 左眼：外角 33 内角 133；右眼：内角 362 外角 263。
 * 垂直对各 3 组取均值——抗单点抖动（迭代 0 验证口径，demo/FINDINGS.md）。
 */
export interface EyeDef {
  h: [number, number];
  v: [number, number][];
}

export const LEFT_EYE: EyeDef = {
  h: [33, 133],
  v: [
    [159, 145],
    [160, 144],
    [158, 153],
  ],
};

export const RIGHT_EYE: EyeDef = {
  h: [362, 263],
  v: [
    [386, 374],
    [385, 380],
    [387, 373],
  ],
};

/** 最小归一化坐标点（MediaPipe landmark 子集即可） */
export interface Landmark {
  x: number;
  y: number;
}

export function dist(a: Landmark, b: Landmark): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** 单眼 EAR = 垂直距均值 / 眼角距 */
export function earOfEye(lm: Landmark[], eye: EyeDef): number {
  const w = dist(lm[eye.h[0]], lm[eye.h[1]]);
  if (w < 1e-6) return 0;
  const h = eye.v.reduce((s, [u, d]) => s + dist(lm[u], lm[d]), 0) / eye.v.length;
  return h / w;
}

/** 双眼 EAR 均值 */
export function earOfFace(lm: Landmark[]): number {
  return (earOfEye(lm, LEFT_EYE) + earOfEye(lm, RIGHT_EYE)) / 2;
}
