# 运行时维护与故障排查

MyDSH 将桌面职责拆分为三个清晰进程：Electron 主进程负责窗口形态、系统权限、单实例锁、离线核心校验与子进程监督；后台 `utilityProcess` 运行随包 Cordis 核心与全部业务插件，持有会话、项目、工具、凭据与扩展状态；沙箱化的 renderer 仅持有草稿、编辑缓冲、阅读位置与浮岛布局状态。

## 源码目录地图

### Electron 主进程与 Preload（`src/main`、`src/preload`）

| 路径 | 职责范围 |
| --- | --- |
| `src/main/index.ts`、`src/main/app-menu.ts` | 应用总装配、单实例锁、特权协议注册（`mydsh-plugin:` / 浏览器预览协议）、原生菜单与主窗口入口 |
| `src/main/window-*.ts`、`src/main/startup/` | 跨平台 26pt/26 DIP 外窗圆角、Windows 8 向缩放与 DirectComposition 背景、启动小窗（760×480，使用单张 `startup.png`） |
| `src/main/workspace/` | 主会话装配（`primary-session-assembler.ts`）、领域控制器装配、项目 IPC、Worktree 与关闭收尾 |
| `src/main/runtime/` | 随包核心就地校验（`runtime-install.ts`）、后台进程监督（`runtime-supervisor.ts`）、事件流背压适配（`runtime-stream.ts`）、导入/插件/Remote/Skills & MCP/Git AI/目录框/项目事件控制器 |
| `src/main/host/` | 沿用的受限动作适配器、参数校验、结果解析、事件流与 Session 投影（目录名为历史保留，全部转发至应用自有后台，不连外部 Host） |
| `src/main/browser/`、`src/main/automation/` | 独立 `WebContentsView` 内嵌浏览器、CDP 引擎（内置/外部浏览器）与原生 Computer Use 驱动、接管蒙层及虚拟光标 |
| `src/main/connections/`、`src/main/attachments/`、`src/main/files/`、`src/main/github/`、`src/main/jobs/`、`src/main/notifications/`、`src/main/orchestration/`、`src/main/session-exports/`、`src/main/sessions/`、`src/main/tasks/`、`src/main/terminal/` | 连接密钥信封、聊天图片与附件安全校验、文件工作区状态、GitHub、后台作业、桌面通知、多 Agent 编排、ZIP 会话导出、会话交接、项目脚本任务与终端转发 |
| `src/main/lifecycle/`、`src/main/security/`、`src/main/settings/`、`src/main/updates/`、`src/main/verification/` | 应用托盘、macOS 长按 `⌘Q` 防误退、关窗保护、导航与权限守卫、桌面外观/自定义壁纸解码存储、GitHub Release 在线更新与隔离验收套件 |
| `src/preload/index.cjs` | 面向受信任本地页面暴露版本化受限桌面桥，保持独立 CommonJS 边界 |

### 后台服务、共享契约与前端（`src/runtime`、`src/shared`、`src/renderer`）

| 路径 | 职责范围 |
| --- | --- |
| `src/runtime/workspace/` | 多路径受管项目注册表（`project-registry*.ts`）、文件读写与变更、Ripgrep 索引与符号搜索、Git 操作/监听/Worktree、轮次审阅快照与 Git AI 变更分析/隔离执行 |
| `src/runtime/plugins/` | 用户插件版本安装、依赖核验、启停回滚与源码转换流水线（`manager.ts`、`converter*.ts`） |
| `src/runtime/import/` | 历史 DSH 数据只读扫描、格式校验与 `data`/`config` 联合事务提交及崩溃恢复 |
| `src/runtime/terminal/`、`src/runtime/github/`、`src/runtime/filesystem/` | 受管 PTY 终端与 Shell 解析、GitHub 领域服务与 Windows 重试原子文件操作 |
| `src/shared/` | 无平台/无框架依赖的跨进程契约、统一输入校验（`validation.ts`）、Session 事件归一化与对话/轨迹/实时投影 |
| `src/renderer/src/models/workspace/` | 模块化的工作台 Store（`store.ts` 及按域拆分的 `store-*.ts` 协作者、`spaces.ts`、`view.ts`） |
| `src/renderer/src/plugins/` | 前端 Cordis 根、`MydshSlots` 插槽、内置业务插件与前端扩展加载器 |

