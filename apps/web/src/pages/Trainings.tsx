import {
  CAUTION_TEXT,
  TRAINING_V1,
  TRAINING_EXTENDED,
  type TrainingDefinition,
} from "@keepmyeyes/training-core";
import { Button, Card, Chip, SectionTitle } from "../components/ui";
import { Icon, type IconName } from "../components/Icon";
import { useAppStore } from "../store";

const CAMERA_LABEL = {
  off: "无需摄像头",
  blink: "眨眼检测",
  closed: "闭眼检测",
} as const;

const ICON_BY_ID: Record<string, IconName> = {
  "gaze-20-20-20": "eye",
  "complete-blink": "zap",
  "eyes-closed-breath": "wind",
  "focus-switch": "target",
  "gentle-eye-move": "activity",
  "pursuit-saccade": "rotate",
};

function trainingIcon(t: TrainingDefinition): IconName {
  return ICON_BY_ID[t.id] ?? "sparkles";
}

/** 训练库：3 核心训练 + 扩展训练（默认关闭，设置页开启） */
export function Trainings({ onStart }: { onStart: (t: TrainingDefinition) => void }) {
  const cameraEnabled = useAppStore((s) => s.settings.cameraEnabled);
  const extendedEnabled = useAppStore((s) => s.settings.extendedTrainingEnabled);

  const renderCard = (t: TrainingDefinition, extended: boolean) => (
    <Card key={t.id} hover className="group">
      <div className="flex gap-4">
        <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-accent-soft text-accent">
          <Icon name={trainingIcon(t)} size={23} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[15px] font-semibold">{t.name}</h3>
            {extended && <Chip>扩展</Chip>}
          </div>
          <p className="mt-1.5 text-sm leading-relaxed text-muted">{t.description}</p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Chip icon="clock">{Math.round(t.durationMs / 1000)} 秒</Chip>
            <Chip icon={t.camera === "off" ? "check" : "camera"}>
              {t.camera !== "off" && !cameraEnabled ? "纯引导模式" : CAMERA_LABEL[t.camera]}
            </Chip>
          </div>
          <div className="mt-4">
            <Button icon="play" onClick={() => onStart(t)}>开始训练</Button>
          </div>
        </div>
      </div>
    </Card>
  );

  return (
    <div className="space-y-5">
      <div className="flex items-start gap-3 rounded-2xl border border-warn/25 bg-warn/[0.07] px-4 py-3">
        <Icon name="info" size={18} className="mt-0.5 shrink-0 text-warn" />
        <p className="text-xs leading-relaxed text-warn">注意：{CAUTION_TEXT}</p>
      </div>

      <SectionTitle icon="sparkles">核心训练</SectionTitle>
      <div className="space-y-3.5">
        {TRAINING_V1.map((t) => renderCard(t, false))}
      </div>

      {extendedEnabled && (
        <div className="pt-3">
          <SectionTitle icon="activity">扩展训练</SectionTitle>
          <p className="mb-3 text-xs leading-relaxed text-muted">
            温和版引导，默认关闭，效果不构成承诺；如有不适请立即停止。
          </p>
          <div className="space-y-3.5">
            {TRAINING_EXTENDED.map((t) => renderCard(t, true))}
          </div>
        </div>
      )}
    </div>
  );
}
