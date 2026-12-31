/**
 * 构建产物清理脚本：删除工作区中的增量构建缓存、编译输出、打包产物以及历史遗留的根目录验收截图。
 * 运行在开发与构建 Node 进程，不持有长期资源，也不触碰源码或用户数据目录。
 */
import { rmSync } from 'node:fs'
import { join, resolve } from 'node:path'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const CLEAN_TARGETS = [
  '.build',
  'lib',
  'out',
  'verify.png',
  'verify-dark.png',
  'verify-appearance.png',
  'verify-large.png',
  'verify-narrow.png',
  'verify-files.png',
  'verify-diff.png',
  'verify-native-settings.png',
  'verify-crop.png',
  'verify-clear-islands.png',
  'verify-clear.png',
]

function cleanBuildArtifacts() {
  for (const relativeTarget of CLEAN_TARGETS) {
    rmSync(join(REPO_ROOT, relativeTarget), { recursive: true, force: true })
  }
}

cleanBuildArtifacts()
