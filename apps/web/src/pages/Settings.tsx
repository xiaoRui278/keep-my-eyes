import { useEffect, useRef, useState } from "react";
import { Button, Card, Chip, SettingRow, Toggle } from "../components/ui";
import { Icon } from "../components/Icon";
import { clearAllData } from "../lib/db";
import { isDesktopShell, shellListRunningApps } from "../lib/shell";
import { checkForUpdate, installUpdate, updaterAvailable, type UpdatePhase } from "../lib/updater";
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
  const [runningApps, setRunningApps] = useState<string[]>([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const pickerRef = useRef<HTMLDivElement>(null);
  // 应用更新：当前版本 + 检查/安装状态机
  const [appVersion, setAppVersion] = useState("");
  const [updatePhase, setUpdatePhase] = useState<UpdatePhase>("idle");
  const [updateMsg, setUpdateMsg] = useState<string | null>(null);
  const [updatePercent, setUpdatePercent] = useState(-1);

  // 拉取运行中的应用，供白名单点选（只在桌面模式、免打扰开启时按需加载）
  useEffect(() => {
    if (!desktop || !settings.dndEnabled) return;
    void shellListRunningApps().then(setRunningApps);
  }, [desktop, settings.dndEnabled]);

  // 点击外部关闭下拉
  useEffect(() => {
    if (!pickerOpen) return;
    const onDown = (e: MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(e.target as Node)) {
        setPickerOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [pickerOpen]);

  const addWhitelistItem = (value?: string) => {
    const v = (value ?? newWhitelistItem).trim().toLowerCase();
    if (!v) return;
    if (!settings.whitelist.includes(v)) {
      updateSettings({ whitelist: [...settings.whitelist, v] });
    }
    setNewWhitelistItem("");
    setPickerOpen(false);
  };

  const appSuggestions = runningApps.filter(
    (a) => !settings.whitelist.includes(a) && a.includes(newWhitelistItem.trim().toLowerCase())
  );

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

  // 当前版本号（桌面 shell 才有意义）
  useEffect(() => {
    if (!desktop) return;
    import("@tauri-apps/api/app").then(({ getVersion }) => void getVersion().then(setAppVersion));
  }, [desktop]);

  const doCheckUpdate = async () => {
    setUpdatePhase("checking");
    setUpdateMsg(null);
    try {
      const v = await checkForUpdate();
      if (v) {
        setUpdateMsg(`发现新版本 v${v}`);
        setUpdatePhase("available");
      } else {
        setUpdateMsg("已是最新版本");
        setUpdatePhase("up-to-date");
      }
    } catch {
      setUpdateMsg("检查更新失败，请检查网络后重试");
      setUpdatePhase("error");
    }
  };

  const doInstallUpdate = async () => {
    setUpdatePhase("downloading");
    setUpdatePercent(-1);
    try {
      await installUpdate((p) => setUpdatePercent(p.percent));
      // relaunch 后不会走到这里；Windows 由安装器自行重启
    } catch {
      setUpdateMsg("下载或安装失败，请稍后再试");
      setUpdatePhase("error");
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
        <SettingRow
          icon="sparkles"
          title="休息预告"
          desc="到点前 30 秒提前提示，可选择跳过这次或延后 5 分钟，而不是突然弹出遮罩"
          control={<Toggle checked={settings.preNoticeEnabled} onChange={(v) => updateSettings({ preNoticeEnabled: v })} />}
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
            min={1}
            max={60}
            step={1}
            value={settings.intervalMin}
            onChange={(e) => updateSettings({ intervalMin: +e.target.value })}
            className="w-full accent-accent"
          />
          <div className="mt-1 flex justify-between text-[10px] text-muted">
            <span>1 分钟</span><span>60 分钟</span>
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
          icon="eye"
          title="持续眨眼检测"
          desc="常驻摄像头统计日常眨眼次数，首页实时显示今日累计。需先开启眨眼质量检测；关闭后不再采集日常眨眼。"
          control={
            <Toggle
              checked={settings.continuousBlinkEnabled}
              disabled={!settings.cameraEnabled}
              onChange={(v) => updateSettings({ continuousBlinkEnabled: v })}
            />
          }
        />
        <SettingRow
          icon="bell"
          title="眨眼不足提醒"
          desc="持续检测满 10 分钟后，若近 10 分钟低于 8 次/分，柔和提醒做完整眨眼（轻闭→再闭→紧闭各 2 秒）。45 分钟间隔、每天最多 4 次，并遵守免打扰。"
          control={
            <Toggle
              checked={settings.lowBlinkReminderEnabled}
              disabled={!settings.continuousBlinkEnabled || !settings.cameraEnabled}
              onChange={(v) => updateSettings({ lowBlinkReminderEnabled: v })}
            />
          }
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
            icon="sparkles"
            title="悬浮轻提醒（实验）"
            desc="桌面上可自由拖动的小浮窗，显示眨眼与休息提醒。不抢焦点、位置自动记住，不依赖刘海屏"
            control={
              <Toggle
                checked={settings.floatingEnabled}
                onChange={(v) => updateSettings({ floatingEnabled: v })}
              />
            }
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
                前台应用白名单：从运行中的应用选择，或手动输入关键字；命中时暂缓提醒。
              </p>
              <div className="relative flex gap-2" ref={pickerRef}>
                <input
                  value={newWhitelistItem}
                  onChange={(e) => {
                    setNewWhitelistItem(e.target.value);
                    setPickerOpen(true);
                  }}
                  onFocus={() => setPickerOpen(true)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") addWhitelistItem();
                    if (e.key === "Escape") setPickerOpen(false);
                  }}
                  placeholder={desktop ? "搜索或选择运行中的应用…" : "应用名关键字"}
                  className="ui-input min-w-0 flex-1"
                  autoComplete="off"
                />
                <Button icon="plus" onClick={() => addWhitelistItem()} disabled={!newWhitelistItem.trim()}>
                  添加
                </Button>
                {desktop && pickerOpen && (
                  <div className="absolute left-0 right-0 top-full z-30 mt-1.5 max-h-56 overflow-y-auto rounded-xl border border-line bg-panel p-1.5 shadow-hover">
                    <div className="px-2 py-1.5 text-[10px] tracking-wide text-muted">
                      当前运行中的应用 · 点击添加
                    </div>
                    {appSuggestions.length === 0 ? (
                      <div className="px-2 py-3 text-center text-xs text-muted">
                        {runningApps.length === 0
                          ? "未检测到运行中的应用，可手动输入关键字"
                          : "无匹配应用，可手动输入关键字后回车添加"}
                      </div>
                    ) : (
                      appSuggestions.map((app) => (
                        <button
                          key={app}
                          type="button"
                          onClick={() => addWhitelistItem(app)}
                          className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-sm text-fg transition hover:bg-panel2"
                        >
                          <Icon name="monitor" size={14} className="shrink-0 text-accent" />
                          <span className="truncate">{app}</span>
                        </button>
                      ))
                    )}
                    {newWhitelistItem.trim() && !settings.whitelist.includes(newWhitelistItem.trim().toLowerCase()) && (
                      <button
                        type="button"
                        onClick={() => addWhitelistItem()}
                        className="mt-1 flex w-full items-center gap-2 border-t border-line px-2 pt-2 text-left text-sm text-accent transition hover:bg-panel2"
                      >
                        <Icon name="plus" size={14} className="shrink-0" />
                        <span className="truncate">添加自定义「{newWhitelistItem.trim()}」</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
              <p className="mt-2 text-[11px] leading-relaxed text-muted">
                点击输入框即可看到当前运行中的应用；也可输入任意关键字后回车。匹配不区分大小写。
              </p>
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

      {desktop && updaterAvailable && (
        <Card>
          <div className="flex items-start gap-4">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-accent/10 text-accent">
              <Icon name="download" size={18} />
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium">
                应用更新{appVersion ? <span className="ml-1.5 text-xs text-muted">当前 v{appVersion}</span> : null}
              </div>
              <p className="mt-1 text-xs leading-relaxed text-muted">
                检查新版本并自动下载安装，安装完成后应用会自动重启。
              </p>
              {updatePhase === "downloading" && (
                <div className="mt-2.5 h-1.5 w-56 overflow-hidden rounded-full bg-line">
                  <div
                    className={updatePercent >= 0 ? "h-full rounded-full bg-accent transition-all" : "h-full w-1/3 animate-pulse rounded-full bg-accent"}
                    style={updatePercent >= 0 ? { width: `${updatePercent}%` } : undefined}
                  />
                </div>
              )}
              {updatePercent >= 0 && updatePhase === "downloading" && (
                <p className="mt-1.5 text-[11px] tabular-nums text-muted">已下载 {updatePercent}%</p>
              )}
              <div className="mt-3 flex items-center gap-3">
                <Button
                  variant="ghost"
                  icon="sparkles"
                  onClick={doCheckUpdate}
                  disabled={updatePhase === "checking" || updatePhase === "downloading"}
                >
                  {updatePhase === "checking" ? "检查中…" : "检查更新"}
                </Button>
                {updatePhase === "available" && (
                  <Button onClick={doInstallUpdate}>下载并安装</Button>
                )}
                {updateMsg && updatePhase !== "downloading" && (
                  <span className={`text-xs ${updatePhase === "error" ? "text-bad" : "text-ok"}`}>{updateMsg}</span>
                )}
              </div>
            </div>
          </div>
        </Card>
      )}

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
