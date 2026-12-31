# MyDSH 界面插件体系

MyDSH 前端在同一份 Cordis 宿主上下文与单一 React 实例下运行。对话、源码管理、文件、终端、连接、浏览器、插件中心、设置等内置能力均以独立 Cordis 插件形式向 `MydshSlots` 声明界面贡献，浮岛外壳只消费槽位数据，不直接耦合业务视图实现。后台运行核心持有项目与会话的权威事实，前端模型与 Provider 负责视图投影、草稿及本地交互态。

## 槽位算法与上游归属

`slot-core.ts` 保留了源自 DeepSeek Harness（提交 `ddefc45fbc7f8e46dd73185e68295696d1297887`、`packages/client/ui-slots/src/index.ts`，MIT 许可证，原文见 `docs/upstream/dsh/LICENSE`）的插槽模型，包括 `single`、`list`、`keyed` 三类槽位、声明代次、级联释放、过期拦截与微任务合并通知，剔除了桌面端无消费者的冗余抽象。`registry.ts` 遵循 Cordis Service 的调用方绑定机制，确保插件卸载时自动清理其全部注册项。

## 插件打包与加载契约

插件源码导出标准 Cordis `apply(ctx)`；构建阶段将 `react`、`react-dom`、`@deepseek-ai/cordis` 与 `@mydsh/ui` 外置，由宿主在装载时按受控工厂传入，其余依赖须随插件自身打入产物。转换工具链会生成如下单入口脚本，严禁手写 `eval` 或拉取远端脚本：

```js
globalThis.__MYDSH_PLUGINS__.define('example.notes', (require, module, exports) => {
  // 转换构建器输出的 CommonJS 插件体
})
```

主进程只按已安装清单签发 `mydsh-plugin://<插件ID>/<版本>/<入口>` 本地协议地址，前端加载器在执行前会再次核对标识与版本号。

### 最小插件示例

```tsx
import type { Context } from '@deepseek-ai/cordis'
import { useWorkspaceSnapshot } from '@mydsh/ui'

function NotesIsland({ placement }: { placement: 'main' | 'right' }) {
  const { selectedSessionId } = useWorkspaceSnapshot()
  return <section data-placement={placement}>当前会话：{selectedSessionId ?? '未选择'}</section>
}

function NotesIcon() {
  return <span aria-hidden="true">记</span>
}

export const inject = ['mydshSlots']

export function apply(ctx: Context) {
  ctx.mydshSlots.registerIsland({
    id: 'example.notes',
    label: '笔记',
    icon: NotesIcon,
    component: NotesIsland,
    placements: ['main', 'right'],
    scope: 'session',
  })
  ctx.mydshSlots.registerMode({
    id: 'example.notes',
    label: '笔记',
    icon: NotesIcon,
    mainIslandId: 'example.notes',
    defaultRightIslandId: 'session-info',
  })
  ctx.mydshSlots.addStyle('.example-notes { padding: 16px; }')
}
```

## 槽位能力与生命周期

| 注册入口 | 职责与核心约束 |
| --- | --- |
| `registerIsland` | 声明浮岛视图、允许停靠区域（`main` / `right`）及作用域（`session` / `project` / `window`）；组件通过 `placement` 与 `visibility` 感知呈现状态 |
| `registerMode` | 声明模式入口、主浮岛、左侧导航、初始右侧建议，以及可选的 `tooltip`、`sessionHome`、`collapsePanelsOnEnter` 与 `showComposer` |
| `registerSettings` | 向设置中心追加独立分类页 |
| `registerAction` | 挂载到 `composer.actions`、`composer.readings`、`workspace.toolbar`、`workspace.alerts`、`session.info` 或 `shell.notifications` |
| `registerToolResult` | 按工具名定制结果卡片；未命中或渲染报错时自动回退为原始文本 |
| `registerOverlay` | 注册全窗口浮层，由外壳统一承接焦点闭环、Escape 关闭与焦点归还 |
| `addStyle` | 注入插件私有样式节点，随插件 `ctx.effect` 自动移除 |

所有注册动作、样式节点、定时器与外部监听都必须随插件上下文的 `ctx.effect` 释放。外壳仅挂载当前可见主区、当前右侧以及显式声明 `preserveWhenHidden` 的浮岛；未声明保活的视图离开展示区即卸载，停用插件时无论是否声明保活都会卸载。内置终端采用窗口级惰性单实例并在内部按项目分组保活，切换项目仅调整可见分组，显式关闭标签或退出应用才销毁对应 PTY。

### 主右换位协同

若同一浮岛需要在主区与右侧之间互换位置，调用方应先通过 `WorkspaceStore.captureIslandCollaborationIntent()` 捕获会话与右侧选择代次（异步读取务必在发起前捕获），随后调用 `presentIslandCollaboration(intent, modeId, 'main' | 'right')`。外壳依据模式贡献查出主浮岛并核验位置与代次，过期或非法请求直接返回 `false` 而不改动当前布局；主区换位期间右侧临时承接会话主页浮岛，返回会话主页时自动还原原有右侧选择。

### 错误隔离边界

各浮岛、导航、设置页及插件图标外层均包裹独立错误边界，单个视图异常不会拖垮其他区域；注册入口会前置校验空标识、非法位置或作用域及不可渲染组件。需要明确的是，这些机制仅用于故障隔离——本地扩展属于用户显式信任的原生代码，Cordis、元数据校验与错误边界并不构成安全沙箱。

## 远程调用与类型检查

前端插件统一经由 `callRemote(endpoint, args, signal?)` 发起带 Typert 命名参数对象的单次后台调用，经由 `followRemote(endpoint, args, onItem, onError)` 订阅流式推送：

- 插件级订阅交由 `ctx.effect(() => followRemote(...))` 托管，组件内订阅通过 `useEffect` 清理函数取消，禁止在插件停用后保留悬挂订阅。
- 运行核心重启恢复后，流通道会自动重建并拉取最新状态基线；单次写调用不会自动重放。
- 可取消请求通过传入 `AbortSignal` 关联请求编号，在插件释放时由前端 `AbortController.abort()` 触发后台取消。

宿主随包生成 `@mydsh/ui` 真实接口声明，前端 tsconfig 继承 `@mydsh/ui/tsconfig`，前后台分别通过 `mydshBuild.tsconfigFrontend` 与 `mydshBuild.tsconfigBackend` 独立检查，配置说明见 [前端 SDK](../../../../packages/ui-sdk/README.md)。

## 作用域、切走占用与升级回退

- **作用域键**：输入动作按当前会话（或新草稿对应项目）划分，工具栏、`workspace.alerts` 与 `session.info` 按项目重建，工具结果按会话与调用 ID 隔离，通知与浮层为应用级；切换会话时统一回到对话主页并恢复目标会话各自记住的右侧选择。
- **未保存占用**：插件存在未保存缓冲或独占任务时，调用 `ctx.mydshSlots.blockSwitch('原因说明')` 声明占用，返回的释放函数用于解除，插件卸载时也会兜底清理；主进程与插件管理/AI 转换安装复用同一占用汇总结果。
- **升级失败回退**：若带有 `previousVersion` 的升级候选在前端入口加载失败，加载器仅在更新场景下请求插件管理器回退至上一可用版本并展示原因，首次安装失败不触发无效回退，且同一失败版本不会随清单广播反复重试。
