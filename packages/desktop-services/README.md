# MyDSH 桌面业务服务

`@mydsh/desktop-services` 汇总运行在 MyDSH 后台 Runtime 中的自有桌面远程服务，复用 `src/runtime/workspace`、`src/runtime/terminal` 与 `src/runtime/github` 等单一事实源码，本包负责 Cordis 生命周期编排与 `@Remote` 契约暴露。发送方校验、原生对话框与系统文件管理器等权限操作继续由 Electron 主进程持有。

## 构建方式

`build.mjs` 将后台所需源码复制到系统临时目录中的隔离标准包，先运行独立 TypeScript 严格检查，再交给随包 Typert 编译器生成宿主注册清单（`./typert`）与客户端调用契约（`./remote`），最后在 `finally` 中删除临时目录。构建过程不读取 renderer `tsconfig`，也不以运行时反射替代编译期校验。

完成基础核心库编译后，可调用 `buildDesktopServices(toolchainDirectory, destinationDirectory)` 或直接执行：

```sh
node packages/desktop-services/build.mjs
```

Runtime 装配时先向 `ctx.typert` 注册 `@mydsh/desktop-services/typert` 导出的 `TYPERT`，再挂载 `@mydsh/desktop-services` 并传入随应用交付的 `ripgrepPath`、`dataDirectory` 与 `workDirectory`。

## 主要远程服务契约

- `mydshWorkspace`：管理已授权项目基线（`sync` / `clear` 仅限可信主进程调用）、项目内文件/Git/索引与 AI 提交操作（`call`）、显式文件引用校验（`resolveDroppedFiles`）及按项目合并的变更流（`events`）。其他后台服务通过 `ctx.mydshWorkspace.registry.resolveProjectDirectory(projectId)` 获取已授权目录，不在主进程维护第二份注册表。
- `mydshTerminal`：按主进程提供的窗口标识隔离控制 PTY 生命周期（`create` / `ready` / `write` / `resize` / `close`）并提供带积压上限保护的事件流（`events`）；取消订阅只结束本次监听，停止服务时才统一关闭全部 PTY。
- `mydshSessions` / `mydshProjects` / `mydshJobs` / `mydshActivity` / `mydshSessionHandoff` / `mydshWorktree` / `mydshOrchestration` / `mydshGitHub` / `mydshSkills` / `mydshMcpRemote`：围绕统一 Gateway 传输暴露会话管理、多路径项目、命令任务、会话转交、Worktree、多 Agent 编排、GitHub 协作、Skills 与 MCP 管理能力。
