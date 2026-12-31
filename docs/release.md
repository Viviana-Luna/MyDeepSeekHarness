# MyDSH 发行说明

项目全称为 **MyDeepSeekHarness**，桌面应用名为 **MyDSH**，Bundle ID 为 `io.github.viviana-luna.mydsh`。当前交付面向 Apple Silicon macOS（`arm64`）的 `.app` / `.dmg` 以及面向 Windows 11（`x64`）的应用目录与按用户安装 `.exe`；Windows ARM64、Windows 10 与 Linux 暂不在首版发行承诺范围内。

## 应用内在线更新

1. **自动与手动检查**：工作台首次就绪后在后台静默检查一次更新；用户亦可随时通过应用菜单「检查更新…」或「设置 → 通用设置 → 应用更新」手动触发。
2. **来源与版本比较**：客户端仅查询固定仓库 `Viviana-Luna/MyDeepSeekHarness` 的公开 `releases.atom` 并配合受控 HTTPS `HEAD` 探测（自动复用系统代理，避免共享出口 IP 触发 GitHub REST API 限流），按语义化版本比较最近 20 条公开 Release：预览版可升级到较新的预览版或正式版，正式版只提示较新的正式版。仅在目标 Release 包含当前平台与架构的安装包及校验和时提示更新。
3. **下载与强校验**：主进程流式下载匹配当前平台的安装包到 `~/.mydsh/cache/updates/`，并强制依据同 Release 内的 `SHA256SUMS.txt` 核验完整性（网络受限时可改点「浏览器下载」）。
4. **安装切换**：
   - **Windows**：点击「立即安装」（存在未保存文件时先提醒处理）后，主进程有序关闭后台核心以释放 `runtime.asar` 与原生模块句柄，随即启动 NSIS 安装器并退出主窗口，覆盖升级程序文件同时保留 `~/.mydsh` 用户数据。
   - **macOS**：点击「打开安装包」挂载已通过校验的 DMG，退出当前 MyDSH 后将应用拖入 `Applications` 覆盖即可。

在正式发布公开 Release 与对应平台安装包前，更新检查不会返回可下载版本；仅推送源码不会自动触发安装包发布。

## 离线核心、视觉资产与扩展交付

### 离线核心归档（`mydsh-runtime`）

macOS App 与 Windows 应用目录均内嵌完整初始运行时，首次启动无需联网。`pnpm run build:runtime` 按 `docs/upstream/dsh/manifest.json`、MyDSH 自有包清单及 `packages/runtime/roster.json` 生成离线依赖闭包（含 Cordis、内置业务插件、TypeScript、esbuild、固定版本 npm 与平台工具链）：

- **归档精简**：构建自动剥离 `.pdb`、`.map`、C/C++ 中间产物与跨架构预编译库，将纯 JS/JSON 模块流式打入单个只读 `runtime.asar`，仅把原生二进制（`.node` / `.exe` / `.dll`）及插件转换所需的 TypeScript 类型包解包至 `runtime.asar.unpacked/`，大幅压低物理文件数，缩短安装包解压与杀毒扫描耗时。
- **清单摘要**：`manifest.json` 登记平台、架构、应用版本、API 版本、数据格式版本、`archive: "runtime.asar"` 以及每个物理文件的字节数、SHA-256 与执行权限。打包后位于 `MyDSH.app/Contents/Resources/mydsh-runtime/`（macOS）或 `resources/mydsh-runtime/`（Windows），制品严禁依赖指向开发机 `node_modules` 的符号链接。
- **就地启动与旧副本回收**：启动取得单实例锁并完成中断导入恢复后，主进程校验核心清单、平台架构、`runtime.asar` 与 `data/format.json` 格式门禁，随后由 `utilityProcess` 直接从应用资源目录就地加载 `runtime.asar/entry.js`。对从历史版本升级的用户目录，自动清理 `~/.mydsh/runtime/` 下带 `.mydsh-install.json` 回执的旧副本及 `.trash-*` 目录；无回执的手工目录保持不动，清理告警不阻断启动。

### 启动视觉资产与用户数据边界

- **单张启动插画**：桌面启动小窗（760×480）统一打包单张 `assets/startup.png`（构建复制为 `lib/startup.png`），依据外观配色动态切换液态玻璃状态托盘与氛围遮罩，详见 [视觉资产说明](../assets/README.md)。
- **用户目录隔离**：业务配置保存在 `~/.mydsh/config/cordis.patch.yml`（兼容自动迁移历史 `settings.yaml`），凭据由本地文件提供方存于 `~/.mydsh/config/credentials.yaml`（macOS `0600`、Windows 仅当前用户与 SYSTEM 可访问的受保护 DACL），用户扩展位于 `~/.mydsh/plugins`。应用升级严禁覆盖 `data`、`config`、`plugins` 与 `conversions`。完整目录与排障见 [运行时维护与故障排查](dev.md)。

