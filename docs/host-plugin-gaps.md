# 历史记录：外部 Host 阶段的插件能力调研

> **历史背景说明**：本文档留存的是 MyDSH 早期作为外部 DSH 客户端时的调研基线、接口统计与验收边界。文中涉及的外部 Host、本地 HTTP 端口、Cookie 鉴权以及“禁止随包核心”等约束均已被当前的独立 `utilityProcess` 运行时架构取代，不再代表现行开发规范；文中记录的通用「插件状态与操作」面板亦已移除。保留本文仅供追溯 Session 投影、事件转发与固定动作白名单的设计渊源；现行进程与目录契约见 [运行时维护与故障排查](dev.md)，扩展机制见 [插件与 AI 转换开发指南](plugin-development.zh.md)。

在该历史阶段，桌面端支持通过公开协议消费 DSH 插件的非 UI 能力，由自有 renderer 展示状态并调用适配后的固定动作，不加载插件自带 WebUI。当时重点打通了未知会话投影、Host 变更事件与目标/子智能体 RPC 三条链路。

## 三个核心缺口的调研结论

| 议题 | 历史根因 | 落地改动 | 仍待上游公开契约 |
| --- | --- | --- | --- |
| 未知会话投影丢失 | 解析层只白名单提取 `title`、`modelSelection`、`permissions`，其余实时状态被丢弃 | 按会话建立有界 JSON 投影缓存，支持基线与增量同步及折叠查看 | 无；插件遵守公开 Session projection 协议即可 |
| 变更事件消费不足 | Host 固定转发名单之外无法订阅，桌面端也漏接了多条已有事件 | 接入设置文档、模型适配器、凭据引用与目标激活变化事件驱动刷新 | 插件自定义事件的注册、授权与订阅协议 |
| 插件 RPC 无法触达 | 桌面固定白名单未映射插件自有接口 | 补齐目标 7 项与子智能体 3 项公开操作映射及对应校验 | 可发现、带 Schema 描述且经授权的插件动作清单 |

上述统计按当时基线 DSH `0.1.5-rc.2` 公开 Remote 声明核对（15 个包静态声明 84 个方法，不代表具体 profile 实装数）；桌面操作白名单由 45 项扩展至 55 项。

## 一、通用会话投影缓存与水位控制

### 设计要点

`session/control` 的基线/增量与 `session/follow` 快照均已携带插件投影；逐一硬编码键名无法覆盖持续新增的插件状态。当时的改造落地在以下模块：

- [共享投影契约](../src/shared/plugin-projections.ts)：通过 `parsePluginProjectionChange` 与 `PluginProjectionCache` 提供有界通用投影存储。
- [Session 实时解析](../src/shared/session-live.ts)：继续对 `title`、`modelSelection`、`permissions` 保持严格专用通道校验，无效已知键不回退至通用通道。
- [实时流适配](../src/main/host/session-stream.ts)：以 `emitProjectionBaseline` 明确区分完整快照与增量更新。
- [工作台 Store](../src/renderer/src/models/workspace/store.ts) 与 [Host RPC 适配器](../src/main/host/host-client.ts)：对列表、单页拉取与实时流执行一致的内存预算限制，防止一次性拉取绕过流配额。

核心边界约束如下：

- **容量与类型预算**：单值上限 128 KiB；单会话最多 128 个未知键且总计不超过 1 MiB；缓存全局上限 256 个会话、8 MiB。仅接受有限深度的纯 JSON 值，拒绝循环引用、非有限数字与特殊对象。
- **水位防乱序**：基线记录 `asOfSeq`，各键独立维护自身水位。同序号不同键可并行接收，旧增量不能覆写新值；迟到基线保留较新的键并移除基线中已消失的旧键。空会话快照允许 `asOfSeq = -1`，增量序号必须为非负安全整数。
- **隔离与展示**：超限或非法条目被静默省略并仅展示省略计数（不把原始值写入诊断日志）；流重置、重连与会话移除时同步清理缓存，防止切换会话后旧 `follow` 回调污染新会话。当时界面以纯文本 JSON 折叠展示，不解析 HTML 也不派生可执行动作。

