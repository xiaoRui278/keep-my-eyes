# 贡献指南

谢谢你有兴趣让护眼之伴变得更好。这个项目从作者自己的干眼困扰出发，任何真实的改进都欢迎。

## 开始之前

- 先读 [README.md](./README.md) 了解产品定位与功能，读 [PRD.md](./PRD.md) 了解设计意图与明确不做的边界。
- 涉及健康相关的改动请格外谨慎——见下方"红线"。
- 不确定某个方向要不要做？先开 Issue 讨论，避免白做。

## 开发环境

需要 Node.js 22+、pnpm、Rust 工具链（桌面端）。

```bash
pnpm install
pnpm dev          # Web 版预览
pnpm typecheck    # 类型检查
pnpm test         # 单元测试
pnpm build        # 全量构建
```

桌面端：`pnpm --filter @keepmyeyes/desktop dev`。

## 提交流程

1. Fork 仓库，从 `main` 建分支，例如 `fix/overlay-progress` 或 `feat/export-stats`。
2. 改动尽量小而聚焦，一个 PR 解决一件事。
3. 提交前确保 `pnpm typecheck`、`pnpm test`、`pnpm build` 通过；改了 Rust 还要跑 `cargo check`。
4. 提交信息用 Conventional Commits 风格（`feat:` / `fix:` / `docs:` / `chore:` / `refactor:`），本仓库历史即如此。
5. 提 PR 时按模板填写，说明改了什么、为什么、怎么验证。

## 红线（务必遵守）

这个项目对"诚实"有硬要求，以下改动会被拒绝：

- **不得添加医疗声称**：不写"治疗、治愈、矫正干眼/近视/斜视"，不暗示软件能替代诊疗。
- **不得引入上传行为**：摄像头画面只在本地处理，任何把视频帧、面部特征送出设备的改动都不接受。
- **不得引入广告、追踪、账号体系**：这是免费开源工具，不收集用户数据。
- **眨眼阈值/健康结论要有依据**：改 EAR 阈值、提醒频率、低频判定线时，请在 PR 里附文献或实测数据。
- **训练内容不得越界**：不做聚散/斗鸡眼训练、遮盖训练、按压眼球版眼保健操等 PRD 明确排除的内容。

## 好的第一份贡献

- 修一个文档错字或补充翻译
- 复现并修复一个 Issue
- 补一颗单测（尤其 `packages/blink-core` 的边界情况）
- 改进一处无障碍体验

## 行为准则

参与本项目即表示同意遵守 [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md)。