## macOS 构建、签名与验收

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm run check
pnpm run make:mac
pnpm run verify:package:made
pnpm run verify:package:runtime
```

构建产物位于 `out/make/mydsh-macOS-arm64-<package.json version>.dmg`。

- **签名策略**：未提供证书时默认采用 ad-hoc 签名，不依赖商业证书或额外更新私钥。设置 `MYDSH_SIGN_IDENTITY`（支持长期固定自签名代码签名证书或 Apple Developer ID Application 证书）时，打包流程自动启用 Hardened Runtime 与 [build/entitlements.mac.plist](../build/entitlements.mac.plist)，并在原生二进制签名后重算 `mydsh-runtime/manifest.json` 摘要再封签外层应用：
  - `MYDSH_SIGN_IDENTITY`：证书名称或 40 位 SHA-1 指纹。使用固定自签名证书可让应用 Designated Requirement 稳定绑定 `io.github.viviana-luna.mydsh` 与证书指纹，跨版本升级后保留 macOS「辅助功能」「屏幕录制」等系统授权（终端用户无需信任该证书；从 ad-hoc 升级到固定证书首版时需最后重新授权一次；未公证时首次打开仍会触发 Gatekeeper 提示）。
  - `MYDSH_SIGN_KEYCHAIN`：可选，指定读取证书的钥匙串路径（适用于 CI 临时钥匙串）。
  - `MYDSH_SIGN_TIMESTAMP`：可选，Apple 官方证书默认 `--timestamp`，自签名证书默认 `--timestamp=none`，也可显式传入 `none`、`default` 或 TSA URL。
- **构建号**：`MYDSH_BUILD_VERSION` 可覆盖 `CFBundleVersion`；未设置时预览版取尾段编号，正式版默认 `1`。更新检查以 `package.json` 的 `version` 为准，每次对外发布都应递增 `version`。
- **打包验收**：`verify:package:made` 只读挂载 DMG 并核验应用身份、目录完整性、签名结构（若设置 `MYDSH_SIGN_IDENTITY` 则检查非 ad-hoc 的稳定 Designated Requirement）以及逐文件核心摘要；`verify:package:runtime` 在隔离目录与干净 `PATH` 下实跑打包后应用。

## Windows 构建、窗口形态与验收

### 编译与验收命令

Windows 原生模块（`native/window-background.cc`、`native/computer-use-win.cc`）构建依赖 Visual Studio C++ Build Tools 与 Windows SDK，通过 `node-api-headers` 动态解析宿主 N-API 符号表并静态链接 CRT，终端用户无需安装编译器或 Node。安装包验收还需本机提供完整 7-Zip（`7z.exe`，Windows CI 镜像已预装），运行期应用本身不依赖 7-Zip。

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm run check
pnpm run verify:core
pnpm run verify
pnpm run verify:window
pnpm run make:win
pnpm run verify:package:win -- --made
pnpm run verify:package:win -- --made --foreground
```

应用目录输出至 `out/MyDSH-win32-x64/`，安装包输出至 `out/mydsh-Windows-x64-<package.json version>.exe`。

### 窗口圆角、控制按钮与原生缩放契约

- **外壳与控制胶囊**：双端均不在左上角放置应用菜单按钮；Windows 在常驻顶行右端呈现与标签栏同材质的液态玻璃三键胶囊（最小化、最大化/还原/退出全屏、关闭）。
- **26 DIP 矢量圆角与透明合成**：非最大化无边框窗口统一采用 **26 DIP** 外窗圆角（与 macOS `26pt` 一致，配合 `8px` 外缘留白同心推导 `18px` 内部浮岛圆角）。底层经 WinRT DirectComposition（`HostBackdropBrush` + `RoundedRectangleGeometry`）与 Chromium 共用 HWND 实现抗锯齿圆角透明合成，由主进程 `src/main/window-shape.ts` 调用 `setShape` 裁掉圆弧外点击区域；最大化、全屏或系统减少透明/高对比度时平滑切换直角或实色降级并释放自定义区域。
- **8 向缩放与 Aero Snap**：`native/window-background.cc` 通过父 HWND 与 `Chrome_RenderWidgetHostHWND` 双层 Win32 子类化接管 **3 DIP** 直边（保留内侧 5 DIP 画布留白给窗口拖动）与 **5 DIP** 圆弧角缩放热区，同步维持 Aero Snap（`WS_THICKFRAME | WS_CAPTION | WS_SYSMENU`）。子类化过程严禁在 `DefSubclassProc` 前吞掉 `WM_NCMOUSEMOVE (HTCAPTION)`，确保原生标题栏拖拽稳定触发；启动小窗、最大化与全屏关闭缩放热区（最大化保留系统贴边）。`pnpm run verify:window` 在 150% 缩放下校验无边框几何、父子窗口 8 向命中、`HTCAPTION` 放行、明暗/实色降级与关闭后资源归零；发布前须在 100% 与 150% 缩放下实测鼠标拖动四边与四角。

### 安装器、随包工具链与进程安全

