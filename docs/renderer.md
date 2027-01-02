# 前端维护指南

MyDSH 前端是独立实现的浮岛桌面工作台，基于 React、TypeScript、Ant Design 与 Umi Max 构建，通过前端 Cordis 与 `MydshSlots` 装配内置业务及用户界面扩展，不加载或复用任何外部 DSH WebUI。

## 工程基线与目录结构

全部前端与构建依赖均在仓库根目录 `package.json` 声明和锁定。Umi 从 `src/renderer` 启动并在 `config/config.ts` 中显式将 `react`、`react-dom` 与 `antd` 指向根 `node_modules`，防止框架间接引入多实例。主题由常驻的 `<AppearanceSystem>` 内单一 `ConfigProvider` 管理（并关闭两字中文按钮自动插空格），不启用 Umi 的第二套 antd 主题 Provider。

`src/` 下按进程边界严格划分：

| 目录 | 职责边界 |
| --- | --- |
| `src/main` | Electron 主进程：窗口合成、单实例锁、离线核心监督、IPC 复核、浏览器、自动化与更新 |
| `src/runtime` | 后台 `utilityProcess` 业务服务：工作区、Git AI、终端、插件管理、转换器与数据导入 |
| `src/preload` | 面向受信任本地页面暴露版本化受限桌面桥（CommonJS） |
| `src/renderer` | 沙箱化前端应用：浮岛外壳、页面交互、状态快照与前端 Cordis 插件 |
| `src/shared` | 无 Node/Electron/React 依赖的跨进程类型、输入校验与 Session 投影 |

以下路径均相对于 `src/renderer/`：

```text
config/
  config.ts                     # Umi 内存路由、构建产物路径、依赖解析与 CSP 安全策略
  routes.ts                     # 页面路由声明
src/
  app.tsx                       # Umi 运行时入口、根滚动复位与全局错误边界
  global.css                    # 样式总装配入口（按令牌 → 基础 → 布局 → 按钮 → 组件 → 视图工具层叠）
  pages/workspace/
    index.tsx                   # 工作台主页面与常驻业务 Provider 装配
    components/
      topbar/                   # 顶部工作标签、液态玻璃透镜物理引擎与拖拽分屏预览
      leftpanel/                # 顶部项目选择器、分组模式轨、对话/文件/变更左侧导航
      mainpanel/                # 中央/右侧共用的稳定浮岛宿主与 chat-mainpanel
      rightpanel/               # 右侧检查栏图标标签与会话概览/Git/脚本任务面板
      PanelDividers.tsx         # 跨栏分隔条、尺寸拖动与输入区高度调整把手
  models/
    workspace.ts                # Umi 自动发现的全局 Model，持有并回收唯一 WorkspaceStore
    workspace/
      store.ts                  # 工作台状态门面与订阅入口
      store-*.ts                # 按域拆分的协作者（会话/历史/流/草稿/附件/控制/队列/项目/导航/布局）
      spaces.ts                 # Code / Work 空间规则
      view.ts                   # 工作模式切换与侧栏临时收放状态机
  hooks/                        # useWorkspace、useWorkspaceSelector、useCompactInformation、useElementWidth 等
  services/desktop.ts           # 校验并获取 preload 注入的受限桌面桥
  platform/                     # 桌面桥 TypeScript 契约与全局 Window 类型声明
  plugins/                      # 前端 Cordis 根、MydshSlots、内置贡献（builtin/）与外部插件加载器
  features/                     # 对话、ACP、轨迹、文件、Git、GitHub、终端、SSH/数据库、浏览器、设置、插件管理等
  domain/                       # 与 UI 无关的纯计算与本地偏好解析（session-hub、panel-layout 等）
  shared/ui/                    # 公共基础控件（AppButton、AppAlert、AnchoredMenu、AnchoredPanel、StackedMeter 等）
  styles/
    tokens.css                  # 设计与光学材质令牌
    base.css + base/            # 基础排版、菜单形变、控件外壳与按压动效
    layout.css + layout/        # 浮岛主网格、画布层、输入停靠、响应断点、Windows 适配与分屏布局
    buttons.css + buttons/      # 全平台立体嵌压按钮体系
    components.css + components/# 侧栏模式轨、项目菜单、会话行、搜索、信息卡、附件与提醒浮层
    view-tools.css              # 编辑器/差异共用 32px 底栏与 40px 上下渐隐遮罩（.content-edge-blur）
    window-controls.css         # 窗口三键胶囊样式（供工作台与启动小窗共用）
```

