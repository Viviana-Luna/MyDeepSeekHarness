# MyDSH 编码与调度模式

MyDSH 按模型的后训练原语差异维护三套相互独立的内置 Agent 预设（由 `packages/preset/mydsh-presets` 提供），并通过 `@mydsh/cli-bridge` 将低频、Schema 较重的自研能力（数据库、SSH、浏览器 CDP、系统级 Computer Use 与插件转换工具）从一级工具列表下沉为按需 Skills + 受控二级命令行 `mydsh`，控制常规对话的上下文开销。

## 三套内置预设

| 预设标识 | 适用场景 | 一级工具集 | 上下文压缩与辅助能力 |
| --- | --- | --- | --- |
| `standard`（标准模式） | 通用大模型与多工具协作 | `read`、`edit`、`write`、支持后台作业的 `bash` / `powershell`（Windows 附加原生 `glob` / `grep`）、`update_plan`、`job_output` / `job_kill`、`web_search` / `web_fetch`、`ask_user_question`、`exit_plan_mode`、`skill`、`subagent` / `subagent_fork`、`goal` 与 `present`；不暴露 `apply_patch` 与外围业务 Schema | 装配 `@mydsh/compaction-chatgpt` 与工具结果裁剪（`tool-result-pruner`），内置 `mydsh-capabilities` 与 `mydsh-plugin-development` Skills |
| `minimal`（极简模式） | 纯代码读改与低噪音执行 | POSIX 下仅保留 `read`、`edit`、`write`、`bash` 四项工具；Windows 下为 `read`、`edit`、`write`、`powershell`、`glob`、`grep`（隔离继承外围工具） | 项目与用户 Skills 通过 `read` 按需读取，保留上下文压缩与 `/compact` |
| `gpt-coding`（ChatGPT） | GPT / Codex 后训练体系 | `read`、`view_image`、`exec_command`、`apply_patch`、`update_plan`、`job_output` / `job_kill`、`web_search` / `web_fetch`、`ask_user_question`、`exit_plan_mode`、`skill`、`present`（Windows 补充 `glob` / `grep`）；**不暴露 `write` 与 `edit`** | 配置 `@mydsh/compaction-chatgpt`（`maxTokens: null`），在上下文窗口 80% 处启用 Responses 原生压缩，非 ChatGPT 提供方自动回退文本摘要 |

### 历史预设兼容与动态工具边界

- **旧标识平滑映射**：`packages/preset/agent-preset-registry` 自动将历史会话或旧配置中的 `efficiency` 映射至 `minimal`，将 `wish`、`mydsh`、`ptc`、`cordis`、`coding-focused` 与 `work` 映射至 `standard`。用户复制到个人目录（`~/.mydsh/data/presets`）的自定义预设直接引用随包模块，并在加载时自动清理早期 `{{cwd}}` 系统提示词兼容后缀。
- **多模态与 MCP 按需挂载**：`@mydsh/multimodal-helper` 在原生多模态主模型上保持零额外工具 Schema 旁路；仅当主模型不支持图像输入且已启用识图辅助时，动态注入 `inspect_image` 并透明转译图片消息，开启生图辅助时按需挂载 `generate_image`。`@mydsh/mcp-client` 将已启用的外部 MCP 服务工具异步挂载至原生会话，并按能力向外部 ACP 会话注入。

## 二级受控命令行 `mydsh` 与评测

`@mydsh/cli-bridge` 在隔离的 Cordis 作用域内装配外围业务工具，仅在受管 Shell 会话中经 `ctx.shellEnv` 注入一次性内存租约和临时 `mydsh` 垫片：

- **传输与权限**：`mydsh` 通过本地 Unix Domain Socket（macOS）或带 Low-Integrity 标签及当前用户 DACL 的 Windows Named Pipe 回调后台服务，不监听 HTTP/TCP 端口，也不向子进程环境变量泄露凭据。所有工具调用仍经过原有权限门禁、审批与审计日志。
- **参数发现与流式输入**：支持 `mydsh --help`、`mydsh <domain> --help`、`mydsh <domain> <action> --help` 逐级查阅参数 Schema，以及 `--<字段名>-stdin` 流式传参；浏览器与桌面截图类命令自动将图像写入运行期私有目录并返回 `image_path`，供 `read` 或 `view_image` 读取。
- **外部 ACP 代理桥接**：在 `@mydsh/acp` 会话中，外围能力同样由受控租约驱动并按引擎能力过滤注入，退出时随进程树一并释放。

### Harness 评测命令

执行以下命令运行离线 Schema 体积预算与二级 CLI 沙箱安全闭环评测：

```sh
pnpm run eval:harness
```

附加 `-- --live --provider <提供方标识> --model <模型标识>` 可在隔离临时目录中对比真实大模型的端到端基准表现。

## 设计参考来源

- [Codex 系统提示词](https://github.com/openai/codex/blob/c2f7fe89d87ce853900d0b5cb1f5dc4863e44d73/codex-rs/core/gpt-5.2-codex_prompt.md) 与 [`exec_command` 实现](https://github.com/openai/codex/blob/c2f7fe89d87ce853900d0b5cb1f5dc4863e44d73/codex-rs/core/src/tools/handlers/unified_exec/exec_command.rs)（基线修订 `c2f7fe89d87ce853900d0b5cb1f5dc4863e44d73`）
- [OpenAI `apply_patch` 工具文档](https://developers.openai.com/api/docs/guides/tools-apply-patch)
- [pi 系统提示词](https://github.com/badlogic/pi-mono/blob/200387122ca450d6387f033949423114a270b96c/packages/coding-agent/src/core/system-prompt.ts)、[`read` 工具](https://github.com/badlogic/pi-mono/blob/200387122ca450d6387f033949423114a270b96c/packages/coding-agent/src/core/tools/read.ts) 与 [`edit` 工具](https://github.com/badlogic/pi-mono/blob/200387122ca450d6387f033949423114a270b96c/packages/coding-agent/src/core/tools/edit.ts)（基线修订 `200387122ca450d6387f033949423114a270b96c`）
