# 安全政策

MyDSH 具备本地文件读写、持久化 Shell、Git、SSH、多数据库查询与变更、外部 ACP 代理以及浏览器／系统桌面自动化能力。本文件说明 MyDSH 的安全边界、非目标范围以及私密漏洞报告流程。

## 安全模型与设计边界

在评估潜在隐患或撰写漏洞报告时，请先对照以下既有架构假设：

- **本地零端口通信**：应用内部不监听 HTTP/TCP 端口，也不探测或接管外部 DSH 进程。Renderer 与主进程经受限版本化 Preload IPC 通信，主进程与后台 `utilityProcess` 经 Electron `ParentPort` 传递 Remote / Typert 消息；受控二级命令行 `mydsh` 仅通过带单次内存租约的本地 Unix Domain Socket 或受保护 Windows Named Pipe 回调宿主。
- **渲染进程隔离与输入复核**：Renderer 强制开启 Chromium Sandbox 与 Context Isolation、禁用 Node Integration；内嵌浏览器视图（`WebContentsView`）运行在独立持久化 Session 中，不注入任何 MyDSH 业务或文件 IPC。主进程在所有 IPC 入口复核发送方、主 Frame 来源、操作白名单及参数结构。
- **凭据与私有配置保护**：模型 API 密钥、MCP 凭据与连接密钥均保存在受保护私有目录（`~/.mydsh/config/credentials.yaml` 及连接密钥目录，macOS 为 `0600` 权限，Windows 为仅当前用户与 SYSTEM 可访问的受保护 DACL）。普通配置文件只保存引用，不落盘明文；后台文件与 Shell 沙箱显式屏蔽私有配置与更新缓存目录的读写。仅受信任本地设置页可在用户主动触发「显示」或「复制」时按需向主进程取读明文，隐藏或关闭后立即清零，不暴露给 Agent、普通日志或远端插件。
- **权限预设与审批限制**：工作区越界写操作、高危数据库 DDL、无 `WHERE` 删改与提权操作默认进入人工确认。实验性单次提权自动审核（`auto-review`）维持 `workspace-write + ask` 沙箱基线，依赖模型辅助复核，存在误判风险且不构成操作系统级强制证明，详见 [单次提权自动审核](packages/interaction/auto-review/README.md)。
- **用户插件信任前提**：安装到 `~/.mydsh/plugins` 的用户扩展在宿主进程中作为受信任原生代码运行。Cordis 作用域与 React 错误边界只提供依赖隔离、故障降级与资源回收，不充当恶意代码沙箱，请勿安装来源不明的插件。

进程职责、数据目录与离线核心校验流程的完整说明见 [运行时维护与故障排查](docs/dev.md)。

## 私密报告流程

如发现潜在安全漏洞（包括但不限于 IPC 越权、路径穿越、凭据泄露、沙箱逃逸、跨站或外部网页提权、未授权命令执行），请**不要**在公开 Issue、Discussion 或 Pull Request 中直接贴出利用步骤。

请通过仓库私密渠道提交：

1. 前往 [GitHub Security Advisories](https://github.com/Viviana-Luna/MyDeepSeekHarness/security/advisories/new) 创建私密安全报告。
2. 报告内容建议包含：
   - 受影响的操作系统、架构、版本号或提交哈希
   - 漏洞影响面及触发前置条件
   - 最小化复现步骤或概念验证说明
   - 可行的缓解建议或修复思路（如有）

维护者收到后会尽快确认影响范围并制定修复方案，待修复版本发布后再与报告人协商公开致谢与说明时机。