`models/workspace.ts` 是唯一由 Umi 注册的全局 Model；`models/workspace/` 下的实现文件与拆分协作者不会重复注册为独立 Model。新增独立页面放入 `pages/<页面名>/index.tsx` 并在 `config/routes.ts` 登记，单页面专用组件就近放置在页面 `components/` 下，跨区域业务模块归属 `features/`。

## 启动小窗、窗口外壳与根滚动保护

- **单图启动小窗**：启动页与工作台的切换仅由主进程控制。启动窗口固定 `760×480`，展示打包后的单张通用海景插画 `lib/startup.png`（源自 `assets/startup.png`），并根据「设置 → 通用设置 → 外观配色」（浅色、深色或跟随系统）动态切换底部液态玻璃状态托盘与氛围遮罩，展示真实引导阶段与不确定进度条。切入工作台后主进程立即清空导航历史，阻断浏览器后退重新回到启动页；外部链接交由系统浏览器打开。会话订阅与内置浏览器视图仅在主文档导航实际提交时释放，取消的导航不清空草稿。
- **常驻 32px 顶行与原生窗口控制**：顶行首行高度恒定 `32px`。macOS 使用原生左上角红绿灯（侧栏展开时嵌入侧栏顶行左端，侧栏收起时顶行最左端留出 `72×32px` 透明避让区而不画底托胶囊，模式轨稳居其下第二行）；Windows 在常驻顶行最右端呈现与标签栏同材质的液态玻璃三键胶囊（最小化、最大化/还原/退出全屏、关闭）。双端均不在左上角绘制工作台菜单按钮。
- **同心圆角体系**：非最大化/非全屏外窗在 macOS（`CALayer` 连续超椭圆 `kCACornerCurveContinuous`）与 Windows 11（WinRT DirectComposition 矢量圆角 + `setShape` 裁切 + 1px 外轮廓描边）均统一采用 `26pt / 26 DIP` 圆角级别，配合 `8px` 外缘留白同心推导 `18px` 内部侧栏与浮岛圆角；最大化、全屏与实色降级平滑切换。
- **视口固定与防根滚动漂移**：`.app-shell` 通过 `position: fixed; inset: 0` 钉死在视口，`html`、`body`、`#root` 只做 `overflow: clip` 不参与滚动。由于 portal 到 `body` 的浮层可能诱发浏览器隐式滚偏根容器，`app.tsx` 在滚动与窗口尺寸变化时强制复位根滚动偏移。禁止给 `.app-shell` 或其祖先施加会破坏 `fixed` 参照系的 `transform`、`filter` 或 `contain`。

## 光学材质分层、动效与滚动性能预算

为同时维持液态玻璃浮岛质感与 50+ 工具调用长会话快速滚动的满帧无闪白，所有前端改动必须严格遵守分层材质预算：

