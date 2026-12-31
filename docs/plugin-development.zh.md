# MyDSH 插件与 AI 转换开发指南

MyDSH 核心运行时随应用打包在只读资源目录 `mydsh-runtime/runtime.asar` 中并就地加载；用户扩展独立安装于 `~/.mydsh/plugins/<插件标识>/<版本>`。核心随桌面应用整体升级，用户扩展可单独安装、启停、升级与版本回退。

## 信任模型与生命周期

用户扩展在运行期属于**受信任原生代码**：后台入口直接运行在 MyDSH Runtime `utilityProcess`，前端入口挂载在宿主 React 组件树中。Cordis 作用域与 React 错误边界负责依赖注入、故障隔离与资源回收，但不构成恶意代码操作系统沙箱；清单中的 `capabilities` 仅作为安装与权限说明呈现给用户。

后台插件导出标准 Cordis `apply(ctx, config)`（ESM 格式），必须通过 `ctx.effect()`、`ctx.on()`、`ctx.plugin()` 绑定所有定时器、事件订阅与外部句柄，并在释放回调中等待异步清理完成。所有插件自有持久化数据应写入宿主注入的 `config.home`，禁止向插件安装代码目录写入数据。

```ts
export function apply(ctx, config) {
  // 通过 ctx.effect 托管外部资源，确保停用或热重载时无泄漏。
  ctx.effect(() => {
    const timer = setInterval(() => {
      /* 在此执行周期性任务 */
    }, 1000)
    return () => clearInterval(timer)
  })
}
```

## 清单格式与前后台入口

每个可安装插件产物的根目录必须提供 `mydsh.plugin.json`：

```json
{
  "id": "example-file-view",
  "name": "文件侧栏",
  "version": "1.0.0",
  "apiVersion": 1,
  "backend": "dist/backend.js",
  "frontend": "dist/frontend.js",
  "styles": ["dist/frontend.css"],
  "dependencies": {},
  "capabilities": ["workspace.read"]
}
```

字段约束如下：

- **必填入口**：`backend` 与 `frontend` 至少声明其一；所有入口与样式路径必须落在插件包目录内，安装产物禁止包含符号链接或特殊设备文件。
- **样式声明**：`styles` 为可选字段，列出随前端插件加载并在卸载时自动移除的 CSS 文件，无样式时省略即可。
- **标识与版本**：`id` 仅允许小写字母、数字、点、下划线与连字符，`mydsh.*` 前缀保留给内置核心插件；`version` 须为三段语义化版本（可附预发布标签）。同版本二次修改必须递增版本号，避免 Node ESM 模块缓存混用。
- **API 与依赖**：`apiVersion: 1` 声明兼容当前插件 API 第一主版本；`dependencies` 声明对其他 MyDSH 插件或核心标识的依赖（精确版本或 `*`），常规 npm 编译依赖仍声明在 `package.json`。
- **初始配置**：可选 `config` 字段为不超过 64 KiB 的纯 JSON 对象，作为后台 `apply(ctx, config)` 的初始配置；`home` 始终由宿主注入。需要用户长期修改的配置项应注册到 `ctx.settings`，复用设置中心与原子持久化。
- **共享宿主实例**：后台直接从 `@mydsh/sdk` 导入 Cordis 与宿主工具契约（运行时通过局部解析钩子绑定唯一核心实例，详见 [后台插件 SDK](../packages/plugin-sdk/README.md)）；前端通过 `globalThis.__MYDSH_PLUGINS__.define(id, factory)` 注册 CommonJS 工厂（由构建器自动生成），将 `react`、`react-dom`、`react/jsx-runtime`、`react/jsx-dev-runtime`、`@deepseek-ai/cordis` 与 `@mydsh/ui` 保持为外置依赖，严禁重复打包、调用 Electron 或跨包导入其他插件私有文件。界面扩展插槽详见 [前端界面插件指南](../src/renderer/src/plugins/README.md) 与 [前端 SDK](../packages/ui-sdk/README.md)。

## 安装、启停与版本回退

插件管理器（`src/runtime/plugins/manager.ts`）通过 `mydshPlugins` 服务提供完整生命周期操作：

- `list()`：返回全部内置核心插件与用户扩展的来源、版本、启停状态与运行错误。
- `install(directory)` / `update(directory)`：接收已构建的插件目录，先复制到候选版本目录并校验清单与依赖，再原子切换装配与 `~/.mydsh/config/plugins.json` 索引。新版本启动失败自动回滚至原版本。
- `enable(id)` / `disable(id)` / `uninstall(id)` / `rollback(id)`：管理用户扩展状态（禁止修改核心插件）。若存在已启用的下游依赖方，需先停用依赖方；当工作台处于运行任务或持有未保存占用（`blockSwitch`）时，停用、升级与卸载自动登记为待重启操作。版本回退仅切换代码与装配，不会撤销插件此前已产生的文件写入或网络请求。

## AI 源码转换工作流

针对已有官方 DSH 插件，MyDSH 提供「准备 → 源码改写 → 静态验证 → 安装」四阶段转换工作流，不会把未经适配的官方包伪装为兼容插件：