### 核心装配与工作区包（`packages/`、`vendor/`、`scripts/`）

| 路径 | 职责范围 |
| --- | --- |
| `packages/runtime/` | 后台 `utilityProcess` 入口（`entry.mjs`）、核心插件清单（`roster.json`）、配置覆盖层（`config-editor.mjs`）、私有目录隔离与受保护 DACL（`private-files.mjs`、`windows-private-directory.mjs`）、目录框、共享模块解析与插件转换工具 |
| `packages/acp/client`、`packages/cli/cli-bridge`、`packages/mcp/mcp-client` | 外部 ACP 引擎池与会话编排、受控二级 `mydsh` CLI / MCP 本地桥接、双通道 MCP 客户端 |
| `packages/llm/llm-chatgpt`、`packages/llm/multimodal-helper`、`packages/compaction/compaction-chatgpt` | ChatGPT SIWC 订阅与原生压缩、多模态识图补盲与生图辅助 |
| `packages/connections/`、`packages/automation/`、`packages/preset/mydsh-presets`、`packages/interaction/auto-review` | SSH、多数据库工作区与连接权限、浏览器/桌面自动化、三套内置预设、保留工作区沙箱的单次提权审核 |
| `packages/desktop-services`、`packages/plugin-sdk`、`packages/ui-sdk` | 桌面专属 Remote 服务、后台插件 SDK（`@mydsh/sdk`）与前端插件 SDK（`@mydsh/ui`） |
| `packages/core`、`packages/session*`、`packages/llm`、`packages/api`、`packages/typert`、`packages/fs`、`packages/shell`、`packages/subprocess`、`packages/sandbox`、`packages/settings`、`packages/credentials`、`packages/workspace` 等 | 移植自 DeepSeek Harness 的核心领域包 |
| `vendor/`、`docs/upstream/dsh/`、`scripts/core/` | 固定基线的 Cordis / Loader / Include / Timer / Cosmokit / Schemastery；上游许可证与修改记录（见 [上游来源说明](upstream/dsh/README.zh.md)）；离线核心依赖闭包构建脚本 |

工作区在 `pnpm-workspace.yaml` 中统一登记 `packages/*`、`packages/*/*` 与 `vendor/*`。TypeScript 编译边界严格隔离：`tsconfig.json` 面向 Node / Electron 主进程与后台，`tsconfig.renderer.json` 面向前端，`tsconfig.tests.json` 面向测试；`pnpm run verify:architecture` 会阻止 renderer 导入 `node:`、`electron` 或 `src/runtime`，也阻止 `src/runtime` 依赖 Electron 或 React。

## 离线核心资源与 `~/.mydsh` 目录契约

构建后生成的 `lib/mydsh-runtime/`（打包后位于 macOS 的 `MyDSH.app/Contents/Resources/mydsh-runtime/` 或 Windows 的 `resources/mydsh-runtime/`）包含：

- `manifest.json`：平台、架构、应用版本、API 版本、数据格式版本、`archive: "runtime.asar"` 及逐文件大小、SHA-256 与执行权限。
- `runtime.asar`：后台纯 JS/JSON 模块与依赖闭包的单文件只读归档。
- `runtime.asar.unpacked/` 与平台固定工具链（如 Windows 随包 PowerShell 与 MinGit `tools/`）及第三方许可材料。

启动时直接从应用资源目录就地加载 `runtime.asar/entry.js`，不再向用户目录复制庞大文件树；应用升级后若检测到旧版遗留的 `~/.mydsh/runtime/<旧版本>` 副本（带 `.mydsh-install.json` 回执）或 `.trash-*` 目录，准备器会自动清理。

