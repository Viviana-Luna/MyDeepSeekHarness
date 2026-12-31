/**
 * MyDSH 产品身份与目录命名常量。
 *
 * 在主进程、后台运行时、renderer 与打包发布脚本间共享，确保产品标识、用户数据目录与更新仓库完全一致。
 * 本模块仅包含只读常量，不持有任何运行时资源。
 */

/** 桌面产品对外展示名称。 */
export const PRODUCT_NAME = 'MyDSH'

/** 桌面产品全小写唯一标识，用于包名、协议与目录前缀。 */
export const PRODUCT_SLUG = 'mydsh'

/** macOS / 跨平台应用 Bundle ID。 */
export const PRODUCT_BUNDLE_ID = 'io.github.viviana-luna.mydsh'

/** Electron userData 正式目录名称。 */
export const PRODUCT_USER_DATA_DIRECTORY = 'MyDSH'

/** 未打包源码开发态对外展示名称，用于区分已安装正式版的窗口、菜单与托盘。 */
export const PRODUCT_DEV_NAME = 'MyDSH Dev'

/** 未打包源码开发态独立的 Electron userData / sessionData 目录名称。 */
export const PRODUCT_DEV_USER_DATA_DIRECTORY = 'MyDSH Dev'

/** 未打包源码开发态默认用户数据根目录名称（位于宿主用户目录下）。 */
export const PRODUCT_DEV_HOME_DIRECTORY = '.mydsh-dev'

/** 官方 GitHub 发行与自动更新仓库路径（owner/repo）。 */
export const PRODUCT_UPDATE_REPOSITORY = 'Viviana-Luna/MyDeepSeekHarness'

/** 历史曾用 userData 目录名列表，仅供版本迁移或清理参考。 */
export const LEGACY_USER_DATA_DIRECTORIES = Object.freeze([
  'Wish',
  'DSH Window',
  'deepseek-harness-desktop',
])