## 二、消费 Host 固定转发事件

该基线下 `$events` 通道固定转发 19 条事件（17 条 `emit` 与审批、提问 2 条 `waterfall`），不支持客户端动态订阅名单外事件。[Host 事件契约](../src/shared/host-live.ts) 补齐了以下四条事件的严格解析，由 Store 与 [设置中心 Hook](../src/renderer/src/features/settings/useSettingsCenter.ts) 消费：

| 事件名 | 当时界面联动策略 |
| --- | --- |
| `settings/document-updated` | 设置中心打开时重读公开设置并刷新当前会话模型目录 |
| `llm/adapters-updated` | 刷新模型提供方列表、设置中心与模型目录 |
| `credentials/reference-updated` | 刷新凭据配置态与模型目录，事件本身不传输密钥值 |
| `goal/activation-changed` | 触发当前会话目标面板重读运行期激活态 |

补齐后桌面共消费 12 条转发事件，其余 `api-session/activity` 与 6 条 `cordis/*` 事件未建立界面依赖。所有刷新均由事件驱动而非轮询；通过代次防止旧读取覆盖新读取，并在设置保存期间延后重读、保留用户未保存的草稿输入。

后续若要在通用插件层面支持任意自定义事件，上游契约至少需要明确：稳定事件名与插件归属、版本化 Payload Schema、客户端可见范围与敏感字段过滤、订阅失败与重连基线语义，以及体积和速率上限。

## 三、固定产品动作白名单与插件 RPC

通过 `DSH_HOST_OPERATIONS`、`OPERATION_CANDIDATES` 与 `parseOperation` 维持严格白名单边界，在 [Host RPC 适配器](../src/main/host/host-client.ts) 与 [共享插件契约](../src/shared/plugin-capabilities.ts) 中新增 10 项固定映射：

| 桌面操作名 | 映射 endpoint |
| --- | --- |
| `getSessionGoal` / `createSessionGoal` / `editSessionGoal` / `pauseSessionGoal` / `resumeSessionGoal` / `completeSessionGoal` / `clearSessionGoal` | `goals/{get,create,edit,pause,resume,complete,clear}` |
| `listSessionSubagents` / `promptSessionSubagent` / `interruptSessionSubagent` | `subagents/{list,prompt,interruptByParent}` |

关键校验与生命周期规则：

- 目标类调用将 `sessionId` 映射为协议要求的 `args.agentId`，写操作必须携带目标 `id` 与 `revision`，版本冲突时提示刷新而不覆盖；激活态以 RPC 返回值为准，不凭持久投影猜测。
- 子智能体交互限定于 `continuable` 模式，由后台校验父子归属；发送仅支持纯文本，失败重试沿用原请求标识，修改文案后重新分配标识。
- 全部动作限制字段白名单、长度与枚举值，结果只提取前端所需的已校验字段；按 401/403/404 与业务冲突给出中文提示，并随连接重置、页面导航或组件卸载取消在途请求、丢弃迟到回调。

## 延续至今的安全铁律

尽管运行宿主已切换为随包独立运行时，调研阶段确立的几条核心安全原则至今仍严格执行：

1. 不通过无限扩充硬编码白名单键来承载插件投影，也不在缺少契约时靠前端轮询模拟事件广播。
2. 不引入“任意转发 endpoint”的泛化通道，不把 URL、通道名或 endpoint 决策权交给 renderer，也不以前缀放行绕过固定动作白名单。
3. 接口可发现不等于默认授权，凭据写入、敏感配置与破坏性操作始终保持独立的权限与主进程校验边界。
4. 不加载第三方或上游自带 WebUI，全部桌面展示由自有 renderer 承接。
