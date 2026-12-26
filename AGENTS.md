# 桌面项目协作规则

本仓库名为 MyDeepSeekHarness，软件名称为 MyDSH，是基于 Cordis 的独立 macOS / Windows Agent 桌面产品，发布 Apple Silicon `.app` / DMG 与 Windows 11 x64 应用目录 / 按用户安装的 EXE。核心运行时以 `runtime.asar`（配合解包原生模块与固定工具链）随应用离线交付，启动时从应用资源目录就地加载，并在升级后自动清理历史遗留的 `~/.mydsh/runtime/<旧版本>` 副本。应用不依赖用户安装 DSH、Node 或包管理器，不加载、嵌入或复制 DSH WebUI。
## 架构边界

- Electron 主进程拥有窗口、系统权限、核心准备和进程监督；后台 Cordis 与业务插件运行在应用自有的 `utilityProcess` 中。桌面内部只使用 IPC，不监听 HTTP 端口，也不发现、启动或停止外部 DSH。
- 核心与业务模块直接位于 `packages/<领域>/<模块>`；Cordis 等第三方框架仅保留一层 `vendor/<依赖>`。来源提交、许可证和修改记录位于 `docs/upstream/dsh`，不得再嵌套一份 DSH 工程。允许必要的内部工作区依赖；禁止复制 DSH CLI、profile 产品装配或官方 WebUI。核心版本组合由 MyDSH 的装配清单决定。
- 核心准备先取得应用单实例锁，核对清单平台架构、核心归档及数据格式门禁后从应用资源目录就地启动；仅加载应用清单指定的版本，不兼容或校验失败时保留已有用户数据。退出时释放本应用拥有的 Runtime、工具进程、终端和订阅。
- 应用资源目录 `mydsh-runtime` 存放只读核心归档 `runtime.asar`、解包原生模块与随包工具链；`~/.mydsh` 下的 `plugins` 存放用户扩展，`data`、`config`、`conversions`、`cache` 分别存放用户数据、配置、转换工作区和缓存。不得与 DSH 共用可写日志。
- renderer 必须开启 Chromium sandbox、context isolation，关闭 Node integration。受限 preload 只向受信任的本地 renderer 暴露版本化方法；主进程复核发送方、frame、方法白名单、字段和值。插件资源只能通过核对安装目录的本地协议加载。
- 移植 DSH Remote、Typert 校验及 Gateway 分发机制，使用 Electron 通信载体。保留的主进程动作适配器只转换现有界面动作与公开契约，不访问外部 Host；不能增加第二套业务协议或任意 IPC。
- 前端 Cordis、React 和 MyDSH SDK 由宿主提供共享实例。浮岛外壳拥有布局、焦点和视觉，业务插件通过插槽贡献内容。插件资源随所属生命周期释放；终端显隐与销毁分开。
- 用户扩展是明确受信任的原生代码；Cordis 及 React 错误边界不提供安全沙箱。官方插件转换器由 AI 修改源码形成 MyDSH 插件，不是通用兼容层，也不能自行修改 MyDSH 核心。
- 对话与轨迹从同一份 Session 日志投影。导入先预览并校验来源摘要，保留原数据，导入任务保持停止。凭据使用 DSH 的本地文件提供方，存于 MyDSH 私有目录的 credentials.yaml（macOS 使用 0600，Windows 使用仅当前用户与 SYSTEM 可访问的受保护 DACL）；设置配置文件只保存引用，默认密文展示，仅允许受信任的本地设置页在用户主动点击「显示」或「复制」时经主进程按需读取本机凭据明文（隐藏、切换或关闭后立即清零），严禁将密钥暴露给 Agent、普通配置文件、远端插件接口或普通日志。

## 渲染材质、动效与滚动性能约束

桌面工作台必须在保留液态玻璃浮岛质感（适配默认画布预设、自定义壁纸与明暗主题）的同时，保证标签切换无模糊跳变、长会话快速滚动流畅且不闪白。所有 renderer 界面改动必须遵守以下分层预算与实现约束：

- **光学材质分层与单层模糊预算**：
  - **常驻外壳与浮层**（侧栏、非对话主浮岛、右侧信息浮岛、顶部标签栏、底部输入卡片、弹出菜单与对话框）：保持单层 CSS `backdrop-filter` 光学折射、斜向微光与高光描边；其内部子容器（模式轨、列表区、编辑器、卡片内代码块/表格/引用）不得叠加第二层 `backdrop-filter`。
  - **直出画布对话流中的稀疏大卡片**（助手回复主气泡、ACP 计划/审批卡，单屏通常 1～3 块）：允许保留单层 `backdrop-filter`，模糊半径克制在 `16px～20px` 区间，卡片内部嵌套块不再叠糊。
  - **高频密排滚动行**（工具调用、Think、上下文、命令、过程折叠条、消息操作条、等待胶囊等单屏可出现 10～30+ 条的列表项）：收起态严禁逐行挂独立 `backdrop-filter`，统一采用高透光感 CSS 半透渐变底色、顶部内高光切边与柔和描边/微影来承接液态玻璃视觉一致性，避免几十个 `<details>` 离屏 RenderSurface 抢占 GPU 模糊与光栅化瓦片导致滚入视口时先空白后闪出。
  - **滚动区边缘渐隐**：最多使用单层渐进模糊或纯半透羽化渐隐（Windows 端禁用带蒙版 `backdrop-filter` 以防 D3D11 闪烁）；禁止给滚动容器自身设置 `mask-image` 或 `clip-path`。