- **单层 `backdrop-filter` 上限**：
  - 常驻外壳与浮层（`.sidebar-island`、非对话主浮岛、右侧信息浮岛、`.session-tabs-frame`、`.composer-card`、弹出菜单与对话框）保持单层光学折射、斜向微光与高光描边；其内部子容器（模式轨、分屏外框、列表区、编辑器、代码块/表格/引用）不得叠加第二层 `backdrop-filter`。
  - 直出画布对话流中仅稀疏大卡片（原生与 ACP 助手回复主气泡、实施方案/审批卡）保留单层 `16px–20px` 轻柔模糊（`--assistant-card-backdrop`）。
  - 高频密排滚动行（工具调用、Think 块、过程折叠条、上下文与命令条、消息操作行、等待胶囊）收起态严禁挂载独立 `backdrop-filter`，统一采用高透光感半透渐变底色与顶部内高光切边，避免大量 `<details>` 离屏 RenderSurface 引发滚入闪白。
  - 滚动容器自身严禁设置 `mask-image` 或 `clip-path`。对话直出画布的上下缘采用纯光学渐进模糊（Windows 端回退同几何纯半透羽化渐隐以防 D3D11 闪烁）；编辑器、Markdown 预览与 Git 差异正文共用 `styles/view-tools.css` 的 `.content-edge-blur`（`40px` 纯多段渐变且避让右侧滚动条）。
- **禁止在玻璃祖先触发 Backdrop Root 动画**：含毛玻璃浮岛或直出画布卡片的公共容器（如 `.work-tab-panel`、`.workspace-island-content`）在切标签、新建/切换会话、分屏合并或切模式期间，严禁施加 `opacity < 1`、`filter`、`mask-image`、`clip-path` 或 `mix-blend-mode` 过渡；仅允许纯 `transform: translate3d(...)` 轻位移或直接落位。弹层形变（`motion="morph"`）经 `popupMorphBackdrop.ts` 以纯 `border-radius` 兄弟毛玻璃层隔离，消除动画期透字与落稳跳变。
- **WebGL2 `GlassLayer` 使用边界**：严禁在滚动列表或消息流内部挂载依赖整页 `drawDom` 的 WebGL2 `GlassLayer`。用户消息气泡统一使用纯 CSS 主题微彩光学渐变表面（含顶部高光与右下微收圆角），兼顾壁纸质感、Windows ClearType 锐度与零滚动重绘开销。
- **滚动热路径与动态虚拟列表**：`scroll` 回调内禁止先写脏 DOM 属性再同步读取几何（Layout Thrashing）；阅读锚点持久化延迟到滚动静止（idle 防抖）后计算。`useDynamicVirtualList` 保持充足 `overscanPx`（不低于 `1200px–1600px`），优先用 `ResizeObserver` 增量同步行高；短对话不对复杂玻璃/折叠项开启 `content-visibility: auto`；对话流单行组件用 `memo` 与稳定回调隔离，避免滚动切窗时重跑 Markdown 解析。
- **无障碍降级**：在 `prefers-reduced-transparency: reduce`、`prefers-contrast: more`、`forced-colors: active` 下所有玻璃表面统一回退清晰实色边界，在 `prefers-reduced-motion: reduce` 下关闭全部位移动效、透镜弹性与扫光动画。

## 工作区模式、侧栏与工作标签体系

### 左侧导航、多路径项目与右侧检查栏

