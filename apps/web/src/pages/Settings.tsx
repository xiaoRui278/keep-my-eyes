import { useEffect, useState } from "react";
import { Button, Card, Chip, SettingRow, Toggle } from "../components/ui";
import { Icon } from "../components/Icon";
import { clearAllData } from "../lib/db";
import { isDesktopShell } from "../lib/shell";
import { useBlinkTracker } from "../lib/useBlinkTracker";
import { useAppStore } from "../store";

/** 设置页：提醒 / 摄像头 / 桌面 / 训练 / 习惯 / 外观 / 数据 */
export function Settings() {
  const { settings, updateSettings } = useAppStore();
  const [calibrating, setCalibrating] = useState(false);
  const [clearDone, setClearDone] = useState(false);
  const desktop = isDesktopShell();
  const [autostart, setAutostart] = useState(false);
  const [newWhitelistItem, setNewWhitelistItem] = useState("");

  const addWhitelistItem = () => {
    const v = newWhitelistItem.trim().toLowerCase();
    if (!v) return;
    if (!settings.whitelist.includes(v)) {
      updateSettings({ whitelist: [...settings.whitelist, v] });
    }
    setNewWhitelistItem("");
  };

  useEffect(() => {
    if (!desktop) return;
    import("@tauri-apps/plugin-autostart").then(({ isEnabled }) => {
      isEnabled().then(setAutostart);
    });
  }, [desktop]);

  const toggleAutostart = async (v: boolean) => {
    const plugin = await import("@tauri-apps/plugin-autostart");
    if (v) await plugin.enable();
    else await plugin.disable();
    setAutostart(await plugin.isEnabled());
  };

  const tracker = useBlinkTracker({
    enabled: calibrating && settings.cameraEnabled,
    source: "monitor",
    openBaseline: settings.openBaseline,
    onEvent: () => {},
  });

  const doCalibrate = async () => {
    const b = await tracker.calibrate();
    if (b) {
      updateSettings({ openBaseline: b });
      setCalibrating(false);
    }
  };

  return (
    <div className="space-y-5">
      <Card>
        <SettingRow
          icon="bell"
          title="休息提醒"
          desc="到点弹出全屏遮罩，提醒远眺 20 秒"
          control={<Toggle checked={settings.reminderEnabled} onChange={(v) => updateSettings({ reminderEnabled: v })} />}
        />
        <div className="pt-4">
          <div className="mb-2 flex items-center justify-between text-sm">
            <span className="flex items-center gap-2 text-muted">
              <Icon name="clock" size={15} /> 提醒间隔
            </span>
            <b className="tabular-nums text-accent">{settings.intervalMin} 分钟</b>
          </div>
          <input
            type="range"
            min={5}
            max={60}
            step={5}
            value={settings.intervalMin}
            onChange={(e) => updateSettings({ intervalMin: +e.target.value })}
            className="w-full accent-accent"
          />
          <div className="mt-1 flex justify-between text-[10px] text-muted">
            <span>5 分钟</span><span>60 分钟</span>
          </div>
        </div>
      </Card>

      <Card>
        <SettingRow
          icon="camera"
          title="眨眼质量检测"
          desc="视频帧仅在本地处理，不上传、不保存。关闭后训练以纯引导模式进行。"
          control={<Toggle checked={settings.cameraEnabled} onChange={(v) => updateSettings({ cameraEnabled: v })} />}
        />
        <SettingRow
          icon="target"
          title="开眼基线标定"
          desc={`当前基线 ${settings.openBaseline.toFixed(3)}，睁眼注视屏幕 1 秒采集中位数，标定后判定更准。`}
          control={
            <Button
              variant="ghost"
              icon="rotate"
              disabled={!settings.cameraEnabled || calibrating}
              onClick={() => setCalibrating(true)}
            >
              标定
            </Button>
          }
        />
        <div className="pt-4">
          <div className="mb-2 flex items-center gap-2 text-sm">
            <Icon name="activity" size={15} className="text-muted" /> 检测灵敏度
          </div>
          <div className="grid grid-cols-3 gap-2">
            {([
              { key: "low", label: "保守", hint: "少误报" },
              { key: "medium", label: "标准", hint: "推荐" },
              { key: "high", label: "灵敏", hint: "易抓快眨" },
            ] as const).map((opt) => (
              <button
                key={opt.key}
                onClick={() => updateSettings({ blinkSensitivity: opt.key })}
                className={`rounded-xl border px-2 py-2.5 text-center transition ${
                  settings.blinkSensitivity === opt.key
                    ? "border-accent bg-accent/12 text-accent"
                    : "border-line bg-panel2 text-muted hover:text-fg"
                }`}
              >
                <div className="text-sm font-medium">{opt.label}</div>
                <div className="mt-0.5 text-[10px] opacity-80">{opt.hint}</div>
              </button>
            ))}
          </div>
          <p className="mt-2 text-[11px] leading-relaxed text-muted">
            光线差、戴眼镜或容易晃动时选「保守」减少误报；光线好、头部稳定时选「灵敏」更容易捕捉轻微眨眼。
          </p>
        </div>
        {calibrating && (
          <div className="mt-4 rounded-2xl border border-line bg-panel2 p-4">
            <video ref={tracker.videoRef} autoPlay muted playsInline className="-scale-x-100 rounded-xl" />
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Chip>
                {tracker.status === "running"
                  ? "睁眼注视屏幕，然后点标定"
                  : tracker.status === "starting"
                    ? "摄像头启动中…"
                    : "摄像头不可用"}
              </Chip>
              <Button icon="check" onClick={doCalibrate} disabled={tracker.status !== "running"}>
                开始标定（1s）
              </Button>
              <Button variant="ghost" onClick={() => setCalibrating(false)}>取消</Button>
            </div>
          </div>
        )}
      </Card>

      {desktop && (
        <Card>
          <SettingRow
            icon="power"
            title="开机自启"
            desc="登录后自动在后台运行，提醒不打扰前台工作"
            control={<Toggle checked={autostart} onChange={toggleAutostart} />}
          />
          <SettingRow
            icon="monitor"
            title="遮罩弹出屏幕"
            desc="多显示器时选择提醒遮罩弹出在哪"
            control={
              <select
                value={settings.overlayScreens}
                onChange={(e) => updateSettings({ overlayScreens: e.target.value as "all" | "primary" })}
                className="ui-input ui-select"
              >
                <option value="all">全部屏幕</option>
                <option value="primary">仅主屏</option>
              </select>
            }
          />
          <SettingRow
            icon="shield"
            title="智能免打扰"
            desc="看全屏视频、开会、离开座位、白名单应用前台时不弹提醒"
            control={<Toggle checked={settings.dndEnabled} onChange={(v) => updateSettings({ dndEnabled: v })} />}
            last={!settings.dndEnabled}
          />
          {settings.dndEnabled && (
            <div className="mt-4 rounded-2xl border border-line bg-panel2 p-4">
              <p className="mb-3 text-xs leading-relaxed text-muted">
                前台应用白名单（应用名关键字，如 zoom、iina），命中时暂缓提醒：
              </p>
              <div className="flex gap-2">
                <input
                  value={newWhitelistItem}
                  onChange={(e) => setNewWhitelistItem(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && addWhitelistItem()}
                  placeholder="应用名关键字"
                  className="ui-input min-w-0 flex-1"
                />
                <Button icon="plus" onClick={addWhitelistItem} disabled={!newWhitelistItem.trim()}>
                  添加
                </Button>
              </div>
              {settings.whitelist.length > 0 && (
                <div className="mt-3 flex flex-wrap gap-2">
                  {settings.whitelist.map((w) => (
                    <span key={w} className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-panel px-2.5 py-1 text-xs">
                      {w}
                      <button
                        onClick={() => updateSettings({ whitelist: settings.whitelist.filter((x) => x !== w) })}
                        className="text-muted transition hover:text-bad"
                        aria-label={`删除 ${w}`}
                      >
                        <Icon name="x" size={12} />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}
        </Card>
      )}

      <Card>
        <SettingRow
          icon="activity"
          title="扩展训练"
          desc="焦点切换、温和眼球运动、追随扫视——温和引导，默认关闭，效果不构成承诺"
          control={<Toggle checked={settings.extendedTrainingEnabled} onChange={(v) => updateSettings({ extendedTrainingEnabled: v })} />}
        />
      </Card>

      <Card>
        <SettingRow
          icon="monitor"
          title="屏幕距离 / 坐姿提醒"
          desc="开启后主窗口常驻摄像头检测，离屏幕太近或低头歪头时在角落轻提示（不弹窗）"
          control={<Toggle checked={settings.postureEnabled} onChange={(v) => updateSettings({ postureEnabled: v })} />}
        />
        <SettingRow
          icon="coffee"
          title="热敷眼睑提醒"
          desc="系统通知提醒热敷 10 分钟；只做提醒，不替代热敷工具"
          control={
            <div className="flex items-center gap-3">
              <select
                value={settings.warmCompressIntervalMin}
                onChange={(e) => updateSettings({ warmCompressIntervalMin: +e.target.value })}
                disabled={!settings.warmCompressEnabled}
                className="ui-input ui-select !py-1 !text-xs disabled:opacity-40"
              >
                {[60, 90, 120, 180, 240].map((m) => (
                  <option key={m} value={m}>每 {m} 分钟</option>
                ))}
              </select>
              <Toggle checked={settings.warmCompressEnabled} onChange={(v) => updateSettings({ warmCompressEnabled: v })} />
            </div>
          }
          last
        />
      </Card>

      <Card>
        <SettingRow
          icon={settings.theme === "dark" ? "moon" : "sun"}
          title="深色主题"
          desc="切换到更柔和的深色护眼配色"
          control={<Toggle checked={settings.theme === "dark"} onChange={(v) => updateSettings({ theme: v ? "dark" : "light" })} />}
          last
        />
      </Card>

      <Card>
        <div className="flex items-start gap-4">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-bad/10 text-bad">
            <Icon name="trash" size={18} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium">清除本地数据</div>
            <p className="mt-1 text-xs leading-relaxed text-muted">清除所有本地眨眼与训练统计数据，不可恢复。</p>
            <div className="mt-3">
              <Button
                variant="danger"
                icon="trash"
                onClick={async () => {
                  await clearAllData();
                  setClearDone(true);
                }}
              >
                清除数据
              </Button>
              {clearDone && <span className="ml-3 text-xs text-ok">已清除</span>}
            </div>
          </div>
        </div>
      </Card>
    </div>
  );
}
