/**
 * MyDSH 产品身份与单实例入口契约测试（运行在 Vitest Node 进程）：
 * 核对共享产品常量、`package.json` 元数据以及主进程单实例锁声明顺序的一致性；只读仓库文件，无外部副作用。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  PRODUCT_BUNDLE_ID,
  PRODUCT_DEV_HOME_DIRECTORY,
  PRODUCT_DEV_NAME,
  PRODUCT_DEV_USER_DATA_DIRECTORY,
  PRODUCT_NAME,
  PRODUCT_SLUG,
  PRODUCT_UPDATE_REPOSITORY,
  PRODUCT_USER_DATA_DIRECTORY,
} from '../src/shared/product.ts'

function readRepoText(relativePath: string): string {
  return readFileSync(new URL(relativePath, import.meta.url), 'utf8')
}

describe('MyDSH 正式产品身份契约', () => {
  it('共享常量与 package.json 保持统一的产品名、slug、Bundle ID 与版本格式', () => {
    const pkg = JSON.parse(readRepoText('../package.json')) as Record<string, unknown>

    expect(PRODUCT_NAME).toBe('MyDSH')
    expect(PRODUCT_SLUG).toBe('mydsh')
    expect(PRODUCT_BUNDLE_ID).toBe('io.github.viviana-luna.mydsh')
    expect(PRODUCT_USER_DATA_DIRECTORY).toBe(PRODUCT_NAME)
    expect(PRODUCT_DEV_NAME).toBe('MyDSH Dev')
    expect(PRODUCT_DEV_USER_DATA_DIRECTORY).not.toBe(PRODUCT_USER_DATA_DIRECTORY)
    expect(PRODUCT_DEV_HOME_DIRECTORY).toBe('.mydsh-dev')
    expect(PRODUCT_UPDATE_REPOSITORY).toBe('Viviana-Luna/MyDeepSeekHarness')

    expect(pkg.name).toBe(PRODUCT_SLUG)
    expect(pkg.productName).toBe(PRODUCT_NAME)
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+(?:-[\da-z.-]+)?$/iu)
    expect(pkg.repository).toBeUndefined()
  })

  it('主进程入口在启动主流程前申请单实例锁并注册二次启动监听', () => {
    const mainEntrySource = readRepoText('../src/main/index.ts')
    const lockIndex = mainEntrySource.indexOf('app.requestSingleInstanceLock()')
    const bootstrapIndex = mainEntrySource.indexOf('void main().catch')

    expect(lockIndex).toBeGreaterThan(0)
    expect(lockIndex).toBeLessThan(bootstrapIndex)
    expect(mainEntrySource).toContain("app.on('second-instance'")
  })
})