1. **准备隔离源码（`mydshConverter.prepare(source)`）**：接收本地目录、HTTPS Git 地址与 ref，或 npm 包名加精确版本，返回任务 ID、锁定来源版本及位于 `~/.mydsh/conversions/<任务ID>/` 的独立源码副本（原来源只读不动）。
2. **Agent 源码改写**：由 Agent 使用常规文件工具阅读并重构源码，剔除官方产品私有依赖，迁移到 `@mydsh/sdk`、`@mydsh/ui` 与浮岛插槽，补充中文注释。
3. **声明构建入口**：在 `package.json` 中配置 `mydshBuild`，同步补齐 `mydsh.plugin.json` 与类型检查配置。
4. **静态验证与构建（`mydshConverter.validate(id)`）**：使用 `--ignore-scripts` 禁用安装脚本拉取编译依赖，依次运行 TypeScript 类型检查、esbuild 打包与 Node 语法校验；若后台声明了 `Remote` 服务，自动调用严格模式 Typert 编译器生成协议产物。转换器绝不执行原插件的任意自定义构建脚本。
5. **功能核对**：由开发者或 Agent 对照需求核验业务逻辑；静态编译通过不代表业务改写完整。
6. **摘要核验与安装（`mydshConverter.install(id)`）**：核对源码及产物摘要在验证后未发生篡改，再交由插件管理器完成审批与安装。

推荐的 `package.json` 构建声明（前后台共存时分别指定独立 `tsconfig`，避免两种 Cordis Context 声明互相污染；Typert 仅分析后台配置）：

```json
{
  "type": "module",
  "mydshBuild": {
    "backend": "src/index.ts",
    "frontend": "src/client.tsx",
    "tsconfigBackend": "tsconfig.backend.json",
    "tsconfigFrontend": "tsconfig.frontend.json"
  }
}
```

单端插件可省略未使用的入口；未提供独立 `tsconfigBackend` / `tsconfigFrontend` 时自动回退到 `tsconfig`。构建产物输出至转换任务的 `artifact/` 目录，来源追溯保存在 `mydsh.provenance.json`。失败时保留源码目录便于继续修复；取消任务会终止完整工具子进程树。任何源码或产物修改后均须重新执行 `validate`。

### 模型工具与二级命令行入口

转换能力不对外开放 MCP 端口，仅接受本应用内部 Agent 调用：在内置预设中通过 `mydsh-plugin-development` Skill 引导并经受控二级命令行 `mydsh plugin` 调度（历史自定义预设仍保留 `converter_prepare`、`converter_validate`、`converter_install`、`converter_list` 兼容工具注册）。所有调用均受原有权限门禁、取消信号与日志审计约束；安装阶段强制通过审批服务确认受信任原生代码执行，缺少审批服务时直接拒绝。插件无法借助转换器改写运行核心。

转换工具链（TypeScript、esbuild、npm）随核心运行时离线交付并复用应用自带 Node 执行能力，无需全局 Node、pnpm 或 DSH（下载外部 npm/Git 源码需联网；Git 来源复用系统 Git，缺少时可改用本地目录或 npm）。强依赖原生安装脚本的第三方包不能绕过 `--ignore-scripts`，应迁移到宿主公共服务或明确声明不支持。

## 公开自有 Remote 方法

仅调用宿主既有服务的插件无需生成自有 RPC。若后台需要向前端暴露新接口，请通过 `@mydsh/sdk` 的 `Remote` / `TypertRemoteService` 声明，把后台源码放在 `src/` 下、为所有公开方法与服务成员标明显式类型（自定义边界类型从非根子路径如 `./types` 导出），并在 `package.json` 明确声明导出与产物文件：

```json
{
  "exports": {
    ".": { "types": "./lib/index.d.ts", "default": "./dist/backend.js" },
    "./typert": { "types": "./lib/typert.host.d.ts", "default": "./lib/typert.host.js" },
    "./remote": { "types": "./lib/typert.remote-client.d.ts", "default": "./lib/typert.remote-client.js" }
  },
  "files": [
    "lib/typert.host.js",
    "lib/typert.host.d.ts",
    "lib/typert.remote-client.js",
    "lib/typert.remote-client.d.ts",
    "lib/typert.remote-client.d.ts.map"
  ]
}
```

导出路径不得指向缺失文件、通配模式或私有源码。转换器仅为当前插件建立临时分析工作区并参照核心声明快照生成 `strict` 模式编解码器，任何类型错误均会阻断安装；插件管理器加载 `./typert` 并经 `ctx.typert.register()` 注册至同一宿主 Gateway，停用、卸载或升级失败时同步注销，不另建第二套 RPC 通道。

## 隔离转换验收脚本

完成应用构建后，可运行以下命令检查离线装配、工具范围、共享 SDK 构建及文件 Remote 基线（不读用户模型凭据、不联网）：

```sh
electron scripts/verify-plugin-conversion.mjs --check-setup
```

如需在隔离环境验证真实模型驱动的源码改写链路，可附加 `--use-dsh-model`（仅在现有 DSH 默认模型 `baseURL` 精确等于 `https://api.commandcode.ai/provider/v1` 时才经内存传递凭据，不落盘、不进普通日志）及 `--source=/绝对路径`。脚本默认限定单会话、6 次请求、6 分钟超时、单次输出上限 6,000 Token 及 40,000 Token 预算门槛（基于估算与返回用量，不保证提供方最终账单绝对不超限）。脚本全程操作临时核心副本与临时源码，完成后校验产物在真实 Renderer 中挂载与卸载时的订阅/插槽清理，退出或失败时自动回收所有临时资源并核对原源码摘要未变更。
