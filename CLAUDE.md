# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 项目现状

**桌面端已实现并开源**（2026-12-15）。`PRD.md` v0.3 仍是产品意图与约束的事实来源：跨平台护眼应用（摄像头眨眼检测 + 20-20-20 提醒 + 护眼训练），定位是**用眼习惯提醒工具，不是医疗器械**。

当前已落地：`apps/web`（React 核心）+ `apps/desktop/src-tauri`（Tauri 2 桌面端）+ `packages/blink-core` / `training-core`（共享算法）。Windows / macOS 桌面端可用，移动端尚未实现。

常用命令（根目录）：`pnpm dev` / `pnpm typecheck` / `pnpm build` / `pnpm test`。具体技术栈与目录结构上 `README.md` 第「技术栈」「项目结构」节更准确；本节下方 PRD 约束仍须遵循。

## 架构（PRD 已定，实现须遵循）

- **一套 Web 核心**（React + TypeScript + Tailwind + shadcn/ui + Framer Motion），UI + 眨眼检测 + 训练引导全在其中
- **桌面壳 Tauri 2.0**（Rust 后端：定时器、全屏遮罩窗口、系统状态检测），**移动壳 Capacitor**（权限、前后台事件、本地通知）
- 眨眼检测用 **MediaPipe Tasks Vision Face Landmarker（JS/WASM）**，在 WebView 跑——不选 Rust FFI（MediaPipe 无官方 Rust SDK）；不选 Flutter（桌面 CV 集成不成熟）
- 算法与训练定义放共享包：`packages/blink-core`（EAR 计算、眨眼分类、阈值配置）、`packages/training-core`（训练定义、计时、禁忌提示）；平台差异只进壳层，Web 核心不感知平台

## 迭代纪律（PRD 第 11-12 节，硬约束）

- **严格垂直切片**，每轮交付可运行版本 + 明确"不做什么"；不瀑布式铺开
- **迭代 0（浏览器眨眼检测验证）不过关，禁止继续堆 UI**——这是最大技术风险，先标定阈值（不同光线/眼镜/距离/头部角度），产出"是否继续"结论
- 迭代 1 只做 3 个核心训练（远眺 / 完整眨眼 / 闭眼休息+深呼吸）；扩展训练迭代 3 加入且**默认关闭**
- 迭代 2 才引入 Tauri；迭代 4 才做移动端且只做短时训练，**不做全天后台摄像头监测**

## 合规红线（每轮检查）

- 文案禁用"治疗、康复、治愈、矫正"等医疗声称——只说"缓解视疲劳、用眼习惯提醒、眨眼引导"
- **明确不做**：聚散/斗鸡眼训练、遮盖训练、按压眼球版眼保健操、调节幅度训练、任何医疗声称
- 每个训练必须有"如有不适（眩晕/复视/眼痛/头痛）立即停止"禁忌提示
- 摄像头只能验证：眨眼、闭眼、视线方向、头部姿态、距离；**不能声称**验证调节、聚散、睫状肌放松

## 隐私约束（每轮检查）

- 视频帧只在本地内存处理，不上传、默认不保存
- 只持久化统计结果（时间、眨眼次数、完整比例、完成度、跳过次数）
- 必须有"关闭摄像头检测"开关和"清除本地数据"入口

## 技术注意点

- 眨眼判定阈值（`earCloseThreshold`、`completeCoverageRatio` 等，PRD 5.3）**不能拍脑袋**，必须实测标定；最终产品需提供灵敏度设置
- MediaPipe 模型体积大：按需加载 + 缓存
- 桌面主要工作量在 Rust 系统状态检测（全屏/麦克风占用/空闲/前台进程），每个检测分平台实现并测试