- **严禁在玻璃祖先上触发 Backdrop Root 动画**：
  - 按 CSS Filter Effects Level 2 与 Chromium 合成规则，任意祖先节点在动画期间出现 `opacity < 1`、`filter`、`mask-image`、`clip-path` 或 `mix-blend-mode` 都会临时建立 Backdrop Root，截断内部所有 `backdrop-filter` 对外层 `.background-layer` 画布的采样，导致「先变透明无模糊、动画结束再跳回模糊」。
  - 包含直出画布玻璃卡片或毛玻璃浮岛的公共容器（如 `.work-tab-panel`、`.workspace-island-content`）在标签切换、新建/切换会话、分屏合并或模式切换时，禁止施加 `opacity < 1` 或 `filter` 过渡；仅允许纯 `transform: translate3d(...)` 轻位移或直接落位。
  - 若单个运行中行或控件需要淡入动效，只允许作用于不含 `backdrop-filter` 的内部文本/图标前景层，不得包裹整个毛玻璃外框；弹层形变继续沿用兄弟 backdrop 层隔离方案。
- **WebGL2 `GlassLayer` 使用边界（`my-liquid-glass-ui`）**：
  - 严禁在可变长度的滚动列表或消息流内部（用户气泡、工具行、列表项等）挂载依赖整页 `drawDom` 截图的 WebGL2 `GlassLayer`（`material="clear"`）；用户消息气泡统一使用纯 CSS 光学表面（主题微彩半透底 + 内高光切边 + 柔影），兼顾自定义壁纸质感、跨平台文字锐度与零滚动重绘开销。
  - 仅允许在固定数量、位置稳定的常驻交互控件（如输入区紧凑胶囊、独立弹窗/卡片）上按需使用 WebGL2 玻璃层，且滚动对话区时不得触发整棵 `document.body` 的逐帧 `drawDom` 或在 `scroll` 回调中批量同步读取布局几何；坐落在已模糊玻璃卡上的静态按钮优先使用 `material="tinted"` 或纯 CSS 光学胶囊。
- **滚动热路径与动态虚拟列表约束**：
  - `scroll` 事件热路径禁止 Layout Thrashing：不得在同一滚动回调内先改写会标脏子树样式的 DOM 属性（如 `data-scrolling`）再同步执行 `querySelectorAll` 与 `getBoundingClientRect()`；阅读锚点持久化（如 `rememberReadingAnchor`）须延迟至滚动静止（idle 防抖）后计算。
  - 动态虚拟列表（`useDynamicVirtualList`）须提供足以覆盖高刷触控板惯性快滑的缓冲区（`overscanPx` 不低于 `1200px～1600px`），行高更新优先依赖 `ResizeObserver` 增量同步，避免每次窗口切片移动时同步全量测量全部挂载行并引发同帧二次重渲染；短对话禁止对带复杂玻璃/折叠结构的列表项启用 `content-visibility: auto`。
  - 对话流单行组件（用户、助手、工具、Think）必须通过 `memo` 与稳定回调隔离，滚动更新虚拟窗口范围时，留在视口内的既有行不得重复执行 Markdown 解析或整行重排；避免在包裹虚拟列表的外框上挂载无过滤的 `{ childList: true, subtree: true }` `MutationObserver` 执行重操作。
- **跨平台一致性与降级**：
  - Windows 端延续防 D3D11 闪烁与 ClearType 亚像素清晰度保护（避免文字容器外层叠圆角 `overflow: hidden` 半透蒙版或 WebGL2 canvas 底面）。
  - 所有分级玻璃与半透高光表面必须在 `prefers-reduced-transparency: reduce`、`prefers-contrast: more`、`forced-colors: active` 下统一回退为清晰边界实色表面，在 `prefers-reduced-motion: reduce` 下关闭全部位移与过渡动效。

## 窗口外壳、顶栏标签与原生拖拽约束

顶部标签栏布局、窗口外轮廓圆角与 Windows 原生消息子类化属于稳定外壳契约，后续改动必须严格遵守以下规则，禁止以补拖拽区或修正光标为由破坏既有设计或截断系统拖拽链路：

