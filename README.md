<div align="center">
  <img src="assets/app-icon.png" width="104" height="104" alt="MyDSH 应用图标" />
  <h1>MyDSH</h1>
  <p><strong>MyDeepSeekHarness · 基于 Cordis 的独立插件化 Agent 桌面工作台</strong></p>

  <p>
    <img src="https://img.shields.io/badge/Stage-Technical%20Preview-4d6bfe?style=flat-square" alt="技术预览阶段" />
    <img src="https://img.shields.io/badge/Platform-macOS%20arm64%20%7C%20Windows%2011%20x64-1f2937?style=flat-square" alt="支持平台" />
    <img src="https://img.shields.io/badge/Stack-Electron%20%C2%B7%20Cordis%20%C2%B7%20React-2563eb?style=flat-square" alt="技术栈" />
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-GPLv3%2B-2f9d77?style=flat-square" alt="GPL-3.0-or-later 许可证" /></a>
  </p>

  <p>
    <a href="#主要能力">主要能力</a> ·
    <a href="#平台支持">平台支持</a> ·
    <a href="#本地开发">本地开发</a> ·
    <a href="#系统架构">系统架构</a> ·
    <a href="#文档索引">文档索引</a> ·
    <a href="#参与贡献">参与贡献</a> ·
    <a href="SECURITY.md">安全政策</a>
  </p>
</div>

---