- **NSIS 按用户安装器**：以当前用户权限运行，不提权、不改系统 PATH，跳过“所有用户/仅当前用户”页并允许自定义路径（默认 `%LOCALAPPDATA%\Programs\MyDSH`，覆盖升级或重装自动预填历史路径，未以 `MyDSH` 结尾时自动补 `\MyDSH` 防误删同级目录）。安装前自动检测旧目录与目标目录中运行中的 MyDSH 并提示关闭，跨盘符升级直接清理旧程序文件而不执行不可跨卷重命名；卸载与覆盖升级始终保留 `~/.mydsh`。公开发布前须在独立 Windows 11 测试账户中实测全新安装、覆盖升级与卸载。
- **BCJ 压缩过滤器约束**：electron-builder `26.15.3` 内置的新版 7-Zip 会为二进制自动选用 ARM64 / BCJ2，而 Nsis7z 插件无法完整解码且可能静默漏文件并返回成功（详见 [electron-builder #9983](https://github.com/electron-userland/electron-builder/issues/9983)）。构建脚本强制固定 BCJ 过滤器；`verify:package:win -- --made` 会从成品 EXE 提取应用归档与随包 Nsis7z 插件，在临时目录用制品自己的插件解码并逐文件核对摘要后启动运行，不写注册表或快捷方式，不得以直接用新版 7-Zip 解压代替安装器解码验收。
- **随包 PowerShell / MinGit 与运行边界**：`packages/runtime/windows-tools.json` 固定官方 PowerShell ZIP 与标准 MinGit 的版本、来源、SHA-256 与许可证（仅构建期下载并纳入核心摘要，运行时不联网）。Agent Shell、持久 Shell 与默认用户终端统一使用随包 PowerShell，应用 Git 调用固定走随包绝对路径。内部 ordinary runner、Windows ACL runner、PTC 与插件转换器通过 `ELECTRON_RUN_AS_NODE` 复用应用可执行文件的 Node 模式（`utilityProcess` 本身不启用该模式）。普通命令归入 Windows Job，终端沿用 ConPTY 进程身份追踪并在关闭时等待可观察进程树退出（不将 ConPTY 无法捕获脱离父子树进程的情况夸大为 Job 保证）。
- **Windows ACL 与重试语义**：Windows ACL 沿用 Low Integrity、工作区/临时目录 Low 标签及父目录 `FILE_DELETE_CHILD` 防护，并如实向界面报告 `partial`（限制写删移，不宣称读或网络隔离；不可用时拒绝受限执行）。核心原子文件替换在遇到短暂 `EACCES`、`EBUSY` 或 `EPERM` 时执行有界重试，仍失败则保留原目标并报错。

## GitHub Release 自动发版流程

仓库提供 [.github/workflows/release.yml](../.github/workflows/release.yml) 双端自动构建流水线，默认创建 **Draft Release** 由维护者人工核对后发布：

1. 更新 `package.json` 中的语义化版本号（如 `0.1.0-preview.20` 或 `0.1.0`），提交并推送至主分支。
2. 推送与 `package.json` 完全一致的 `v<version>` 标签，或在 GitHub Actions 手动触发「发布安装包」工作流。
3. 流水线先校验标签与版本一致，再在 `macos-15` 与 `windows-2025` 并行完成构建、全量检查、打包与安装包验收。若配置了 `MACOS_SIGN_CERT_P12`（base64 `.p12`）、`MACOS_SIGN_CERT_PASSWORD` 与 `MACOS_SIGN_IDENTITY` 三个 Secrets，macOS 任务会在 `$RUNNER_TEMP` 创建临时钥匙串导入签名、封签完成后立即销毁钥匙串，再于无钥匙串环境下完成 DMG 与运行态验收（未配置 Secrets 时自动回退 ad-hoc）。
4. 双端全部通过后，汇总上传 `mydsh-macOS-arm64-<version>.dmg`、`mydsh-Windows-x64-<version>.exe` 与 `SHA256SUMS.txt`（公开仓库附带构建来源证明），并按版本号是否含预览后缀自动标记 Pre-release；维护者在 GitHub Releases 检查草稿后手动发布。

本地手工构建脚本永远不会推送 Git、创建远端 Release 或上传安装包。

## 验收层次区分

发行前须严格区分三类验证，不可互相替代：

1. **源码与静态检查（`pnpm run verify:standalone`、`pnpm run check`）**：核对固定上游基线、无外部 DSH 或官方 WebUI 路径、跨进程边界以及已构建核心的逐文件完整性（未构建核心前明确标注仅完成源码检查）。
2. **安装包结构与解码验证（`verify:package:made`、`verify:package:win -- --made`）**：核实核心清单、依赖闭包、原生库、工具链与许可证完整随包，并验证真实安装器解码路径。
3. **隔离环境真实运行（`verify`、`verify:package:runtime`、`--foreground`）**：清空开发工具 `PATH`、挂载临时 `MYDSH_HOME` 与临时 Electron `userData`，确认无全局 DSH / Node / pnpm 时可完成首次启动、重复启动、失败恢复、会话持久化、插件启停与退出清理（所有临时文件在成功或失败路径均自动清理）。实网模型与 AI 插件转换链路另需有效凭据验收，未配置时应明确标记未覆盖。
