/**
 * 构建期静态资源复制脚本：同步 preload、启动小窗脚本样式、应用图标与单张启动插画，
 * 并生成离线启动页面 `lib/startup.html`。
 */

import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { createStartupScreenDocument } from '../lib/main/startup/startup-screen.js'

mkdirSync(new URL('../lib/preload/', import.meta.url), { recursive: true })

const STATIC_ASSET_PAIRS = [
  ['../src/preload/index.cjs', '../lib/preload/index.cjs'],
  ['../src/main/startup/window-controls.js', '../lib/startup-window-controls.js'],
  ['../src/renderer/src/styles/window-controls.css', '../lib/window-controls.css'],
  ['../assets/app-icon.png', '../lib/app-icon.png'],
  ['../assets/startup.png', '../lib/startup.png'],
]

for (const [source, target] of STATIC_ASSET_PAIRS) {
  copyFileSync(new URL(source, import.meta.url), new URL(target, import.meta.url))
}

writeFileSync(
  new URL('../lib/startup.html', import.meta.url),
  createStartupScreenDocument('startup.png', 'system', process.platform),
)