- **顶部标签胶囊始终通栏铺满**：
  - `.session-tabs-frame` 必须始终占满 `.session-tabs-slot` 的全部可用宽度（`flex: 1 1 0`，标签按数量均分且最小宽 `96px`，超出后横向滚动）；严禁为 `.session-tabs-frame` 重新引入按标签数量限制宽度的 `max-width` / `--session-tab-frame-slots`，也严禁给 `.session-tabs-slot` 添加右侧 `padding-right` 留白空洞。
  - 窗口拖拽热区由既有常驻空白承接（顶行上下边缘留白、对话与 ACP 顶缘 `.topWindowDragStrip` 拖拽带、侧栏项目选择器与搜索按钮间空白、浮岛外缘留白与模式栏空白），不得以截短标签栏换取拖拽面积。
  - 双端均不再在左上角渲染工作台菜单按钮；macOS 使用原生左上角红绿灯，Windows 使用顶行右端液态玻璃三键胶囊；非最大化/非全屏外窗统一采用 `26pt / 26 DIP` 圆角级别，配合 `8px` 外缘留白同心推导 `18px` 内部边栏与浮岛圆角。
- **Windows 原生子类化严禁吞掉 `WM_NCMOUSEMOVE (HTCAPTION)`**：
  - Chromium 在 Windows 收到 `WM_NCLBUTTONDOWN (HTCAPTION)` 时不会立即调用 `DefWindowProc` 或 `SetCapture()`，而是等待后续 `WM_NCMOUSEMOVE (wParam == HTCAPTION)` 到达后才启动原生 `SC_MOVE` 窗口拖动。
  - `native/window-background.cc` 中的 `resizeProcedure` 与 `resizeChildProcedure` 严禁在 `DefSubclassProc` 之前拦截并返回 `0` 吞掉 `WM_NCMOUSEMOVE && wParam == HTCAPTION`；`HTCAPTION` 的标准箭头光标统一由 `WM_SETCURSOR`（`LOWORD(lParam) == HTCAPTION`）兜底修正。
  - 涉及 Windows 窗口消息或顶栏拖拽区的改动，必须保留 `tests/window-resize.spec.ts` 对通栏标签栏与 `WM_NCMOUSEMOVE (HTCAPTION)` 放行的契约断言，并在 `scripts/verify-native-window-shape.mjs` 中保持 `HTCAPTION` 命中、`WM_NCMOUSEMOVE` 投递与真实标题栏拖拽位移校验。
- **恢复旧代码前先核对既有设计断言**：
  - 修改历史提交曾删除的布局、样式或原生逻辑前，必须先查阅对应提交记录与测试中的反向断言（如 `not.toContain`），确认是无意回归还是既定设计，禁止未经核对直接把已定型设计回退成旧方案。

## 项目结构

```text
src/                 Electron 主进程、后台业务、preload、自有 renderer 和共享契约
packages/           按领域分组的核心与业务模块、MyDSH SDK 和运行时装配
vendor/             Cordis、Loader 等第三方框架依赖
docs/upstream/dsh/   固定来源清单、原许可证与修改记录
native/              macOS 窗口按钮与 Windows 背景裁剪、缩放模块
tests/               核心安装、生命周期、插件、导入、设置安全与 Session 投影测试
scripts/             构建、发行、安装包验收和独立性门禁
docs/                架构与各平台发行说明
.github/workflows/   最小持续集成
```

## 开发命令

```sh
pnpm install
pnpm run build
pnpm run test
pnpm run typecheck
pnpm run lint
pnpm run verify:standalone
pnpm run verify
```

`pnpm run verify` 使用系统临时目录中的隔离 MyDSH 数据与 Electron `userData` 启动真实应用，检查离线核心安装、自有 renderer、浮岛、项目、输入区、模式切换、设置 IPC、明暗主题、多尺寸布局、持久化及退出清理。截图、录屏和诊断日志不得落入仓库，退出时自动清理。静态检查不能代替真实 Electron 或安装包验收。

## 变更规则

- 所有自有对话、文档、代码注释、测试描述、错误信息和 Git 提交信息使用简体中文；标识符、协议字段和第三方专名保持既有写法。固定上游源码保留版权与来源，维护的移植层提供中文机制说明。
- 先读取 `README.md`、`docs/renderer.md`、`docs/code-style.md` 和本次涉及的实际代码，再修改。My Workflow 关闭时，不自动读取或维护外部 Markdown 工作区。
- MyDSH 自有代码遵守 `docs/code-style.md`：提交前运行 `pnpm run format`；单个函数和文件不超过规范上限；每个文件写明职责，每个导出声明写中文 JSDoc，行内注释说明原因而不是复述代码。`.oxlintrc.json` 与 `scripts/comment-debt.json` 中的豁免清单只减不增。
- 生命周期、子进程、导航、IPC、权限或本地文件变更必须覆盖失败路径和清理路径，并运行真实 Electron 验收。
- UI 改动必须同时检查 1280×800 默认窗口、放大窗口、明暗主题、透明合成、描边连续性与无障碍降级；涉及浮岛材质、切换动效或滚动列表的改动，还须在真实 Electron 窗口下核验切标签/新开会话无模糊跳变，以及 50+ 工具调用长会话在默认预设与自定义壁纸下快速上下滚动无闪白与掉帧。
- 不提交 `.env`、证书、签名私钥、公证凭据、用户设置、会话数据、截图缓存或构建输出。
- 未经用户明确授权，不 push、不创建 Release、不签名、不公证、不发布安装包。
- 文件以一个换行结尾；提交前运行 `git diff --cached --check`。
