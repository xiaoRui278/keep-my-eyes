import { isDesktopShell } from "./shell";

/** 系统通知：桌面走 tauri-plugin-notification，Web 走 Notification API */
export async function notify(title: string, body: string): Promise<void> {
  if (isDesktopShell()) {
    const p = await import("@tauri-apps/plugin-notification");
    let granted = await p.isPermissionGranted();
    if (!granted) {
      granted = (await p.requestPermission()) === "granted";
    }
    if (granted) p.sendNotification({ title, body });
    return;
  }
  if (!("Notification" in window)) return;
  let granted = Notification.permission === "granted";
  if (!granted && Notification.permission !== "denied") {
    granted = (await Notification.requestPermission()) === "granted";
  }
  if (granted) new Notification(title, { body });
}
