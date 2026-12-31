# MyDSH 后台插件 SDK

`@mydsh/sdk` 由 MyDSH Runtime 在运行期提供唯一共享实例。后台扩展应直接从 `@mydsh/sdk` 导入框架能力，不得自行打包或私自安装第二份 Cordis。

## 公开导出

- `Context`、`Service`、`definePlugin`：沿用 Cordis 的依赖注入与可撤销资源作用域。
- `schema`：复用运行核心内置的 Schemastery 配置校验器。
- `defineTool`、`validateArgs`：定义类型化 Agent 工具并执行参数校验；经 `ctx.tools.register()` 注册后自动接入权限门禁与审批流程。
- `Remote`、`RemoteScope`、`RemoteError`、`TypertRemoteService`、`bindTypertRemote`：复用宿主 Typert Remote 契约，不另建独立 RPC 或 HTTP 通道。
- `MYDSH_API_VERSION`：当前插件 API 主版本号（`1`）。

## Remote 契约与编译要求

插件转换器在后台源码中检测到 `@Remote` 或 `@RemoteScope` 后，会调用随包 Typert 编译器生成 `./typert` 与 `./remote` 产物；若清单缺少对应导出、方法缺少显式类型或引用了私有边界类型，校验将直接失败，不回退到运行时反射。插件管理器会把生成的契约与后台入口挂载到同一 Cordis 作用域下，停用时同步注销。

声明了 Remote 服务的后台插件应采用 `src/` 源码布局，在 `package.json` 中公开：

- `./typert` 指向 `lib/typert.host.js` 与 `lib/typert.host.d.ts`
- `./remote` 指向 `lib/typert.remote-client.js` 与 `lib/typert.remote-client.d.ts`
- `files` 列出上述生成产物及 `lib/typert.remote-client.d.ts.map`

后台公开的自定义参数或返回值类型须从非根类型子路径导出。只消费既有核心服务、不新公开 Remote 方法的插件无需配置上述生成产物。

## 生命周期与边界

- 宿主会向后台插件注入 `MydshPluginConfig.home`，所有持久化状态均应写入该专属目录，而非插件安装目录。
- 定时器、订阅流与外部连接必须通过 `ctx.effect()` 登记释放回调，并在释放函数内等待资源完全退出。
- 前端扩展界面使用独立的 `@mydsh/ui` 与浮岛插槽；本后台 SDK 不提供通用 Electron IPC，也不开放任意桌面系统调用。
