/**
 * 训练定义库 v1（PRD 6.3：3 个核心训练）。
 * 禁忌提示是数据不是页面文案——UI 统一渲染 CAUTION_TEXT，禁止页面各自手写。
 */

/** 训练引导单阶段（计时驱动，UI 按脚本渲染动画/文案） */
export interface TrainingStep {
  label: string;
  /** 本步时长 ms */
  durationMs: number;
  /** 呼吸类动画提示：in=吸气 out=呼气 hold=屏息 */
  breath?: "in" | "out" | "hold";
  /** 扩展训练动画：dot-near=大圆(近) dot-far=小圆(远) orbit=缓动绕圈 alternate=双点交替 */
  motion?: "dot-near" | "dot-far" | "orbit" | "alternate";
}

export type CameraMode = "off" | "blink" | "closed";

export interface TrainingDefinition {
  id: string;
  name: string;
  /** 一句话说明 */
  description: string;
  /** 总时长 ms */
  durationMs: number;
  camera: CameraMode;
  steps: TrainingStep[];
  /** 循环型训练：steps 循环执行直到总时长；非循环：顺序执行一次 */
  loop: boolean;
}

/** 全部训练共用禁忌提示（迭代 1，PRD 15.2） */
export const CAUTION_TEXT = "如有眩晕、眼痛、头痛等不适，请立即停止训练。";

export const GAZE_202020: TrainingDefinition = {
  id: "gaze-20-20-20",
  name: "远眺 20-20-20",
  description: "看 6 米外物体 20 秒，放松睫状肌，缓解视疲劳。",
  durationMs: 20_000,
  camera: "off",
  loop: false,
  steps: [
    { label: "视线离开屏幕，看向 6 米外的物体", durationMs: 20_000 },
  ],
};

export const COMPLETE_BLINK: TrainingDefinition = {
  id: "complete-blink",
  name: "完整眨眼训练",
  description: "跟随引导缓慢用力闭眼再睁开，改善泪膜分布，缓解眼干。",
  durationMs: 60_000,
  camera: "blink",
  loop: true,
  steps: [
    { label: "缓慢闭上双眼，完全闭合", durationMs: 1000 },
    { label: "保持闭合", durationMs: 1000 },
    { label: "自然睁开", durationMs: 2000 },
  ],
};

export const EYES_CLOSED_BREATH: TrainingDefinition = {
  id: "eyes-closed-breath",
  name: "闭眼休息 + 深呼吸",
  description: "闭眼配合深呼吸，放松眼表与身心。",
  durationMs: 30_000,
  camera: "closed",
  loop: true,
  steps: [
    { label: "闭眼，缓缓吸气", durationMs: 4000, breath: "in" },
    { label: "缓缓呼气", durationMs: 6000, breath: "out" },
  ],
};

/** 训练库 v1：只放 3 个核心训练（PRD 迭代 1 边界） */
export const TRAINING_V1: TrainingDefinition[] = [GAZE_202020, COMPLETE_BLINK, EYES_CLOSED_BREATH];

/** 扩展训练 v2（PRD 迭代 3，默认关闭）：只做温和引导，不承诺摄像头验证效果 */
export const TRAINING_EXTENDED: TrainingDefinition[] = [
  {
    id: "focus-switch",
    name: "焦点切换（近-远交替）",
    description: "指尖（约 20cm）与 6 米外物体交替注视，锻炼调节灵活度。软件只做计时引导。",
    durationMs: 50_000,
    camera: "off",
    loop: true,
    steps: [
      { label: "看指尖（约 20cm）", durationMs: 5000, motion: "dot-near" },
      { label: "看 6 米外的物体", durationMs: 5000, motion: "dot-far" },
    ],
  },
  {
    id: "gentle-eye-move",
    name: "温和眼球运动",
    description: "跟随缓动点温和转动眼球，幅度小、速度慢。",
    durationMs: 40_000,
    camera: "off",
    loop: true,
    steps: [{ label: "眼球跟随圆点缓慢移动", durationMs: 8000, motion: "orbit" }],
  },
  {
    id: "pursuit-saccade",
    name: "追随 / 扫视小游戏",
    description: "两个圆点交替亮起，眼睛快速切换注视。",
    durationMs: 45_000,
    camera: "off",
    loop: true,
    steps: [{ label: "跟随亮点在两点间切换", durationMs: 3000, motion: "alternate" }],
  },
];

export const TRAINING_ALL: TrainingDefinition[] = [...TRAINING_V1, ...TRAINING_EXTENDED];

export function getTraining(id: string): TrainingDefinition | undefined {
  return TRAINING_ALL.find((t) => t.id === id);
}

/** 训练完成记录（入库形态，与 BlinkEvent 一样带来源边界） */
export interface TrainingRecord {
  trainingId: string;
  /** 完成时刻 */
  timestamp: number;
  /** completed | skipped */
  outcome: "completed" | "skipped";
  /** blink 训练：完整眨眼次数（camera=off 时为 0） */
  completeBlinks: number;
}
