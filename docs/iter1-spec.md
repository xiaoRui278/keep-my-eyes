# 迭代 1 Spec · Web MVP：提醒 + 3 核心训练闭环

> 状态：已实现（2026-12-14，走查记录见下）　|　依据：PRD.md（v0.3）、demo/FINDINGS.md　|　日期：2026-12-14
>
> 走查结论（Chrome DevTools MCP 实测）：远眺训练 20s 全流程自动完成并落库 ✓；提醒定时器触发全屏遮罩 ✓；遮罩跳过后重排 ✓；设置间隔/主题持久化 ✓；统计页分档展示与完成度 ✓；typecheck 全绿 + 15 单测全过 + vite 生产构建通过 ✓。**未验项**：眨眼/闭眼训练的真实摄像头检测链路（自动化环境无法授权摄像头）——需人工在浏览器里做一次完整眨眼训练确认。

## 一、现状分析

- 眨眼检测可行性已验证：`demo/FINDINGS.md`——complete/incomplete 在 75% 覆盖率阈值两侧分离干净；初始阈值 close=0.45×基线、open=0.60×基线、minMs=100、covRatio=0.75（`demo/index.html` 的 `cfg` 默认值，标定记录见 FINDINGS.md「结果」节）
- demo 检测核心为内联脚本（`demo/index.html`，`earOfEye`/`onFrame`/`finishBlink`），迭代 1 迁入 `packages/blink-core` 并类型化
- 工程代码为零，无 package.json；git 尚未 init
- MediaPipe 资源已本地化于 `demo/models/`、`demo/wasm/`、`demo/vendor/`（共 ~23MB），无 CDN 依赖

## 二、功能点

### 2.1 脚手架（pnpm workspace）

```
apps/web/            # React + TS + Vite + Tailwind v4 + shadcn/ui
packages/blink-core/ # 眨眼检测：类型、EAR、迟滞判定、MediaPipe 封装
packages/training-core/ # 训练定义：id、时长、步骤脚本、禁忌提示文案
```

- 状态管理 Zustand（PRD 4 节候选中适配 React 的那个）
- 本轮不建 desktop/mobile 壳（迭代纪律：迭代 2 才 Tauri）
- git init + .gitignore（node_modules、dist；模型文件入库——私有仓库，换取离线可用）

### 2.2 blink-core（从 demo 提取，行为不变）

- `BlinkConfig`、`BlinkQuality` 类型：签名按 PRD.md:152-158（`classifyBlink(coverageRatio, closeDurationMs, config)`）
- EAR 计算：双眼各 3 组垂直关键点 + 眼角距（编号同 demo/index.html EYE_PAIRS）
- 迟滞判定器 `BlinkDetector`：close/open 双阈值 + trough 覆盖率 + long(≥1s) 标注，输出事件流
- MediaPipe 封装：landmarker 初始化（模型路径可配）+ rAF 主循环 + 基线标定（1s 中位数）
- 单元测试：classifyBlink 边界（覆盖率 74/75%、时长 99/100ms）、迟滞状态机序列

### 2.3 training-core（训练库 v1，仅 3 项）

| id | 名称 | 时长 | 摄像头 |
|---|---|---|---|
| gaze-20-20-20 | 远眺 | 20s | 关 |
| complete-blink | 完整眨眼 | 60s（循环引导 闭1s-开2s） | 开，实时判定 |
| eyes-closed-breath | 闭眼休息+深呼吸 | 30s（呼吸引导 4s 吸/6s 呼） | 开，验证闭眼 |

- 每个训练定义：说明、步骤脚本（计时驱动动画）、禁忌提示（「如有眩晕/眼痛/头痛立即停止」）、跳过按钮
- 禁忌提示文案入库为数据，UI 统一渲染（不允许页面各自手写）

### 2.4 提醒与遮罩

- 20-20-20 定时器：间隔默认 20min（设置可调 5–60），提醒时弹全屏遮罩（浏览器内 fixed 层，非系统级——系统级属迭代 2）
- 遮罩：倒计时 + 远眺引导动画 + 「开始训练」直达训练页 + 跳过
- 遮罩期间摄像头开关若开启则顺带统计遮罩期眨眼（口径见 2.6）

### 2.5 设置与统计

- 设置（localStorage）：提醒间隔、训练时长偏好、摄像头检测总开关、主题深/浅
- 统计（IndexedDB）：眨眼事件（时间戳、时长、覆盖率、质量、来源上下文）、训练完成记录（id、完成/跳过）
- 统计页：今日/近 7 日眨眼数、完整比例、训练完成度；图表用 Recharts

### 2.6 统计口径分档（红线设计）

- 每条眨眼事件必带 `source` 字段：`training`（训练页）/ `overlay`（遮罩期）/ `monitor`（日常后台，本轮仅遮罩外训练页开启摄像头时产生）
- 频率/完整比例统计**按 source 分档独立计算**，不跨档混算——防后续「预告/示例」类数据混入判定（全局红线：判定口径显式分档）
- 计算收进 blink-core 单一纯函数 `tallyBlinks(events, sourceFilter)`，页面不得现算

### 2.7 UI 页面

- 今日（首页：下次提醒倒计时 + 快捷开始训练）
- 训练库（3 卡片 + 每卡说明与禁忌提示）
- 统计、设置
- 全屏遮罩层
- 深浅色主题；动画 Framer Motion（遮罩过渡、训练引导）

## 三、风险与决策

| # | 决策 | 取舍 |
|---|---|---|
| D1 | 模型文件入库 apps/web/public/models/（~3.7MB） | 换离线可用与构建简单；仓库私有可接受 |
| D2 | WASM/mjs 从 demo/ 复制入 blink-core/assets，构建时随包走 | blink-core 自包含，apps 无需知道 MediaPipe 细节 |
| D3 | 统计存 IndexedDB 裸 API 封装（不引 idb 库） | 仅 2 个 store，KISS；复杂后换库不迟 |
| D4 | 后台日常眨眼监测（monitor）本轮**不做入口** | PRD 迭代 1 范围无此要求；仅有训练页/遮罩期检测 |
| D5 | 迭代 1 验收对照 PRD.md:451-452 | 每训练有禁忌提示、三训练可独立完成、遮罩+提醒闭环、UI 达「愿意截图分享」 |
| D6 | demo/ 保留不删 | FINDINGS.md 是迭代 0 交付物；demo 供回归对照 |

## 四、明确不做（本轮边界）

系统级全屏覆盖、智能免打扰、扩展训练、移动端、开机自启、多语言、云端账号、monitor 常驻监测、医疗声称文案（永久红线）。
