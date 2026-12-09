# @mydsh/acp

MyDSH 内置的通用 **Agent Client Protocol（ACP）** 客户端服务与受控外围工具 MCP 桥。

## 职责与边界

- 经 `stdio` JSON-RPC 2.0 驱动本机已安装的未经修改的外部 ACP Agent（内置 `Antigravity` 逻辑命令预设 `agy acp`，并支持任意自定义 ACP CLI 配置）。
- 不内置专有 CLI 二进制，不读取或复用外部 OAuth 凭证，不监听任何 HTTP 端口。
- 复用 `@mydsh/cli-bridge` 的本地 Named Pipe / Unix Socket 与域级租约，通过 ACP 原生 `mcpServers` 向外部 ACP 会话按需开放数据库、SSH、内置浏览器与 Computer Use 能力，并通过内存桥接顶层 `Agent` 将 `ctx.userQuestions` 确认卡与提权审批转发至当前 ACP 浮岛。
- 历史会话严格隔离归属：仅记录并列举由 MyDSH 自己发起的 ACP 对话（持久化在 `~/.mydsh/data/acp/sessions.json`），不拉取外部引擎 `session/list` 中由其他客户端在同工作区产生的历史会话，也拒绝恢复或远端删除未归属 MyDSH 的外部会话。
- 所有 Remote 接口均要求主进程注入的 `windowToken`，退出、窗口关闭或重载时经 `closeAll` 清理全部子进程树、租约与连接授权。
