# 迭代 2 Spec · Tauri 桌面壳 + 系统级全屏提醒

> 状态：已实现（2026-12-14）　|　依据：PRD.md 7 节 + 迭代 2 节、iter1 实现现状
>
> 走查结论（macOS 实测）：Rust 定时器→遮罩全屏弹出 ✓（截图实证）；跳过→overlay_done→隐藏+重排 ✓；打包版（dmg 11MB）启动运行 ✓；cargo check + typecheck 全绿。**过程中修复**：①前端启动同步覆盖 debug 首触发（改为解耦标志）②frontendDist 相对路径算错（../../web/dist）③identifier 以 .app 结尾与 macOS 冲突（改 com.keepmyeyes.desktop）④TrayIcon 无 menu getter（改 managed TrayHandles）。**待验项**：20min 真实间隔触发（与首触发同代码路径）、打包版内摄像头检测（需人工授权）、Windows 打包（D2 CI 路线待做）。**决策遗留**：双屏是否每屏弹遮罩（倾向主屏单弹，迭代 3 细化）。

## 一、现状分析

- 迭代 1 已交付并实测：Web MVP 闭环（提醒→遮罩→训练→统计），眨眼链路真机验证通过（12s/12 次、覆盖率 96%）；闭眼验证 chip 已补
- 浏览器遮罩是 fixed 层：**只能盖住浏览器自己**——用户在 IDE/其他应用里工作时提醒不可见，这是迭代 2 要解决的核心问题（PRD.md:465「扩展只能管浏览器，不能覆盖整个屏幕」）
- Web 核心不含平台感知代码（spec 铁律），平台差异全部进壳层
- 本机 macOS（Darwin 25.6.0，M 系）；Windows 侧打包验证是本轮已知短板

## 二、功能点

### 2.1 Tauri 2.0 接入

- `apps/desktop/`：Tauri 2 壳，`frontendDist` 指向 `apps/web` 构建产物（不复制代码，单源）
- Web 核心零改动接入：遮罩逻辑改为「浏览器内 fixed 层」与「Tauri 遮罩窗口」双模式，由壳层注入的 bridge 决定（`window.__KEEPMYEYES_SHELL` 存在 = 桌面模式）
- 遮罩窗口：无边框、always-on-top、全屏尺寸、透明背景；关闭时隐藏（不销毁，复用窗口）

### 2.2 Rust 定时器替换 JS 轮询

- Tokio interval 定时器发事件到前端（`emit`）——JS 1s 轮询在桌面模式停用
- Web 模式保留原轮询（双模式并存，迭代 4 Capacitor 也走 Web 模式）

### 2.3 托盘 + 开机自启

- 系统托盘：显示下次提醒倒计时（分钟级刷新）、立即休息、暂停 1h、退出
- 开机自启：tauri-plugin-autostart，设置页开关接 bridge

### 2.4 摄像头权限（macOS）

- Info.plist 加 NSCameraUsageDescription（文案与产品定位一致：本地处理、不上传）
- macOS 无签名/ad-hoc 下 WebView getUserMedia 权限流程实测确认

## 三、风险与决策

| # | 决策 | 取舍 |
|---|---|---|
| D1 | 遮罩窗口常驻隐藏而非按需创建 | 创建窗口有百 ms 级延迟，提醒应即时；代价：常驻一个隐藏窗口内存 |
| D2 | Windows 打包：本机无 Windows 环境 | 本轮只出 macOS 实测包 + CI（GitHub Actions）出 Windows 包，Windows 实机验证列为待办；不阻塞主线 |
| D3 | 遮罩交互（跳过/开始训练）复用 Web UI | 遮罩窗口加载同一前端路由（`/#/overlay`），不另写 UI |
| D4 | 全屏检测/免打扰不做（PRD 迭代 2 明确不做） | 迭代 3 范围 |
| D5 | 验收对照 PRD.md:481-484：提醒覆盖全屏应用之外所有场景、长跑稳定、macOS 摄像头权限正常、安装包可装卸 |

## 四、明确不做

全屏检测、麦克风占用检测、空闲检测、前台进程白名单、扩展训练、移动端（迭代 3/4 范围）。

## 五、待确认点

1. D2 的 CI 路线可接受？（或你另有 Windows 实机可验）
2. 托盘菜单项按 2.3 清单做，有没有要加的？
