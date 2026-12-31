/**
 * 本地源码开发启动器环境变量清理单元测试（运行在 Vitest Node 进程）：
 * 核验 `scripts/dev.mjs` 在启动未打包 Electron 前剥离宿主运行期注入变量及被动继承的正式版 `MYDSH_HOME`，
 * 同时保留开发者显式传入的自定义 `MYDSH_HOME`；纯内存测试，无外部副作用。
 */
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildDevElectronEnv } from '../scripts/dev.mjs'

const FAKE_HOME = resolve('/mock-users/luna')
const FAKE_APP_DATA = resolve('/mock-users/luna/Library/Application Support')

describe('开发态 Electron 启动环境变量清理', () => {
  it('剥离从已安装正式版终端继承的运行期变量与正式版 MYDSH_HOME', () => {
    const sanitized = buildDevElectronEnv(
      {
        PATH: '/usr/bin',
        ELECTRON_RUN_AS_NODE: '1',
        ESBUILD_BINARY_PATH: '/Applications/MyDSH.app/esbuild',
        DSH_HOME: join(FAKE_HOME, '.mydsh', 'data'),
        MYDSH_NODE_EXECUTABLE: '/Applications/MyDSH.app/Contents/MacOS/MyDSH',
        MYDSH_USER_DATA_DIR: join(FAKE_APP_DATA, 'MyDSH'),
        MYDSH_CONNECTION_SECRETS_DIR: join(FAKE_APP_DATA, 'MyDSH', 'connection-secrets'),
        MYDSH_HOME: join(FAKE_HOME, '.mydsh'),
      },
      { homeDirectory: FAKE_HOME, platform: 'darwin' },
    )

    expect(sanitized.PATH).toBe('/usr/bin')
    expect(sanitized.ELECTRON_RUN_AS_NODE).toBeUndefined()
    expect(sanitized.ESBUILD_BINARY_PATH).toBeUndefined()
    expect(sanitized.DSH_HOME).toBeUndefined()
    expect(sanitized.MYDSH_NODE_EXECUTABLE).toBeUndefined()
    expect(sanitized.MYDSH_USER_DATA_DIR).toBeUndefined()
    expect(sanitized.MYDSH_CONNECTION_SECRETS_DIR).toBeUndefined()
    expect(sanitized.MYDSH_HOME).toBeUndefined()
  })

  it('保留开发者显式指定的 MYDSH_HOME 覆盖路径', () => {
    const customHome = resolve('/mock-users/luna/dev-sandbox')
    const sanitizedCustom = buildDevElectronEnv(
      {
        ELECTRON_RUN_AS_NODE: '1',
        MYDSH_HOME: customHome,
      },
      { homeDirectory: FAKE_HOME, platform: 'darwin' },
    )
    expect(sanitizedCustom.ELECTRON_RUN_AS_NODE).toBeUndefined()
    expect(sanitizedCustom.MYDSH_HOME).toBe(customHome)

    const sanitizedManualProd = buildDevElectronEnv(
      {
        MYDSH_HOME: join(FAKE_HOME, '.mydsh'),
      },
      { homeDirectory: FAKE_HOME, platform: 'darwin' },
    )
    expect(sanitizedManualProd.MYDSH_HOME).toBe(join(FAKE_HOME, '.mydsh'))
  })
})
