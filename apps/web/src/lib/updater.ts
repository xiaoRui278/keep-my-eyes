// 自动更新：Tauri 内走 updater 插件（下载/安装/重启）；浏览器预览环境全部静默降级。
// 端点与签名公钥配置见 apps/desktop/src-tauri/tauri.conf.json 的 plugins.updater。
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { isDesktopShell } from "./shell";

export const updaterAvailable = isDesktopShell();

export interface DownloadProgress {
  /** 0-100；总大小未知时为 -1（显示不确定进度） */
  percent: number;
}

export type UpdatePhase = "idle" | "checking" | "available" | "up-to-date" | "downloading" | "installing" | "error";

/** 「有没有新版」的轻量检查：只查询不下载。返回新版版本号或 null。 */
export async function checkForUpdate(): Promise<string | null> {
  if (!updaterAvailable) return null;
  const update = await check({ timeout: 8000 });
  return update ? update.version : null;
}

/** 下载并安装更新，完成后自动重启。任何异常向上抛出由调用方提示降级。 */
export async function installUpdate(onProgress: (p: DownloadProgress) => void): Promise<void> {
  if (!updaterAvailable) throw new Error("updater unavailable");
  const update: Update | null = await check({ timeout: 8000 });
  if (!update) throw new Error("no update available");
  let total = 0;
  let received = 0;
  await update.downloadAndInstall((event) => {
    switch (event.event) {
      case "Started":
        total = event.data.contentLength ?? 0;
        break;
      case "Progress":
        received += event.data.chunkLength;
        onProgress({
          percent: total > 0 ? Math.min(99, Math.round((received / total) * 100)) : -1,
        });
        break;
      case "Finished":
        onProgress({ percent: 100 });
        break;
    }
  });
  // Windows 下安装器自带重启，relaunch 仅对 macOS/Linux 生效
  await relaunch();
}
