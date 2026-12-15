# 迭代 3 Spec · 智能免打扰 + 扩展训练 + 习惯提醒

> 状态：待确认　|　依据：PRD.md 6.4-6.5 节 + 迭代 3 节（495-537 行）　|　日期：2026-12-14

## 一、现状分析

- 迭代 2 已交付：Tauri 壳 + Rust 排程 + 全屏遮罩 + 托盘，dmg 打包通过
- 遮罩现在**不识别场景**：看视频/开会/离开座位也会被全屏打断——这是本轮核心要解决的（PRD 497「让软件知道什么时候不该打扰」）
- 平台检测全部缺失；扩展训练库只有 3 个核心训练
- 双屏策略沿用主屏单弹（迭代 2 遗留决策，本迭代不改）
- Windows 侧：无实机，平台检测的 Windows 实现本轮用 `windows` crate 写完 + cargo check `x86_64-pc-windows-gnu` 编译验证（本机已有 target），**实机行为验证列待办**（全局 CLAUDE.md 有 Mac 验 Windows 编译的方法）

## 二、功能点

### 2.1 智能免打扰（Rust 侧，desktop 专属）

新增 `apps/desktop/src-tauri/src/platform/` 模块，trait + 分平台实现：

| 检测项 | macOS | Windows | 触发行为 |
|---|---|---|---|
| 全屏应用 | CGWindowList 前台窗口 bounds == 屏幕 bounds | GetForegroundWindow + GetWindowRect 对比显示器 | 到点不弹遮罩，静默顺延（下个 tick 重查） |
| 麦克风占用 | CoreAudio device is_running_somewhere | WASAPI/RawAudioSessionController | 同上 |
| 空闲检测 | CGEventSourceSecondsSinceLastEventType | GetLastInputInfo | 空闲 > 5min 暂停计数（人回来不立即弹） |
| 前台进程 | NSWorkspace frontmost bundleId | GetForegroundWindow→process name | 命中白名单暂缓 |

- 免打扰状态机进 `ScheduleState`：到点时先查询四项，任一命中 → 推迟 1min（幂等，不 emit schedule-changed 防前端闪烁；托盘文案显示「免打扰中」）
- 白名单：设置页 UI（添加/删除 bundleId/进程名，内置默认建议项：zoom.us、Teams、PotPlayer、IINA 等），存 settings → 命令同步给 Rust
- 遮罩期检测豁免：免打扰只在「触发时刻」判断，遮罩一旦弹出不再中途关闭

### 2.1.1 多屏遮罩策略（用户已定）

- 设置项 `overlayScreens: "all" | "primary"`，**默认 "all"**（每块屏都弹）
- 设置页「桌面」卡加选择；命令同步给 Rust
- Rust：按显示器逐窗弹出——每个 monitor 一个 overlay 窗口（`overlay-*` 命名，capability 用 glob）；预创建常驻隐藏保证即时弹出，显示器数变化时 show 前补建/多余销毁；`overlay_done` 全部隐藏

### 2.2 连续跳过长按确认

- store 记 `consecutiveSkips`；遮罩跳过按钮：≥3 次连续跳过后变为长按 1.5s 确认（进度环动画）
- 完成训练/正常休息重置计数；跳过计入统计

### 2.3 扩展训练（默认关闭，设置页手动开）

training-core 新增 3 项（PRD 6.4 温和版口径）：

| id | 内容 | 摄像头 | 禁忌提示 |
|---|---|---|---|
| focus-switch | 近(20cm指尖)-远(6m)交替 10 组 | off | 不适立即停止；不承诺调节效果 |
| gentle-eye-move | 跟随屏幕缓动点 上下左右/画圈 | off | 眩晕立即停止 |
| pursuit-saccade | 双目标交替注视小游戏 | off | 同上 |

- 训练卡片仅在 `extendedTrainingEnabled=true` 时显示；默认关
- focus-switch 需要「近-远」双段提示动画（大圆=近，小圆=远）

### 2.4 习惯提醒（桌面，摄像头检测）

| 项 | 检测方式 | 提示 |
|---|---|---|
| 屏幕距离 | Face landmarker 人脸 bbox 高度占画面比例 > 阈值（可标定） | 「离屏幕太近了」chip + 音效可选 |
| 坐姿/头前倾 | facial transformation matrix 头部 pitch/roll 超阈值 | 「注意坐姿」chip |

- 实现：复用 useBlinkTracker 的 landmarker（blink-core 加 pose 读取），**只在主窗口 daily 模式开启**（不遮罩、不弹窗，页面上角落 chip 显示）
- 默认关闭，设置页开关；这 introduces 第三个 tracker 用途（monitor source）——store 挂长期 tracker，source=monitor
- 热敷提醒：纯定时（默认每 2h 提醒一次），macOS 用系统通知（tauri-plugin-notification），Web 模式用 Notification API

### 2.5 统计扩展

- 免打扰抑制记录：Rust 到点但被抑制时记一条 `{t, reason}`，IPC 落库（source 维度加 `dnd` 档）
- 跳过记录已在 TrainingRecord（outcome=skipped）；统计页加「免打扰抑制次数」「跳过次数」卡片
- 眨眼统计口径不变（tallyBlinks 分档），dnd 记录独立展示不混入眨眼档

## 三、风险与决策

| # | 决策 | 取舍 |
|---|---|---|
| D1 | 免打扰查询在 Rust 定时 tick 内同步做（每秒查 4 项太重）→ 改为**到点时刻才查** + 推迟后每 60s 重查 | 平时零开销；推迟重查粒度 1min 可接受 |
| D2 | 屏幕距离/坐姿检测放主窗口 daily tracker | 主窗口常开摄像头 = 内存/功耗常态开销；默认关、用户开 |
| D3 | macOS API 用 objc2 + core-graphics crate | tauri 生态自带 objc2，不引额外 binding |
| D4 | Windows 检测只做编译验证（cargo check --target x86_64-pc-windows-gnu），实机验证列待办 | 无实机的现实约束 |
| D5 | 热敷提醒先做 macOS 通知，Web 模式 Notification API | 移动端本地通知属迭代 4 |
| D6 | 验收对照 PRD.md:526-531：看视频/玩游戏/开会不弹提醒、离开后倒计时暂停、白名单生效、扩展训练默认关且可独立开、每训练有禁忌提示、Win/macOS 行为一致（Win 为编译级） |

## 四、明确不做

移动端（迭代 4）、云同步、多语言、聚散/遮盖/按压眼球训练（永久红线）、遮罩中途因免打扰关闭。
