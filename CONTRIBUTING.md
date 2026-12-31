# 参与贡献 MyDSH

欢迎提交缺陷反馈、文档改进与代码 Pull Request。为了降低协作摩擦并保持桌面端运行边界清晰，请在提交前核对以下流程与要求。

## 报告问题与提交建议

- **先查已有记录**：新建 Issue 前请先在 [GitHub Issues](https://github.com/Viviana-Luna/MyDeepSeekHarness/issues) 检索相近议题，避免重复讨论。
- **附带可复现上下文**：反馈缺陷时请写明操作系统与芯片架构、稳定复现步骤、预期行为、实际结果以及脱敏后的诊断片段。严禁粘贴 API 密钥、`credentials.yaml` 或包含私密业务内容的会话日志。
- **安全漏洞走私密通道**：涉及 IPC 越权、路径穿越、凭据泄露或沙箱逃逸的问题，请勿在公开 Issue 披露，详见 [SECURITY.md](SECURITY.md)。

## 搭建本地开发环境

### 基础工具链

- **Node.js**：`^22.19.0` 或 `>=24.0.0`
- **pnpm**：`11.x`（建议通过 `corepack enable` 对齐仓库声明的版本）
- **平台要求**：macOS（Apple Silicon `arm64`）或 Windows 11（`x64`，需预先安装 Visual Studio C++ Build Tools 与 Windows SDK 以编译原生模块）

### 克隆与首次运行

```sh
git clone https://github.com/Viviana-Luna/MyDeepSeekHarness.git
cd MyDeepSeekHarness
pnpm install
pnpm run dev
```

动手改动前，建议按涉及层次查阅对应维护文档：

- [代码规范](docs/code-style.md)：格式、文件与函数规模上限、中文注释要求与自动门禁
- [运行时维护与故障排查](docs/dev.md)：进程划分、源码地图、`~/.mydsh` 目录契约与生命周期
- [前端维护指南](docs/renderer.md)：浮岛外壳、液态玻璃分层预算、工作台状态与插槽体系

## 编码准则与验收门槛

- **文字与注释语言**：MyDSH 自有文档、代码注释、测试标题、面向用户的中文报错与 Git 提交信息统一使用简体中文；代码标识符、协议键名和第三方专名沿用原写法。固定上游源码（`docs/upstream/dsh/manifest.json` 登记目录与 `vendor/`）保持原貌，不做批量翻译或风格改写。
- **格式与结构上限**：提交前运行 `pnpm run format` 统一排版，严格遵守 [代码规范](docs/code-style.md) 中的行数、嵌套深度与参数数量约束。`.oxlintrc.json` 与 `scripts/comment-debt.json` 中的历史豁免列表只减不增，不得为新增代码加入豁免。
- **静态检查与单元测试**：所有改动必须通过 `pnpm run check`（涵盖增量类型检查、格式校验、Oxlint、债表核验、中文注释门禁、Vitest 测试、视觉资源、架构边界、独立性与文案校验）。
- **真实桌面验收**：改动涉及生命周期、子进程、窗口导航、IPC 校验、权限审批、本地文件读写、液态玻璃材质或界面布局时，必须补充失败路径与资源清理测试，并运行隔离目录的真实 Electron 验收 `pnpm run verify`。UI 改动应同时核验 1280×800 默认窗口、放大窗口、明暗主题、透明合成与无障碍降级。
- **敏感与临时产物限制**：禁止将 `.env`、签名证书与私钥、个人设置、会话日志、构建目录（`lib/`、`out/`）或测试截图提交进仓库。

## Pull Request 核对项

1. 基于最新主分支切出职责单一的功能或修复分支；纯结构重构与行为变更分提交保留，便于审查和回溯。
2. 推送前在本地依次执行 `pnpm run format`、`pnpm run check` 与 `git diff --cached --check`，确认零报错且无尾部多余空白。
3. 涉及窗口外观、浮岛材质、权限弹窗或核心流程的 PR，运行 `pnpm run verify`（必要时辅以 `verify:window` / `verify:smoke`），在 PR 正文附简明验证结论与明暗主题截图。
4. 确认新增与改动文件均以单个 LF 换行符结尾，且不含未归属的临时待办标记。