- **顶部项目选择器与分组模式轨**：左栏展开时，项目选择器横跨模式轨与导航面板顶部形成 π 形结构，右侧紧跟唯一全局会话搜索按钮（收起侧栏后该行高度归零且隐藏搜索按钮，窄模式轨保持 `50px` 宽从第二行延展到底部设置入口）。模式轨清晰区分项目内模式（`Code` / `Work` 对话、变更、文件、GitHub）与全局工作区（SSH、数据库、插件）。
- **项目排序与多路径聚合**：顶部项目菜单与输入区工作区胶囊共用同一项目排序偏好（默认最近操作优先，可在「设置 → 项目管理」切换活跃优先、手动排序、名称或创建时间，并支持拖拽或 `Alt + 上/下` 调序）。单个受管项目支持绑定多个本地目录（首项为主路径）：会话列表自动聚合该项目所有路径下的会话并展示目录徽章，文件树、Git、终端、任务与输入区自动提供轻量活动路径切换器（单路径项目自动隐藏）。无代码仓库的日常协作直接在 **Work** 空间完成。
- **左栏导航与中央视图解耦**：`navigationView` 与 `activeView` 分离维护——切换顶部工作标签或新开终端/浏览器只改变中央内容，不改变左侧导航与模式栏高亮；只有点击左侧模式栏或显式跳转才更新左侧导航。调用链为 `WorkspaceToolbar` → `useWorkspaceStore()` → `store.ts` → `transitionWorkspaceView()` → 快照发布。进入声明 `collapsePanelsOnEnter` 的模式（如插件管理、SSH、数据库）时暂存并临时收起右侧检查栏，离开后恢复原偏好；若用户在期间主动切换右栏则更新为新偏好。
- **右侧检查栏与窄窗口响应**：右侧浮岛顶部使用 `32px` 方形图标标签（默认首选「会话概览」，与「子代理」、Git、脚本任务并列；「子代理」页签图标在有运行中子代理时呈现脉冲提示，面板统一聚合当前原生/ACP 会话的运行中与历史子代理并支持点击直达顶栏子代理观察标签页——原生子代理标签经 `session/follow` 实时流式呈现完整思考、工具与回复，并支持直接向可续聊子代理发送中途引导与续聊消息），按可用宽度自适应并将溢出项收入“更多”菜单，不支持横向滚动条；右侧始终只保留一个活动面板且按会话记住本次窗口生命周期内的选择。右栏最小宽 `260px`，无固定上限，按窗口宽度与中央 `420px` 最小轨道动态限宽但不覆盖持久化的宽度偏好。窗口宽 `≤ 1268px`（`useCompactInformation`）时自动隐藏右栏与分隔条，右侧实例保持隐藏挂载且标记 `inert`，放宽窗口即恢复。

### 顶部通栏工作标签与双栏分屏

- **通栏铺满契约**：`.session-tabs-frame` 始终通过 `flex: 1 1 0` 占满 `.session-tabs-slot` 全部可用宽度，标签按数量均分且最小宽 `96px`，超出后横向滚动并按需显示 `28px` 左右滚动按钮（鼠标竖向滚轮映射为横向滚动）。严禁重新引入限制标签容器宽度的 `max-width` 或右侧留白空洞；窗口拖拽由顶行边缘留白、对话顶缘拖拽带、项目选择器旁空白与浮岛外缘留白承接。
- **单标签自动收起与关闭焦点规则**：显隐由 `work-tab-groups.ts` 驱动——当前项目分组为 `0` 个标签，或仅存在 `1` 个与当前模式对应的对话/ACP、文件或 Git 差异标签时自动收起标签胶囊（非直出画布模式在 macOS 侧栏展开或全屏且无胶囊可显示时，主浮岛顺势顶满首行平齐左侧栏）。新建聊天/终端/浏览器统一由原生「文件」菜单与全局快捷键触发（`useTabCreateActions.ts`）。关闭激活标签按顶栏视觉序（`tab-order.ts`）优先切向左邻标签（首位切向右邻），关闭分屏成员保留同组伙伴，仅在当前分组无剩余标签时原地回到当前项目欢迎起草态（不追加空白标签）。
- **液态玻璃透镜与排序**：`topbar/index.tsx` 与 `useSessionTabGlass.ts` 驱动固定版本 `liquid-glass-web-react@0.1.1`（经 `patches/liquid-glass-web-react@0.1.1.patch` 改为按透镜长宽比生成矩形位移纹理，详见 [输入区读数条窄窗口适配记录](composer-readings-visibility.zh.md)），只折射独立无交互材质层，文字与按钮位于前景层；所有分组共享一枚选中透镜，支持拖拽与 `Alt + 左/右` 组内排序，标签仅 `26px` 交互行设 `no-drag`，外部绘制留白保持可拖窗。
- **双栏分屏（`WorkspaceTabsProvider` / `WorkTabPanels.tsx`）**：将标签向下拖出 `10px` 浮现静态缩略预览卡，拖入主区左右边缘（或经右键菜单、`Ctrl/Cmd+Shift+左/右`）组成最多 2 成员的固定分屏组；两成员在顶栏嵌套于同一组容器，支持中缝拖动比例与分隔胶囊合并。可用宽度 `< 720px` 时保留组状态并仅展示当前焦点格。`WorkTabPanels` 为已打开标签维护稳定父节点，换位与隐藏不重建编辑器缓冲、PTY 终端或网页视图。