用户可写目录布局如下：

```text
~/.mydsh/
├── plugins/                        # 已安装的用户扩展（按 <插件标识>/<版本> 分目录）
├── config/                         # 受保护私有配置目录（macOS 0600 / Windows 受保护用户 DACL）
│   ├── cordis.patch.yml            # 活动业务插件配置覆盖（兼容自动迁移历史 settings.yaml）
│   ├── credentials.yaml            # 本地凭据文件提供方存储
│   ├── plugins.json                # 用户扩展启停与版本索引
│   ├── skills.json                 # 宿主级 Skills 停用列表
│   ├── mcp-servers.json            # MCP 服务无明文配置（密钥走凭据引用）
│   ├── acp-profiles.json           # 外部 ACP 引擎配置
│   └── orchestration-settings.json # 多 Agent 编排配置
├── data/
│   ├── format.json                 # 数据格式版本门禁
│   ├── projects.json               # 多路径受管项目注册表
│   ├── sessions/                   # Session 日志（按项目与会话分目录）
│   ├── attachments/                # 会话引用附件
│   ├── presets/                    # 用户复制/自定义的 Agent 预设
│   ├── storages/                   # 工作区与其他业务 JSON 存储
│   ├── plugins/                    # 各用户扩展专属数据目录（config.home）
│   └── .mydsh-imports.json         # DSH 导入幂等记录
├── conversions/                    # 插件转换任务源码副本、状态报告与产物
└── cache/                          # 可安全重建的运行缓存与更新包下载缓存
```

后台内部环境变量 `DSH_HOME` 固定指向 `MYDSH_HOME/data`，不触碰外部 DSH 数据目录；桌面外观、窗口布局、自定义壁纸与项目脚本偏好仍存放在 Electron `userData` 中，与后台业务配置分离。未打包源码开发态（`pnpm run dev` / `pnpm run dev:watch`）默认使用独立的 `MyDSH Dev` `userData` 与 `~/.mydsh-dev` 目录，可与已安装的正式版 `MyDSH` 并行运行而不争抢单实例锁或并发写同一数据目录；如需指向自定义目录，可显式设置绝对路径 `MYDSH_HOME`。测试与验收可通过绝对路径设置 `MYDSH_HOME` 实现完全隔离（拒绝相对路径），并由验收脚本在退出时清理临时目录。

## 启动、通信与退出生命周期

1. **单实例锁与导入恢复**：`src/main/index.ts` 启动前注册特权协议并取得应用单实例锁。进入就绪前先执行 `recoverDshImport`，确保任何中断的导入事务在创建空目录前得到完整恢复或显式阻断。
2. **核心就地校验与目录准备**：`runtime-install.ts` 校验随包 `manifest.json`、平台架构、`runtime.asar` 与 `data/format.json` 格式门禁，初始化 `~/.mydsh` 子目录并回收旧版遗留运行副本。
3. **后台装配与服务自检**：`runtime-supervisor.ts` 通过 `utilityProcess.fork` 拉起 `entry.mjs`。后台加载 `roster.json` 并应用 `cordis.patch.yml` 覆盖层，同时为文件工具与子进程沙箱挂载私有目录保护（屏蔽 `config/`、`cache/updates/` 与连接密钥目录），确认全部必需服务（包括 `directoryPickerController`、`mydshCliBridge` 等）就绪后回报主进程。
4. **受控 IPC 与背压流**：业务调用维持 Remote、Typert 与 Gateway 契约；内部 Fetch 形态的包装仅用于分发适配（支持 JSON 与 multipart 二进制载荷），没有任何 HTTP 监听或 Cookie 登录。事件流设置滑动窗口（`STREAM_WINDOW_SIZE = 32`），主进程完成投影处理后逐条确认；单条消息严格限制在 64 MiB 以内。进程异常退出后自动清理在途请求，重连只拉取新基线而不重放写操作。
5. **原生目录框协同**：目录选择走 `directoryPicker/pick`，由主进程持有当前窗口的原生系统选择框。取消返回 `null`；请求中止、后台退出或应用退出时立即关闭弹窗并丢弃迟到结果。
6. **有序退出**：应用退出先调用 `shutdownImportController` 等待在途导入结束，再进入运行监督器的 `shutdown`（与导入期间允许重启的 `stop` 区分，`shutdown` 后禁止异步回调重新拉起核心）。后台依次停止在途转换任务、释放 ACP 进程树、等待凭据原子写入完成并回收受管子进程；超时后仅终止本应用拥有的进程树。

