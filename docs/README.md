# MyDSH 文档索引

本目录汇总 MyDSH 的系统架构、功能边界、工程规范、扩展开发与打包发版文档，面向应用开发者、插件作者与维护者查阅。

## 架构与核心维护

| 文档 | 说明 |
| --- | --- |
| [运行时维护与故障排查](dev.md) | 进程边界、模块化源码地图、`~/.mydsh` 数据与私有配置布局、启停链路及常见排障 |
| [前端维护指南](renderer.md) | 浮岛外壳、液态玻璃分层预算、模块化工作台 Store、工作标签、对话与设置体系 |
| [代码规范](code-style.md) | Prettier 格式、文件/函数规模上限、命名约定、中文注释要求与自动门禁清单 |

## 核心功能与运行机制

| 文档 | 说明 |
| --- | --- |
| [编码与调度模式](agent-modes.md) | `standard` / `minimal` / `gpt-coding` 三套预设、二级 `mydsh` CLI 与 Harness 评测框架 |
| [Git AI 提交](git-ai-commit.md) | 变更分组审阅、后台快照与锁保护、提交校验边界及配额限制 |
| [单次提权自动审核](../packages/interaction/auto-review/README.md) | `auto-review` 在保留工作区沙箱下的复核规则、只读取证上限与审计留痕 |
| [输入区读数条窄窗口适配记录](composer-readings-visibility.zh.md) | 读数条容器宽度分级降级、会话标签透镜对齐与矩形位移纹理性能优化记录 |

## 插件体系、数据迁移与上游归属

| 文档 | 说明 |
| --- | --- |
| [插件与 AI 转换开发指南](plugin-development.zh.md) | 后台 Cordis 扩展清单、生命周期、Typert Remote 导出与转换器工作流 |
| [前端界面插件指南](../src/renderer/src/plugins/README.md) | 前端 Cordis 上下文、`MydshSlots` 浮岛插槽、作用域与 `mydsh-plugin:` 加载协议 |
| [后台插件 SDK 说明](../packages/plugin-sdk/README.md) | `@mydsh/sdk` 导出契约、编译要求与持久化约束 |
| [前端插件 SDK 说明](../packages/ui-sdk/README.md) | `@mydsh/ui` 类型闭包、前后台独立 `tsconfig` 边界与远程调用方法 |
| [从 DSH 导入数据](data-import.zh.md) | 历史 DSH 会话、项目、配置与凭据的只读预览、联合事务提交及 ZIP 会话导出 |
| [上游来源与适配记录](upstream/dsh/README.zh.md) | DeepSeek Harness 固定基线提交、原始 MIT 许可证留存与 MyDSH 差异清单 |
| [历史记录：外部 Host 阶段的插件能力](host-plugin-gaps.md) | 独立运行时落地前的外部 Host 调研基线，记录投影、事件与白名单契约由来 |

## 构建、视觉资产与发行

| 文档 | 说明 |
| --- | --- |
| [发行说明](release.md) | 在线更新机制、macOS / Windows 构建打包、离线核心交付、签名策略与 GitHub Release 流程 |
| [视觉资产说明](../assets/README.md) | 应用图标源图、`app-icon.icns` 校验与单张通用启动插画（`startup.png`）规格 |
