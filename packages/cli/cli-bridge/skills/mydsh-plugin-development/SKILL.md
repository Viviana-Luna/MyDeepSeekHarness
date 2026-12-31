---
name: mydsh-plugin-development
description: 在 MyDSH 中创建或修改自定义 Agent 预设、开发原生插件，或将仅支持 DSH 的插件实际改写为 MyDSH 插件。
---

动手前请先用文件读取工具查阅同目录 `development.md`（若在源码开发环境尚未生成离线包，直接阅读仓库 `docs/plugin-development.zh.md`），再核对目标源码与 MyDSH SDK 契约。严禁把安装 DSH 插件当成直接导入；必须针对 MyDSH 桌面接口实际改写并验证运行结果。

所有插件自省与转换命令均通过受控 CLI `mydsh plugin` 在 Shell 中执行（先运行 `mydsh plugin --help` 或 `mydsh plugin <action> --help` 核对参数）：

1. 运行 `mydsh plugin inspect`（不传 `query` 列出全部自省提供方，传 `--json '{"query":...}'` 查询契约详情），核实真实宿主服务、事件与前端插槽协议；前端公开接口见运行核心 `node_modules/@mydsh/ui/README.md`，后台接口见 `node_modules/@mydsh/sdk/README.md`。
2. 迁移已有插件时运行 `mydsh plugin prepare`（支持 `--kind local|git|npm`），保留原来源，并在返回的独立工作目录中用普通文件读写/编辑工具改写源码；全新插件先在工作目录写好源码与清单，再通过 `local` 来源建立转换任务。
3. 复用宿主提供的共享 Cordis、React、`@mydsh/sdk` 与 `@mydsh/ui` 实例，不得复制 DSH WebUI、依赖其私有插槽或另起 HTTP/TCP 监听端口；所有句柄与订阅必须随插件 Cordis 生命周期释放。
4. 运行 `mydsh plugin validate --id <任务ID>` 并修复全部类型与构建错误；安装前先向用户清晰说明已实现的能力与已知限制，再运行 `mydsh plugin install --id <任务ID>`（会触发受信任原生代码安装审批，请留足命令超时时间）。
5. 创建自定义 Agent 预设时，参照运行核心 `node_modules/@mydsh/presets/presets` 中的内置三套预设（`standard`、`minimal`、`gpt-coding`），写入 `${MYDSH_HOME}/data/presets/<id>/`，提供 `preset.yml`（含中文名称与描述）与 `agent.cordis.yml`；禁止修改内置预设或运行核心文件。
