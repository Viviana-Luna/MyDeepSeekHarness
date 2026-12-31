# MyDSH 视觉资产说明

本目录保存 MyDSH 的桌面应用图标与单张通用启动插画，均随应用离线打包交付。

## 应用图标

- `app-icon-source.png`：1024×1024 sRGB RGBA 源图，包含 48px 透明外缘与连续超椭圆圆角底板，由构建流程作为只读输入源消费。
- `app-icon.png`：带 macOS Dock 安全边距的 1024×1024 主图，供窗口与 Dock 显示。
- `app-icon.icns`：macOS 图标容器，内含 16、32、64、128、256、512 与 1024 像素 PNG 数据块。

更新源图后，在 macOS 下运行以下命令重新生成主图与 `.icns` 并执行格式校验：

```sh
pnpm run build:icon
pnpm run verify:assets
```

## 启动加载插画

- `startup.png`：单张统一启动插画（横幅海景构图），构建时复制为 `lib/startup.png`。
- 启动小窗（760×480）以全景画幅展示该插画，并依据「设置 → 通用 → 外观配色」的浅色、深色或跟随系统模式动态切换底部液态玻璃进度托盘与氛围遮罩，无需维护两张明暗插画。
