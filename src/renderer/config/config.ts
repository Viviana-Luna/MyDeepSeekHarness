/**
 * renderer 的 Umi 构建配置：运行于构建阶段，负责内存路由、本地静态资源输出、
 * 根目录共享依赖对齐、严格 CSP 安全头及 Webpack 文件系统持久化缓存。
 * 不在运行期驻留资源；缓存目录位于仓库 `.build/webpack-cache`。
 */
import { defineConfig } from '@umijs/max'
import { dirname, resolve } from 'node:path'

import routes from './routes'

const isProduction = process.env.NODE_ENV === 'production'
const DEV_SOCKET_ORIGIN = 'ws://127.0.0.1:4175'

function buildContentSecurityPolicy(production: boolean): string {
  const connectSources = production ? "'self'" : `'self' ${DEV_SOCKET_ORIGIN}`
  return [
    "default-src 'self' data:",
    "img-src 'self' data: blob: mydsh-plugin:",
    "font-src 'self' data: mydsh-plugin:",
    "style-src 'self' 'unsafe-inline' mydsh-plugin:",
    "script-src 'self' mydsh-plugin:",
    `connect-src ${connectSources}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ')
}

function resolveSharedPackageAliases(): Record<string, string> {
  // Umi 从子目录启动时显式解析仓库根目录依赖，避免与框架间接依赖版本分裂。
  return {
    react: dirname(require.resolve('react/package.json')),
    'react-dom': dirname(require.resolve('react-dom/package.json')),
    antd: dirname(require.resolve('antd/package.json')),
  }
}

/** 导出供 Umi Max 构建本地 Electron renderer 产物的完整工程配置。 */
export default defineConfig({
  npmClient: 'pnpm',
  routes,
  history: { type: 'memory' },
  publicPath: isProduction ? './' : '/',
  outputPath: '../../lib/renderer',
  hash: true,
  esbuildMinifyIIFE: true,
  devtool: isProduction ? false : 'source-map',
  mfsu: false,
  model: {},
  alias: resolveSharedPackageAliases(),
  chainWebpack(config) {
    // 跨进程共享模块采用 NodeNext `.js` 后缀导入，构建期统一映射回 TS/TSX 源文件。
    config.resolve.set('extensionAlias', { '.js': ['.js', '.ts', '.tsx'] })
    // 当前 Webpack innerGraph 分析会误把 xterm 6 的 TaskQueue 父类优化为 null，暂时关闭。
    config.optimization.set('innerGraph', false)
    config.cache({
      type: 'filesystem',
      cacheDirectory: resolve(__dirname, '../../../.build/webpack-cache'),
      buildDependencies: { config: [__filename] },
    })
  },
  title: 'MyDSH',
  metas: [
    { name: 'viewport', content: 'width=device-width, initial-scale=1.0' },
    { name: 'color-scheme', content: 'dark light' },
    {
      'http-equiv': 'Content-Security-Policy',
      content: buildContentSecurityPolicy(isProduction),
    },
  ],
})