**MyDSH**（MyDeepSeekHarness）是一款基于 [Cordis](https://cordis.js.org/) 构建的独立桌面 Agent 工作台。它在有选择地移植 DeepSeek Harness 核心运行机制（Agent 循环、会话持久化与投影、模型路由、沙箱与工具契约）的基础上，从零设计了桌面液态玻璃浮岛交互、多工程工具工作区以及本地零端口安全边界。

核心运行时以只读 `runtime.asar`（连同解包原生模块与固定工具链）随应用离线交付，启动时从应用资源目录就地加载。用户无需预先安装 DSH、Node.js 或包管理器；进程间只走受控 Electron IPC 与本地私有通道，不开放本地 HTTP 端口。

> [!NOTE]
> MyDSH 目前处于 **Technical Preview（技术预览）** 阶段，能力与界面仍在快速演进。遇到缺陷或有功能建议，欢迎在 [GitHub Issues](https://github.com/Viviana-Luna/MyDeepSeekHarness/issues) 提交反馈。

## 主要能力

### 液态玻璃浮岛与多工作区交互
- **原生窗口合成与无障碍降级**：macOS 采用原生左上角红绿灯与连续超椭圆 `26pt` 外窗圆角；Windows 11 采用 WinRT DirectComposition 矢量 `26 DIP` 圆角合成、原生 8 向窄边缩放、Aero Snap 以及顶行右端液态玻璃三键胶囊。完整支持深浅主题、自定义壁纸、多尺寸布局以及减少透明、减少动态、高对比度与强制色彩降级。
- **统一工作标签与双栏分屏**：原生对话、外部 ACP 会话、代码文件、Git 差异、本地终端、SSH 与内置浏览器纳入同一顶部标签栏，支持跨类型混排、拖拽分屏与单标签自动收起。
- **多路径项目与无仓库 Work 空间**：单个受管项目可绑定多个本地目录并自动纳入写入沙箱边界；日常非仓库任务可直接在独立的 **Work** 空间完成。对话流与结构化执行轨迹实时投影自同一份 Session 日志，并提供轮次刻度导航与输入区用量仪表盘。

### 多模型接入、Agent 预设与外部代理编排
- **三套内置 Harness 预设**：面向通用模型的 `standard`（标准模式）、仅暴露基础文件与 Shell 原语的 `minimal`（极简模式），以及对齐 Codex 后训练原语与 Responses 原生压缩的 `gpt-coding`（ChatGPT 模式）。
- **ChatGPT SIWC 订阅与多模态辅助**：内置 ChatGPT 订阅账号接入（`@mydsh/llm-chatgpt` / `@mydsh/compaction-chatgpt`）；面向纯文本主模型提供可选的多模态识图补盲与生图/修图辅助（`@mydsh/multimodal-helper`），原生多模态主模型零额外 Schema 成本旁路。
- **外部 ACP 代理与全通道 MCP / Skills**：支持配置和调度外部 ACP 引擎会话与子任务（`@mydsh/acp`），内置双通道 MCP 客户端（`@mydsh/mcp-client`，同时服务原生会话与 ACP 注入），并支持宿主级 Skills 启停管理与多 Agent 编排。
- **受控二级命令行 `mydsh`**：通过 `@mydsh/cli-bridge` 将数据库、SSH、浏览器 CDP、系统桌面操控及插件转换工具从一级工具 Schema 下沉到按需 Skills + 二级命令行，经本地 Unix Domain Socket / Windows Named Pipe 回调宿主，减少常规对话的上下文占用。

### 集成化本地工程工作区
- **代码编辑器、Git 与 GitHub 协作**：内置 CodeMirror 编辑器（自动保存、热更新、Markdown 预览/分屏/源码）、并排/行内 Diff 查看器、分支提交图、可逐批审阅提交的 Git AI 提交助手、Worktree 管理以及 GitHub 协作视图。
- **持久化终端与 SSH**：按项目维护本地 PTY 终端会话（显隐与销毁解耦），并提供独立的 SSH 主机管理、指纹核验与窗口级远程终端标签。
- **多数据库工作区**：支持 MySQL、MariaDB、PostgreSQL 与 SQLite 的对象树浏览、数据分页与受限查询，并提供按连接档位和表级规则收窄的 Agent 数据库访问授权。
- **浏览器与桌面自动化**：提供基于 CDP 的内置/外部浏览器操控（`@mydsh/browser-automation`）及系统级 Computer Use 驱动（`@mydsh/computer-use`），带接管蒙层、来源约束与按需确认。

### 分层安全与隐私边界
- **沙箱化渲染层与零 HTTP 端口**：Renderer 强制启用 Chromium Sandbox 与 Context Isolation、关闭 Node Integration，只经受限版本化 Preload 与主进程交互；主进程对发送方、主 Frame、方法白名单及参数结构逐项复核。
- **私有目录与凭据隔离**：凭据由本地文件提供方保存于 `~/.mydsh/config/credentials.yaml`（macOS `0600`，Windows 仅当前用户与 SYSTEM 可访问的 DACL）；业务配置（`cordis.patch.yml`、`mcp-servers.json` 等）只存引用不落明文，Agent 文件与 Shell 工具在路径守卫和沙箱层被禁止读取私有配置目录。
- **权限预设与审批审计**：提供只读、工作区内修改、完全权限与保留工作区沙箱的实验性单次提权审核（`auto-review`）；高危数据库 DDL、无条件删改与提权操作均保留独立确认与日志审计。

### 扩展插件与历史数据导入
- **前后端 Cordis 扩展**：用户扩展安装至 `~/.mydsh/plugins`，支持独立启停、版本回退与本地只读协议加载，并提供面向官方插件的 AI 源码转换工作流。
- **无损 DSH 导入与会话导出**：支持对原 DSH 数据目录进行只读预览、摘要校验与事务式导入，保留原目录不被改写；同时支持将 MyDSH 会话及关联子会话打包为 ZIP 日志导出。

## 平台支持

| 平台 | 架构 | 当前状态 | 发布产物 |
| --- | --- | --- | --- |
| macOS | Apple Silicon (`arm64`) | 技术预览支持 | `.app` / `.dmg` |
| Windows 11 | `x64` | 技术预览支持 | 应用目录 / 按用户安装 `.exe` |
| Windows ARM64 / Windows 10 / Linux | — | 暂不在当前支持范围 | — |

> 预览版默认使用 ad-hoc 签名（或维护者自签名证书），未接入 Apple 公证或商业代码签名，首次安装启动时系统可能弹出安全提示。

## 本地开发

### 环境前提

- **Node.js**：`^22.19.0` 或 `>=24.0.0`
- **包管理器**：`pnpm 11`（建议启用 `corepack enable`）
- **Windows 编译依赖**：构建原生窗口与桌面操控模块需要 Visual Studio C++ Build Tools 与 Windows SDK

### 获取源码并启动

```sh
git clone https://github.com/Viviana-Luna/MyDeepSeekHarness.git
cd MyDeepSeekHarness
pnpm install
pnpm run dev
```

### 常用脚本

| 命令 | 用途 |
| --- | --- |
| `pnpm run dev` | 增量构建离线运行时、主进程与前端，随后启动桌面端 |
| `pnpm run dev:watch` | 启动常驻 Electron，前端改动后自动增量重编并刷新 |
| `pnpm run build` | 按输入摘要增量构建全套产物（全量重编请用 `pnpm run build:clean`） |
| `pnpm run check` | 运行类型检查、格式校验、Lint、债表校验、注释门禁、全部测试及独立性/架构/文案校验 |
| `pnpm run test:unit` | 仅运行轻量单元测试（跳过重型子进程与连接集成套件） |
| `pnpm run verify:smoke` | 启动隔离环境下的真实 Electron 冒烟验收 |
| `pnpm run verify` | 运行全量隔离真实 Electron 窗口验收 |
| `pnpm run eval:harness` | 执行 Harness Schema 预算与二级 `mydsh` CLI 安全评测 |
| `pnpm run make:mac` | 构建并打包 macOS Apple Silicon `.app` 与 `.dmg` |
| `pnpm run make:win` | 构建并打包 Windows 11 x64 应用目录与按用户安装 `.exe` |

## 系统架构

```text
┌──────────────────────────────────────────────────────────────────────┐
│  Renderer（Chromium Sandbox + Context Isolation）                     │
│  React + Ant Design + 前端 Cordis 插槽（浮岛外壳 / 工作标签 / 业务视图）  │
└──────────────────────────────────┬───────────────────────────────────┘
                                   │ 受限版本化 Preload IPC（无本地 HTTP 端口）
┌──────────────────────────────────▼───────────────────────────────────┐
│  Electron 主进程（桌面宿主）                                           │
│  窗口合成 · 单实例锁 · 核心就地校验 · 进程监督 · 系统权限 / 浏览器 / 自动化 │
└──────────────────────────────────┬───────────────────────────────────┘
                                   │ Electron ParentPort + Remote / Typert
┌──────────────────────────────────▼───────────────────────────────────┐
│  后台 Runtime（Electron utilityProcess + Cordis · runtime.asar）       │
│  Agent 循环 · 模型路由 · ACP / MCP / Skills · Session · 工作区 / 终端  │
│  受控二级 CLI 桥接（mydsh ⇄ Unix Socket / Windows Named Pipe）         │
└──────────────────────────────────┬───────────────────────────────────┘
                                   │
                        ~/.mydsh/{plugins,config,data,conversions,cache}
```

### 仓库布局

```text
.
├── src/
│   ├── main/           # Electron 主进程（窗口、运行时监督、IPC、浏览器、自动化、更新与验收）
│   ├── runtime/        # 后台业务服务（工作区、Git AI、终端、插件管理、转换器与数据导入）
│   ├── preload/        # 受信任 renderer 专用的版本化受限桌面桥
│   ├── renderer/       # Umi + React 自有前端（浮岛外壳、模块化工作台 Store、插槽与样式层）
│   └── shared/         # 平台无关的跨进程契约、输入校验与 Session 投影
├── packages/           # 按领域划分的核心与自有业务模块、插件 SDK 及运行时装配清单
├── vendor/             # 固定基线的 Cordis、Loader、Include、Timer、Cosmokit 与 Schemastery
├── native/             # macOS 窗口按钮/桌面操控（ObjC）与 Windows 背景裁剪/缩放/桌面操控（C++）
├── assets/             # 应用图标源图、ICNS 图标集与统一启动插画（startup.png）
├── scripts/            # 增量构建、打包、独立性检查、代码门禁与真实 Electron 验收脚本
├── tests/              # 核心、生命周期、安全边界、后端服务与前端交互自动化测试
└── docs/               # 架构维护、编码模式、代码规范、插件开发与发行文档
```

## 文档索引

完整清单见 [docs/README.md](docs/README.md)，按主题快速直达：

- **架构与日常维护**：[运行时维护与故障排查](docs/dev.md) · [前端维护指南](docs/renderer.md) · [编码与调度模式](docs/agent-modes.md)
- **扩展开发与数据迁移**：[插件与 AI 转换开发指南](docs/plugin-development.zh.md) · [前端界面插件指南](src/renderer/src/plugins/README.md) · [从 DSH 导入数据](docs/data-import.zh.md)
- **专项机制与安全边界**：[Git AI 提交](docs/git-ai-commit.md) · [自动审核提权说明](packages/interaction/auto-review/README.md) · [安全政策](SECURITY.md)
- **贡献与发布流程**：[贡献指南](CONTRIBUTING.md) · [代码规范](docs/code-style.md) · [发行说明](docs/release.md)

## 参与贡献

欢迎提交缺陷报告、功能建议与 Pull Request。提交改动前请先阅读 [贡献指南](CONTRIBUTING.md) 和 [代码规范](docs/code-style.md)，确保本地通过 `pnpm run check`。

如发现安全隐患或权限绕过问题，请勿在公开 Issue 披露，请按 [SECURITY.md](SECURITY.md) 中的私密流程反馈。

## 上游归属与声明

- MyDSH 的后台运行框架与部分基础能力移植自 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 与 [Cordis](https://cordis.js.org/)，固定来源提交、原 MIT 许可证与改动明细保留在 [docs/upstream/dsh/](docs/upstream/dsh/README.zh.md)。
- MyDSH 是独立维护的社区项目，保留上游来源与许可证不构成 DeepSeek 官方的背书或技术支持承诺。
- 应用图标与统一启动插画的规格与构建说明见 [assets/README.md](assets/README.md)。

## 许可证

本项目整体及 MyDSH 自有代码采用 [GNU General Public License v3.0 or later（GPL-3.0-or-later）](LICENSE) 开源。任何基于本项目的再分发或衍生作品须在相同许可证下公开完整对应源代码。

从上游移植并保留的 DeepSeek Harness 与 Cordis 源码维持原始 MIT 版权及许可条款，详见 [docs/upstream/dsh/LICENSE](docs/upstream/dsh/LICENSE) 及 `vendor/` 目录（与 GPL-3.0 兼容）。
