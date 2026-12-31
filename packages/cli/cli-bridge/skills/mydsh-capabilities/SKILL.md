---
name: mydsh-capabilities
description: 调用 MyDSH 桌面工作台的受控二级能力（数据库连接查询/变更、SSH 远程操作、浏览器 CDP 操控、系统级桌面 Computer Use）。当任务涉及数据库、SSH 服务器、网页自动化或桌面窗口交互时加载本技能。
---

MyDSH 将数据库、SSH、浏览器自动化与系统级桌面操控统一收敛在受控命令行 `mydsh` 中。`mydsh` 已自动加入当前受管 Shell 会话的 `PATH`，经由本地安全 IPC 与一次性会话租约回调后台服务，过程中不向环境变量或终端暴露任何密码与私钥。

## 命令发现（先查帮助再调用，避免臆测参数名）

在 Shell 工具（`bash` / `powershell` / `exec_command`）中按需查询：

```sh
mydsh --help
mydsh <domain> --help
mydsh <domain> <action> --help
```

四大核心业务领域：

- `mydsh db`：`list`（查看已开放数据库连接）、`schema`（查询库/表/字段/索引结构）、`query`（只读 SQL 查询）、`mutate`（需审批的写入或 DDL 变更）
- `mydsh ssh`：`list`（查看已开放 SSH 主机）、`ls`、`read`、`write`（SFTP 远程目录与文件读写）、`exec`（受控远程命令执行）
- `mydsh browser`：`status`、`tabs`、`navigate`、`snapshot`（提取页面 `@eN` 交互元素树）、`click`、`type`、`press-key`、`select`、`scroll`、`wait`、`diagnostics`、`screenshot`
- `mydsh computer`：`status`、`screenshot`、`focus-window`、`click`、`drag`、`scroll`、`type`、`key`

## 参数传入与跨平台防转义建议

1. **普通标量参数**：直接使用 `--kebab-case` 选项名（自动映射到底层 `snake_case` 参数），例如：
   ```sh
   mydsh db list
   mydsh browser navigate --url https://example.com
   mydsh browser click --ref @e2 --snapshot-id snap_1
   ```
2. **多行 SQL、脚本或包含复杂引号的内容**：优先使用 `--<字段名>-stdin` 或 `--json-stdin` 经标准输入管道传入，避免手工转义引号出错：
   - macOS / Bash：
     ```sh
     cat <<'SQL' | mydsh db query --connection-id prod --sql-stdin
     SELECT status, COUNT(*) AS total FROM orders WHERE created_at >= '2026-01-01' GROUP BY status;
     SQL
     ```
   - Windows / PowerShell（使用单引号 here-string，切勿套用 Bash heredoc）：
     ```powershell
     @'
     SELECT status, COUNT(*) AS total FROM orders WHERE created_at >= '2026-01-01' GROUP BY status;
     '@ | mydsh db query --connection-id prod --sql-stdin
     ```
3. **查看多模态截图**：`mydsh browser screenshot` 与 `mydsh computer screenshot` 会在返回 JSON 的 `image_path` 字段提供本地截图文件路径，随后调用 `read`（标准模式）或 `view_image`（ChatGPT 模式）读取该路径即可查看画面。
4. **人工审批与超时控制**：数据库变更、SSH 写文件与非只读命令、首次访问未授权域名以及桌面键鼠操控均会弹出交互确认卡等待用户批准。调用这类命令时请设置充足的 Shell 超时（建议 120～300 秒）或配合 `job_output` 等待完成，切勿在等待期间重复触发同一写操作。
