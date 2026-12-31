# `@mydsh/cli-bridge`

MyDSH 后台二级受控 CLI 桥与本地 MCP 工具转发插件。

## 架构与安全边界

- **工具隔离作用域**：在后台 Runtime 创建隔离 `tools` 与 `systemPrompt` 的 Cordis 子作用域，挂载数据库、SSH、浏览器自动化、系统桌面操控、Cordis 自省及动态扩展工具，避免将数十个外围工具 Schema 直接注入一级模型上下文。
- **内存租约鉴权**：经 `ctx.shellEnv` 为每次受管 Shell 调用签发高熵一次性内存租约，绑定当前会话 `Agent` 实例；同时支持向外部 ACP 会话签发带能力域白名单的受控长租约。环境变量中绝不暴露任何业务密钥或凭据。
- **本地私有 IPC**：仅绑定本地操作系统通道（POSIX `0700` 临时目录下的 Unix Domain Socket；Windows 带当前用户、登录会话与 SYSTEM 受保护 DACL 及 Low-Integrity 标签的 Named Pipe），不监听任何 TCP/HTTP 端口。
- **复用全链路守卫**：命令执行与 MCP 分发完整复用主会话校验、参数 Schema 校验、原工具 `output.render` 清洗与截断、插件安装交互审批及多模态截图私有落盘返回路径。
