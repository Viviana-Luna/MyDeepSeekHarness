# MyDSH 前端 SDK

`@mydsh/ui` 描述宿主 renderer 实际对外暴露的前端扩展契约。运行期由插件加载器直接注入宿主共享的 React、Cordis 与 SDK 实例；本包仅提供编译期声明与前端 `tsconfig` 基线，不附带独立可执行实现。

执行 `node packages/ui-sdk/build.mjs` 会从 `src/renderer/src/plugins/sdk.ts` 生成公开接口可达的声明闭包，并把同批运行期导出清单写入 `lib/exports.json`。

## 公开接口

核心导出包含 `MydshSlots`、`useUiRuntime`、`useModes`、`useIslands`、`PluginActions`、`PluginBoundary`、`useWorkspaceSnapshot`、`useWorkspaceStore`、`useProjectWorkspace`、`getDesktopBridge`、`callRemote` 与 `followRemote`。插槽挂载与作用域细则见 [界面插件说明](../../src/renderer/src/plugins/README.md)。所有签名均由真实宿主源码生成，避免扩展依赖宿主未提供的接口。

## 前后台独立类型边界

前端工程应继承 `@mydsh/ui/tsconfig`，并在 `include` 中仅声明前端入口与前端模块：

```json
{
  "extends": "@mydsh/ui/tsconfig",
  "include": ["src/client.tsx", "src/client/**/*.ts", "src/client/**/*.tsx"]
}
```

该配置限定浏览器标准库且 `types: []`，防止 Node 全局类型或 `@mydsh/sdk` 的后台服务增补渗入前端编译。前端源码应仅从 `@mydsh/ui` 与 `@deepseek-ai/cordis` 引入宿主能力；后台源码另行配置 `tsconfig.backend.json` 并按需引用 `@mydsh/sdk`。

转换器依据 `package.json` 的 `mydshBuild` 字段分别检查并打包前后台入口：

```json
{
  "mydshBuild": {
    "backend": "src/index.ts",
    "frontend": "src/client.tsx",
    "tsconfigBackend": "tsconfig.backend.json",
    "tsconfigFrontend": "tsconfig.frontend.json"
  }
}
```

单端插件只需填写对应字段；旧版 `tsconfig` 字段仅在未提供专用配置时作为回退。前端打包会将 `react`、`react-dom`、`react/jsx-runtime`、`react/jsx-dev-runtime`、`@deepseek-ai/cordis` 与 `@mydsh/ui` 保持为外部依赖，其余纯浏览器库打入产物，并由宿主 `mydsh-plugin:` 协议按启用版本只读加载。

## 远程调用与插槽规范

- 单次业务调用使用 `callRemote(endpoint, args, signal?)`，逻辑流订阅使用 `followRemote(endpoint, args, onItem, onError)`；目标方法必须已由运行核心公开并通过 Typert 校验，系统与管理接口不通过该桥放行。
- `followRemote` 返回取消函数：在 `apply` 中用 `ctx.effect(() => followRemote(...))` 托管，在 React 组件中作为 `useEffect` 清理函数返回。取消订阅仅释放当前流；Runtime 恢复后由通信层重连并重新同步基线，不重放单次调用。
- 单次调用传入 `AbortSignal` 后，中止会立即以 `AbortError` 拒绝并按请求编号通知后台取消，Signal 本身不跨越 Electron 桥；插件停用时应主动中止在途请求。
- `MydshSlots` 支持按工具名定制渲染的 `registerToolResult`、受外壳焦点托管的 `registerOverlay` 以及随生命周期释放的 `blockSwitch(reason)`；通知入口经 `registerAction('shell.notifications', id, component, order)` 渲染至外壳有序 `aria-live` 区域。