## 对话流、ACP、输入区与权限读数

### 对话排版、轮次导航与文件引用

- **轮次刻度与历史分页**：`ConversationNavigator.tsx` 与 `AcpConversationNavigator.tsx` 在内容区左侧展示轮次刻度与悬浮问答摘要，复用 `turnOutline` 与分页 `loadOlderHistory()` / `revealIndex()`。分页合并后仅保留规范 `events`；列表刷新串行合并并按会话代次校验，防止迟到响应覆盖当前会话。
- **阅读宽度与排版细节**：`ConversationFrame.tsx` 支持正文与输入区同步双向宽度拖动（`640–1600px`，双击或 `Home` 恢复自适应，偏好存入 `domain/panel-layout.ts`）。正文与 Think 共用界面字号基准（默认 `12px`，`11–18px` 步进），过程摘要、上下文、Think 与工具行左缘齐平；正常收到 `turn/end` 且存在最终正文后，同轮工具与中间步骤折叠为可展开摘要（不改写日志）。模型重试通过 `llm/retry` 与 `llm/retry-started` 在等待位呈现真实次数与原因；`apply_patch` 展开时提供有界增删预览。操作行（复制与时间戳）平时隐藏且保持占位行高，悬浮或键盘聚焦时显现。
- **安全文件链接**：`MessageMarkdown.tsx` 与 `file-links.ts` 负责显式文件链接（支持中文、空格与 `#L24-L30` 行定位）及经 `session-file-references.ts` 从日志投影出的本轮成功修改文件自动行内代码按钮，越界与项目外路径保持不可点击；打开后按 `captureIslandCollaborationIntent()` 协同把文件置入主区、对话移至右侧，读取失败或未保存取消时保留原布局。

### 输入区控件、多模态附件与读数仪表盘

- **统一 `+` 菜单与命令面板**：左下角 `ComposerPlusMenu.tsx` 聚合图片/文件上传、`@` 项目文件引用、`/` 斜杠命令与 Skills（ACP 输入区适配其斜杠命令与附件能力）；`CommandPalette.tsx` 通过 Portal 呈现并限宽 `420px`、限高 `360px`。图片粘贴与拖放、普通文件拖放统一复用附件校验与 `fileUploads/upload`（普通附件受 `64 MiB` IPC 边界约束，单文件上限 `47 MiB`，单条消息最多 `16` 个文件或图片）。
- **模型、推理等级与 Plan / 队列停靠**：模型菜单按提供商（离线打包 `@lobehub/icons-static-svg` 矢量标志）单层列出模型，支持多档推理的模型在菜单底部内嵌共用星云滑块且调节期间保持弹窗展开。Plan 模式复用 `/plan` 与 `/plan off`；待审计划按 `plan-review` 意图展示摘要与「查看全文 / 要求修改 / 同意执行」，全文自动展开在会话作用域临时阅读面板。待办、ACP 步骤进度条（`AcpPlanDock`）与待发队列（`QueueDock`）在输入框正上方自动按「待办/计划在上、队列在下」合体为等宽双层停靠卡。空会话支持在画布居中呈现引导与预设胶囊，或在外观设置切换为「输入框上方」以完整露出自定义壁纸（内置 5 套抽象肌理预设 + 自定义 PNG/JPG/WebP 壁纸，经引用计数 `blob:` URL 呈现）。
- **底部读数仪表盘（`ComposerStatus.tsx`）**：由 `domain/session-hub.ts` 统一解析核心投影的 `tokenUsage`（四个不重叠计费桶，缺一即整份不可用）、`contextPressure`（文字不封顶、仅图形封顶，`awaitingUsage` 在原生压缩后使旧读数失效）、`sessionStats` 与 `contextBreakdown` 构成估算。双端常驻不因右栏展开隐藏，无读数且非产出时不渲染，按 `.composer-dock` 实际宽度经容器查询分级降级：`≤ 460px` 收起次要文字、`≤ 280px` 仅保留图标、`< 180px` 卸载（详见 [输入区读数条窄窗口适配记录](composer-readings-visibility.zh.md)）。三个明细分别通过 `AnchoredPanel` 向上展开。
- **权限胶囊与风险确认**：当前权限来自会话 `permissions` 投影，可选目录来自 `permissionPresets/catalog`（`read-only` / `workspace-write` / `danger-full-access` / `auto-review`）。高风险预设（`danger-full-access`、`auto-review`）须经中央风险弹窗勾选确认后才生效；`auto-review` 维持 `workspace-write + ask` 沙箱，规则见 [单次提权自动审核](../packages/interaction/auto-review/README.md)。三套内置会话预设细节见 [编码与调度模式](agent-modes.md)。