## 常见故障排查

| 现象 | 排查要点与处理方式 |
| --- | --- |
| 启动页停留在核心校验或初始化失败 | 复制启动页诊断信息，检查应用资源目录 `mydsh-runtime` 是否完整以及 `~/.mydsh` 是否可写。资源包损坏请重新安装应用，无需删除用户会话或配置。 |
| 提示数据格式版本不兼容 | 升级到支持该数据格式的 MyDSH 版本；切勿手工篡改 `data/format.json` 或替换核心目录绕过门禁。 |
| 提示导入恢复记录损坏或旧副本无法复原 | **务必保留 `~/.mydsh/.import-*`**，切勿将其当缓存删除；排除磁盘权限或空间问题后重新触发恢复。详情见 [从 DSH 导入数据](data-import.zh.md)。 |
| 核心加载超时或内置插件初始化失败 | 查阅启动诊断中的失败插件名与后台错误日志，核对随包原生模块完整性；用户扩展无法卸载核心基础服务，不要通过安装全局 DSH 尝试修补。 |
| 模型列表可见但调用提示缺少凭据 | 在「设置 → 模型」填写并保存密钥（写入 `config/credentials.yaml`，普通配置仅留引用）。启动环境变量注入的凭据为只读且优先级更高。 |
| 用户插件启停、更新或回滚失败 | 在左侧「插件」页查看具体错误与依赖关系，必要时回退到上一可用版本；若存在运行中任务或未保存编辑，请先收尾后再执行挂起切换。 |
| 插件源码转换构建失败 | 查看 `~/.mydsh/conversions/<任务ID>/` 内的状态与报告，在保留源码上修复后重跑验证；失败产物不会覆盖正在运行的插件。 |
| 后台异常重启后会话恢复 | 等待核心就绪并同步新状态基线；核对文件与命令现状后再决定是否重发写操作，不能假定取消已撤销外部命令的副作用。 |

## 本地检查与真实窗口验收

- **静态与单元测试全套门禁**：`pnpm run check`（包含增量类型检查、格式校验、Oxlint、债表核验、中文注释校验、Vitest 全部测试及独立性/架构/资源/文案检查）。
- **源码态真实 Electron 验收**：`pnpm run verify`（或快速冒烟 `pnpm run verify:smoke`）；打包制品首次启动与工具链验收运行 `pnpm run verify:package:runtime`。所有截图、日志与隔离数据均落在系统临时目录并在退出后清理。
- **原生目录框专项验收**：运行 `node scripts/verify-source-runtime.mjs --directory-picker`，按提示首次点取消、二次选择日志打印的临时项目路径，随后自动核验创建与取消链路。
- **人工交互隔离模式**：在隔离环境中传入 `--verify --verify-interactive` 可复用临时 `MYDSH_VERIFY_HOME`，跳过自动点击与自动退出，待控制台打印 `desktop-shell-interactive-ready` 后即可手工操作（仍需由启动脚本管理超时与退出清理）。

真实模型调用与 AI 插件转换需有效模型配置，确定性测试夹具通过不等同于实网模型链路验收。打包与签名流程见 [发行说明](release.md)，前端浮岛与插槽体系见 [前端维护指南](renderer.md) 及 [插件与 AI 转换开发指南](plugin-development.zh.md)。
