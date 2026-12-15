/**
 * 壳层 bridge：Web / Tauri 桌面（迭代 2）/ Capacitor（迭代 4）三壳共用。
 * 桌面模式：排程由 Rust 权威，前端只读同步；Web 模式：JS 轮询排程。
 */

export function isDesktopShell(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export interface ScheduleSnapshot {
  interval_min: number;
  next_at: number | null;
  paused_until: number | null;
}

async function tauri() {
  return await import("@tauri-apps/api/core");
}

/** 同步设置里的提醒间隔到 Rust（桌面模式） */
export async function shellSetInterval(minutes: number): Promise<void> {
  if (!isDesktopShell()) return;
  const { invoke } = await tauri();
  await invoke("set_reminder_interval", { minutes });
}

/** 遮罩结束（桌面模式：Rust 隐藏窗口 + 重排 + 权威跳过计数） */
export async function shellOverlayDone(completed: boolean): Promise<void> {
  if (!isDesktopShell()) return;
  try {
    const { invoke } = await tauri();
    await invoke("overlay_done", { completed });
  } catch (e) {
    console.error("[keepmyeyes] overlay_done invoke failed:", e);
  }
}

/** 拉取当前连续跳过计数（桌面遮罩窗口挂载时用，独立 store 拿不到当前值） */
export async function shellGetSkipCount(): Promise<number> {
  if (!isDesktopShell()) return 0;
  const { invoke } = await tauri();
  try {
    return await invoke<number>("get_skip_count");
  } catch {
    return 0;
  }
}

export async function shellTriggerRestNow(): Promise<void> {
  if (!isDesktopShell()) return;
  const { invoke } = await tauri();
  await invoke("trigger_rest_now");
}

/** 当前是否处于免打扰状态（桌面模式查 Rust 系统状态；Web 模式恒 false） */
export async function shellIsDndActive(): Promise<boolean> {
  if (!isDesktopShell()) return false;
  const { invoke } = await tauri();
  try {
    return await invoke<boolean>("is_dnd_active");
  } catch {
    return false;
  }
}

/** 列出当前运行中的应用名（小写、去重），供设置页白名单点选；Web 模式返回空 */
export async function shellListRunningApps(): Promise<string[]> {
  if (!isDesktopShell()) return [];
  const { invoke } = await tauri();
  try {
    return await invoke<string[]>("list_running_apps");
  } catch {
    return [];
  }
}

/** 拉取当前排程快照（桌面模式启动时对齐） */
export async function shellGetSchedule(): Promise<ScheduleSnapshot | null> {
  if (!isDesktopShell()) return null;
  const { invoke } = await tauri();
  return await invoke<ScheduleSnapshot>("get_schedule_state");
}

/** 提醒总开关（桌面模式同步到 Rust） */
export async function shellSetRemindersEnabled(enabled: boolean): Promise<void> {
  if (!isDesktopShell()) return;
  const { invoke } = await tauri();
  await invoke("set_reminders_enabled", { enabled });
}

/** 遮罩弹出范围 + 智能免打扰配置（桌面模式） */
export async function shellSetDndConfig(
  enabled: boolean,
  whitelist: string[],
  overlayScreens: "all" | "primary"
): Promise<void> {
  if (!isDesktopShell()) return;
  const { invoke } = await tauri();
  await invoke("set_dnd_config", { enabled, whitelist });
  await invoke("set_overlay_screens", { mode: overlayScreens });
}

/** 订阅 Rust 排程变化（返回取消函数） */
export async function shellOnScheduleChanged(
  cb: (s: ScheduleSnapshot) => void
): Promise<() => void> {
  if (!isDesktopShell()) return () => {};
  const { listen } = await import("@tauri-apps/api/event");
  const unlisten = await listen<ScheduleSnapshot>("schedule-changed", (e) => cb(e.payload));
  return unlisten;
}
