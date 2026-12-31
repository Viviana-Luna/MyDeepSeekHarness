/**
 * 应用运行档位与开发态隔离启动环境单元测试（运行在 Vitest Node 进程）：
 * 校验正式打包版、未打包源码开发态与验收模式在 `userData`、`MYDSH_HOME`、展示名及环境变量清理上的边界，
 * 确保本地 `pnpm run dev` 可与已安装正式版并行运行且不误用宿主终端继承变量；纯内存测试，无外部副作用。
 */
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  isInheritedPackagedMydshHome,
  resolveAppRuntimeProfile,
} from '../src/main/lifecycle/app-runtime-profile.ts'
import {
  PRODUCT_DEV_HOME_DIRECTORY,
  PRODUCT_DEV_NAME,
  PRODUCT_DEV_USER_DATA_DIRECTORY,
  PRODUCT_NAME,
  PRODUCT_USER_DATA_DIRECTORY,
} from '../src/shared/product.ts'

const FAKE_HOME = resolve('/mock-users/luna')
const FAKE_APP_DATA = resolve('/mock-users/luna/Library/Application Support')

describe('应用运行档位与开发态目录隔离', () => {
  it('正式打包版使用正式 userData 与 ~/.mydsh 并保留旧版外观设置迁移', () => {
    const profile = resolveAppRuntimeProfile({
      isPackaged: true,
      isVerifyMode: false,
      verifyHome: undefined,
      appDataPath: FAKE_APP_DATA,
      homeDirectory: FAKE_HOME,
      env: {},
    })

    expect(profile).toEqual({
      mode: 'packaged',
      isDevIsolated: false,
      displayName: PRODUCT_NAME,
      userDataDirectory: join(FAKE_APP_DATA, PRODUCT_USER_DATA_DIRECTORY),
      isolateSessionData: false,
      runtimeHome: join(FAKE_HOME, '.mydsh'),
      shouldMigrateLegacySettings: true,
    })
  })

  it('未打包源码开发态默认隔离至 MyDSH Dev 与 ~/.mydsh-dev，避免与已安装正式版冲突', () => {
    const profile = resolveAppRuntimeProfile({
      isPackaged: false,
      isVerifyMode: false,
      verifyHome: undefined,
      appDataPath: FAKE_APP_DATA,
      homeDirectory: FAKE_HOME,
      env: {},
    })

    expect(profile).toEqual({
      mode: 'dev',
      isDevIsolated: true,
      displayName: PRODUCT_DEV_NAME,
      userDataDirectory: join(FAKE_APP_DATA, PRODUCT_DEV_USER_DATA_DIRECTORY),
      isolateSessionData: true,
      runtimeHome: join(FAKE_HOME, PRODUCT_DEV_HOME_DIRECTORY),
      shouldMigrateLegacySettings: false,
    })
    expect(profile.userDataDirectory).not.toBe(join(FAKE_APP_DATA, PRODUCT_USER_DATA_DIRECTORY))
    expect(profile.runtimeHome).not.toBe(join(FAKE_HOME, '.mydsh'))
  })

  it('开发态忽略从正式版内置终端被动继承的 ~/.mydsh，但尊重开发者显式指定的 MYDSH_HOME', () => {
    const packagedEnv = {
      MYDSH_HOME: join(FAKE_HOME, '.mydsh'),
      MYDSH_USER_DATA_DIR: join(FAKE_APP_DATA, PRODUCT_USER_DATA_DIRECTORY),
    }
    expect(
      isInheritedPackagedMydshHome({
        env: packagedEnv,
        homeDirectory: FAKE_HOME,
        platform: 'darwin',
      }),
    ).toBe(true)

    const fromPackagedTerminal = resolveAppRuntimeProfile({
      isPackaged: false,
      isVerifyMode: false,
      verifyHome: undefined,
      appDataPath: FAKE_APP_DATA,
      homeDirectory: FAKE_HOME,
      env: packagedEnv,
      platform: 'darwin',
    })
    expect(fromPackagedTerminal.runtimeHome).toBe(join(FAKE_HOME, PRODUCT_DEV_HOME_DIRECTORY))

    const customHome = resolve('/mock-users/luna/custom-mydsh-dev')
    const withCustomOverride = resolveAppRuntimeProfile({
      isPackaged: false,
      isVerifyMode: false,
      verifyHome: undefined,
      appDataPath: FAKE_APP_DATA,
      homeDirectory: FAKE_HOME,
      env: { MYDSH_HOME: customHome },
    })
    expect(withCustomOverride.runtimeHome).toBe(customHome)

    const explicitProdHome = resolveAppRuntimeProfile({
      isPackaged: false,
      isVerifyMode: false,
      verifyHome: undefined,
      appDataPath: FAKE_APP_DATA,
      homeDirectory: FAKE_HOME,
      env: { MYDSH_HOME: join(FAKE_HOME, '.mydsh') },
    })
    expect(explicitProdHome.runtimeHome).toBe(join(FAKE_HOME, '.mydsh'))
  })

  it('验收模式保持正式展示名与 verifyHome 隔离目录，并拒绝缺少根目录或相对路径 MYDSH_HOME', () => {
    const verifyHome = resolve('/tmp/mydsh-verify-sample')
    const profile = resolveAppRuntimeProfile({
      isPackaged: false,
      isVerifyMode: true,
      verifyHome,
      appDataPath: FAKE_APP_DATA,
      homeDirectory: FAKE_HOME,
      env: {},
    })

    expect(profile).toEqual({
      mode: 'verify',
      isDevIsolated: false,
      displayName: PRODUCT_NAME,
      userDataDirectory: join(verifyHome, 'electron-user-data'),
      isolateSessionData: true,
      runtimeHome: join(verifyHome, 'mydsh'),
      shouldMigrateLegacySettings: false,
    })

    expect(() =>
      resolveAppRuntimeProfile({
        isPackaged: false,
        isVerifyMode: true,
        verifyHome: undefined,
        appDataPath: FAKE_APP_DATA,
        homeDirectory: FAKE_HOME,
        env: {},
      }),
    ).toThrow('验收模式缺少隔离根目录。')

    expect(() =>
      resolveAppRuntimeProfile({
        isPackaged: false,
        isVerifyMode: false,
        verifyHome: undefined,
        appDataPath: FAKE_APP_DATA,
        homeDirectory: FAKE_HOME,
        env: { MYDSH_HOME: './relative-mydsh' },
      }),
    ).toThrow('MYDSH_HOME 必须是绝对路径。')
  })
})