## 工程工作区：编辑器、Git、轨迹、浏览器与连接

- **代码与 Markdown 编辑器**：由 `ProjectWorkspaceProvider` 持有一份跨模式不销毁的文件工作区，采用固定 `14px` 字号、`22px` 行高，默认开启自动保存（1 秒防抖 + 失焦/切标签 flush）并响应 `files-changed` 自动热更新（本地有未保存修改时弹磁盘冲突条）。Markdown 文档默认以渲染预览打开（底栏与 `Cmd/Ctrl+Shift+V` 可切「预览 / 分屏 / 源码」，带行号跳转自动切源码）。文件路径（末三级）位于 `32px` 紧凑底栏左端，历史前进/后退由鼠标侧键触发，右侧承载视图切换、HTML/PDF/音视频「内置浏览器打开」与保存操作。
- **Git 变更、差异与上轮审阅**：`SourceControlProvider` 管理工作区/暂存区与提交图；右栏支持「未提交的改动 / 上轮改动 / 分支对比」。上轮审阅读取每轮首步前与收束后写入 MyDSH 私有缓存对象库的快照（最多 20,000 文件、单文件 32 MiB、累计 256 MiB，不污染用户仓库）。并排/行内 Diff 底栏统一收口在 `styles/view-tools.css`，移除分块定位条而保留完整行号与增删配对。
- **执行轨迹**：通过左侧会话列表右键/更多菜单（或顶栏原生会话标签右键菜单）点击「查看轨迹」在顶部工作标签栏打开独立的纯查看轨迹新标签页（不挂载底部输入框，支持与对话标签共存及拖曳分屏）。从同一 Session 日志投影为 `30px` 单行表格（超 150 行窗口化），配备等宽/真实时长三泳道时间轴与右侧局部检查器（概述、参数、结果、Schema、计时、原始记录）及日志导出。
- **内置浏览器**：每个标签由主进程持有独立 `WebContentsView` 与持久化 Session（开启 sandbox 与 context isolation，关闭 Node/preload/webview，仅允许 HTTP(S)）。工具栏高 `42px`，内嵌「前往」与独立「外部打开」按钮，使用原生 `title` 提示避免浮层与原生视图叠挡；菜单/弹窗重叠或栏目隐藏时自动隐藏原生网页视图。
- **终端、SSH 与多数据库**：`TerminalWorkspace` 为窗口级唯一终端宿主，按 `projectAccessId` 维护分组，遵守后台 `12` 个 PTY 硬上限，隐藏不销毁。SSH 与数据库各自拥有独立模式入口：SSH 支持主机管理、首次指纹核验与窗口级远程标签；数据库支持 MySQL / MariaDB / PostgreSQL / SQLite 对象树、本地持久化导航分组、表结构与 `100` 行分页、单条受限 SQL 查询（最多 `500` 行 / `2 MiB`、20 秒限时、可取消），并在连接表单「Agent 权限」标签中配置访问档位与 `库.表` 收窄规则（写操作、DDL 与越级提权统一由 `PendingInteractionPanel` 的 `mydsh-database-consent:` 卡片展示完整 SQL 并按次或按会话确认）。

