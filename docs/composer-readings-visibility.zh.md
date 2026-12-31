# 输入区读数条窄窗口适配与玻璃透镜修复记录

> **文档状态**：本文归档的问题已全部修复并合入主线，保留用于记录设计决策、容器查询断点及性能基线对照；具体行号随代码演进已有调整，请以当前源码为准。

## 1. 背景与故障现象

在早期布局实现中，当窗口宽度收缩至 1268 逻辑像素以内（例如 1169px）时，输入卡片下方的整条会话读数栏（上下文占用环、输出速度、累计 Token）会完全消失，只剩下空荡的浮岛底色；而将窗口拉宽至 1298px 后，约 207px 宽的读数条随即正常居中出现。

在 1169px 窗口下，输入卡片本身仍有约 642px 可用宽度，完全足以容纳 207px 的读数条。整条消失并非真实空间不足，而是判据选错：

1. **信号错配**：`ChatMainPanel` 原本按 `useCompactInformation()`（监听 `window.matchMedia('(max-width: 1268px)')`）决定是否挂载 `ComposerStatus`。`1268px` 本意是控制右侧信息栏（`.info-island`）能否并排显示，用来裁剪输入区内部读数条会导致“窄窗口下右栏已 `display: none`，读数条又被同步卸载”，四项明细面板（上下文、速度、用量、待办）彻底失去入口。
2. **媒体查询死代码**：`ComposerStatus.module.css` 内原本存在按窗口宽度隐藏文字、保留图标的 `@media (max-width: 1080px)` 规则；但由于 1268px 以下组件早已被卸载，1080px 规则在运行期永远无法命中。

## 2. 修复方案：按输入区容器宽度分级降级

修复核心是将“右栏并排能力”与“输入区读数空间”解耦，使读数条完全依据输入区自身宽度逐级收缩，并在 macOS 与 Windows 上均保持可用：

1. **容器宽度阈值卸载**：在 `src/renderer/src/pages/workspace/components/mainpanel/chat-mainpanel/index.tsx` 中，通过 `useElementWidthAtLeast`（`src/renderer/src/hooks/useElementWidth.ts`，基于 `ResizeObserver`）监测 `.composer-dock` 实际宽度。仅当宽度低于 `READINGS_DOCK_MIN_WIDTH`（`180px`；完整形态约 207px，仅图标形态约 116px，180px 保留居中余量）时才整条卸载。
2. **容器查询文字降级**：在 `src/renderer/src/features/composer/ComposerStatus.module.css` 中将 `.readings` 声明为 `container: composer-readings / inline-size`，改为按自身宽度触发两档 CSS 容器查询：
   - `@container composer-readings (max-width: 460px)`：隐藏 `.secondaryReading`（轮次与缓存命中率等附加文字）。
   - `@container composer-readings (max-width: 280px)`：隐藏 `.pillLabel`，仅保留图标与紧凑内边距（`padding: 0 5px`）。
3. **坚持卸载而非 CSS 隐藏**：低宽整条隐藏仍采用组件不挂载方式，原因是外壳布局通过 `.app-shell:has(.composer-dock [data-composer-readings])` 判断是否需要为读数条让出高度与右下角拖拽把手位置；纯 CSS 隐藏会留下无效的底部空行。
4. **独立于右栏显隐**：桌面端底部仪表盘不再因为右栏展开或窄窗口折叠而整条隐藏，空会话在未产出且无任何读数时保持不渲染，第一份投影到达后自动浮现。`useCompactInformation` 的职责收缩为只服务右侧信息栏与窄窗口布局断点。

## 3. 关联界面修复：标签左端重影与窄屏侧栏入口

同轮排查中同步解决了两处关联视觉缺陷：

- **选中会话标签左端双层边重影**：底轨伪元素 `.session-tab-track::before` 的外扩区域使浏览器计算 `objectBoundingBox` 的边界宽于液态玻璃材质盒，导致透镜位移图横向拉伸并偏移，边缘高光落在 1px 标签描边外侧。修复方式是让材质盒完整包覆底轨突起范围（横向外扩 3px 并保留等量 `padding-inline`），并将 `src/renderer/src/pages/workspace/components/topbar/useSessionTabGlass.ts` 的透镜中心坐标统一换算到材质盒坐标系；同时将位移图横向分辨率对齐不小于设备像素宽度的偶数（下限 512），消除宽标签横向放大发虚。
- **超窄视口（≤ 780px）项目入口遮挡**：将项目选择器的隐藏规则限定到左侧浮岛作用域，防止被组件样式后加载的 `display: grid` 覆盖；并在真实 Electron 验收中覆盖 725px 窄窗检查，确认侧栏动画结束后项目入口收起且搜索入口完整无裁切。

## 4. 关联性能优化：玻璃透镜矩形位移纹理

提升标签位移图横向分辨率后，底层玻璃库默认仍生成正方形纹理：一个 `1092×26` 逻辑像素的宽标签在 2× DPI 下会生成 `2184×2184` 位图，引发切标签掉帧与拖窗时主线程卡顿。

通过 `patches/liquid-glass-web-react@0.1.1.patch` 改为按透镜实际长宽比生成矩形纹理（短边保留 4× 采样保障圆弧抗锯齿）：

- 同等 1092×26 宽标签在 2× DPI 下位移纹理从 `2184×2184` 缩减为 `2184×208`，横向清晰度不变，像素量下降约 90%；库内公开计算函数与直接生成接口的默认正方形语义保持不变，不影响面板分隔条。
- 在隔离 Electron 环境使用同一份真实会话历史与终端面板对比实测（2× 设备像素）：
  - 标签切换 P95 帧间隔：`33.3ms` → `16.8ms`
  - 终端右栏连续拖动 P95 帧间隔：`33.4ms` → `16.7ms`
  - 单宽标签展开最大帧间隔：`166.6ms` → `16.8ms`
  - 位移图计算与编码耗时：`75.0ms` → `11.2ms`
