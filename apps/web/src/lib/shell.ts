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

/** 遮罩 webview 就绪握手（挂载即调）：Rust 看门狗据此识别白屏卡死并自动回滚重试 */
export async function shellOverlayReady(): Promise<void> {
  if (!isDesktopShell()) return;
  try {
    const { invoke } = await tauri();
    await invoke("overlay_ready");
  } catch (e) {
    console.error("[keepmyeyes] overlay_ready invoke failed:", e);
  }
}

export async function shellTriggerRestNow(): Promise<void> {
  if (!isDesktopShell()) return;
  const { invoke } = await tauri();
  await invoke("trigger_rest_now");
}

/** 跳过本轮休息（预告期/首页/浮窗统一入口；Rust 权威计数并重排） */
export async function shellSkipRest(): Promise<void> {
  if (!isDesktopShell()) return;
  const { invoke } = await tauri();
  await invoke("skip_rest_once");
}

/** 延后本轮休息 N 分钟（预告期入口；不计跳过） */
export async function shellPostponeRest(minutes: number): Promise<void> {
  if (!isDesktopShell()) return;
  const { invoke } = await tauri();
  await invoke("postpone_rest", { minutes });
}

/** 同步「休息预告」开关到 Rust */
export async function shellSetPreNotice(enabled: boolean): Promise<void> {
  if (!isDesktopShell()) return;
  const { invoke } = await tauri();
  await invoke("set_pre_notice", { enabled });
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

/** 显示原生悬浮轻提醒窗口（macOS NSPanel；贴顶、可左右拖、不抢焦点） */
export async function shellShowFloating(): Promise<void> {
  if (!isDesktopShell()) return;
  const { invoke } = await tauri();
  await invoke("show_floating_window");
}

/** 隐藏原生悬浮轻提醒窗口 */
export async function shellHideFloating(): Promise<void> {
  if (!isDesktopShell()) return;
  const { invoke } = await tauri();
  await invoke("hide_floating_window");
}

/** 有提醒时展开原生浮窗并显示文案（无人查看后自动收起） */
export async function shellPopFloating(title: string, detail: string): Promise<void> {
  if (!isDesktopShell()) return;
  const { invoke } = await tauri();
  await invoke("pop_floating_window", { title, detail });
}

/** 设置浮窗机器人状态：0 待机 / 1 检测中 / 2 提醒(眨眼不足) / 3 休息 / 4 提醒(休息预告) */
export async function shellSetFloatingState(state: 0 | 1 | 2 | 3 | 4): Promise<void> {
  if (!isDesktopShell()) return;
  const { invoke } = await tauri();
  await invoke("set_floating_state", { state });
}

/** 同步实时检测开关到浮窗：驱动 eye / eye.slash 切换按钮图标与配色 */
export async function shellSetFloatingDetectEnabled(enabled: boolean): Promise<void> {
  if (!isDesktopShell()) return;
  const { invoke } = await tauri();
  await invoke("set_floating_detect_enabled", { enabled });
}

/** 更新浮窗今日眨眼数（收起态右侧 + 展开态数据格） */
export async function shellSetFloatingCount(count: number): Promise<void> {
  if (!isDesktopShell()) return;
  const { invoke } = await tauri();
  await invoke("set_floating_count", { count });
}

/** 更新浮窗展开态今日休息数 */
export async function shellSetFloatingRestCount(count: number): Promise<void> {
  if (!isDesktopShell()) return;
  const { invoke } = await tauri();
  await invoke("set_floating_rest_count", { count });
}

/** 订阅 Rust 休息预告（到点前 30s 触发一次） */
export async function shellOnRestApproaching(
  cb: (nextAt: number) => void
): Promise<() => void> {
  if (!isDesktopShell()) return () => {};
  const { listen } = await import("@tauri-apps/api/event");
  const un = await listen<{ next_at: number }>("rest-approaching", (e) =>
    cb(e.payload.next_at)
  );
  return un;
}

/** 订阅原生浮窗按钮事件：rest-now（立即休息）/ skip（跳过这次）/ closed（关闭浮窗）/ toggle-detect（点击状态徽标开关实时检测） */
export async function shellOnFloatingEvent(
  cb: (event: "rest-now" | "skip" | "closed" | "toggle-detect") => void
): Promise<() => void> {
  if (!isDesktopShell()) return () => {};
  const { listen } = await import("@tauri-apps/api/event");
  const offRest = await listen("floating-rest-now", () => cb("rest-now"));
  const offSkip = await listen("floating-skip", () => cb("skip"));
  const offClosed = await listen("floating-closed", () => cb("closed"));
  const offToggle = await listen("floating-toggle-detect", () => cb("toggle-detect"));
  return () => {
    offRest();
    offSkip();
    offClosed();
    offToggle();
  };
}