## 前端 Cordis 插件、设置中心与构建验证

- **前端插件装配**：前端 Cordis 根位于 `plugins/react.tsx`，内置能力分别在 `plugins/builtin/` 注册模式、浮岛与设置页；`MydshSlots` 保持原型方法注册以确保 `this.ctx` 绑定到调用插件，卸载时级联释放全部贡献与样式。用户前端扩展由 `FrontendPluginLoader` 经主进程校验的 `mydsh-plugin://<id>/<version>/<entry>` 协议加载，并由区域错误边界隔离渲染故障。详细扩展接口见 [前端界面插件指南](../src/renderer/src/plugins/README.md)。
- **设置中心与插件管理分工**：设置弹窗使用不随内容滚动的独立顶栏，内置插件 `src/renderer/src/plugins/builtin/settings.tsx` 注册以下 10 项分类页：通用设置、外观、快捷键、模型、Agent 预设、多 Agent 编排、GitHub 协作、项目管理、已归档会话、浏览器与桌面操控。其中已归档会话按项目分组支持批量恢复与受确认永久删除；项目管理支持多路径配置、排序及删项目时将全部活跃/归档会话迁移至 Work 或彻底删除。内置插件配置（终端、Agent 循环、子智能体、网页搜索、ChatGPT SIWC 订阅——注：尚未接入可验证 SIWC 余额数据，对话仪表盘不虚构额度占位）以及用户扩展的安装、启停、版本回退与卸载统一由左侧「插件」页（`mydsh.plugin-manager-ui`）承接。macOS 下默认启用长按 `⌘Q`（800ms 居中 HUD）防误退，菜单栏点击退出则立即退出。
- **构建与安全约束**：
  - 生产构建使用 Umi 内存路由与相对资源路径输出至 `lib/renderer/index.html`，由主进程 `loadFile()` 加载，CSP 严格限制 `script-src 'self'` 且禁用 `unsafe-eval`。
  - `config/config.ts` 当前关闭 Webpack `optimization.innerGraph`，规避其误将 xterm `TaskQueue` 父类替换为 `null` 导致打开终端崩溃的问题（详见 [Webpack `innerGraph` 文档](https://webpack.js.org/configuration/optimization/#optimizationinnergraph)）；升级构建依赖后须经真实终端验收再评估恢复。
  - 前端开发服务固定监听 `127.0.0.1:4175`，通过 `patches/@umijs__bundler-webpack@4.7.3.patch` 透传 `host` 给 `server.listen()`。`.umi`、`.umi-production` 与 `.umi-test` 为自动生成目录，不得手改或提交；Vite 仅用于 Vitest 测试。

### 常用前端命令与专项验收

```sh
pnpm run setup:renderer                       # 初始化 Umi 临时入口与类型声明
pnpm run dev:renderer                         # 仅启动前端开发服务（127.0.0.1:4175）
pnpm run dev:watch                            # 启动常驻 Electron 并监听前端改动自动重编刷新
pnpm run typecheck                            # 检查主进程、前端与测试 TypeScript 类型
pnpm run check                                # 全套静态门禁、单元测试与架构/文案检查
pnpm run verify                               # 隔离目录全量真实 Electron 窗口验收
node scripts/verify-source-runtime.mjs --workbench   # 聚焦验证工作标签拖拽、双栏分屏、归档与文件附件
node scripts/verify-window-shape.mjs          # Windows 150% 缩放 26 DIP 圆角与 8 向缩放热区验收
node scripts/verify-connections.mjs --workspace      # SSH 与数据库工作区隔离联调验收
```

更多后台通信、目录结构与故障排查请参阅 [运行时维护与故障排查](dev.md)。
