/**
 * 桌面外观设置存储与版本兼容单元测试（运行在 Vitest Node 进程）：
 * 验证默认值、旧目录迁移、修订号递增、全字段 IPC 校验、v1–v7 历史版本无损升级、
 * 损坏与非法持久化安全回退，以及背景图 data URL 缓存与失效机制；
 * 使用系统临时目录落盘，全部在 `afterEach` 中清理。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DesktopSettingsStore,
  DesktopSettingsValidationError,
  migrateLegacyDesktopSettings,
  parseDesktopBackgroundApplyRequest,
  parseDesktopBackgroundChooseRequest,
  parseDesktopBackgroundLayer,
  parseDesktopSettingsPatch,
} from '../src/main/settings/desktop-settings.ts'

const tempDirs: string[] = []

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-desktop-settings-test-'))
  tempDirs.push(dir)
  return dir
}

function writeRawSettingsFile(root: string, content: string): string {
  const filePath = join(root, 'desktop-settings.json')
  writeFileSync(filePath, content, { mode: 0o600 })
  return filePath
}

const DEFAULT_EDITOR_AND_INTERACTION = {
  editorFontSize: 13,
  editorLineHeight: 'standard',
  editorLigatures: false,
  editorAutoSave: true,
  editorMarkdownDefaultView: 'preview',
  closeBehavior: 'ask',
  shortcuts: {},
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

describe('桌面外观设置持久化与迁移', () => {
  it('首次启动按需迁移旧版外观文件与背景图，且已有目标配置不被覆盖', () => {
    const legacyDir = createTempDir()
    const targetDir = createTempDir()

    const legacyStore = new DesktopSettingsStore(legacyDir)
    legacyStore.update({ accentColor: '#c45a84', canvasTransparency: 0.36 })
    legacyStore.setBackground('sidebar', Buffer.from([0x89, 0x50, 0x4e, 0x47]))

    expect(migrateLegacyDesktopSettings(targetDir, [legacyDir])).toBe(legacyDir)
    expect(new DesktopSettingsStore(targetDir).read()).toMatchObject({
      accentColor: '#c45a84',
      backgrounds: { sidebar: expect.stringMatching(/^data:image\/png;base64,/u) },
    })
    expect(new DesktopSettingsStore(legacyDir).read().accentColor).toBe('#c45a84')

    const targetStore = new DesktopSettingsStore(targetDir)
    targetStore.update({ accentColor: '#112233' })
    expect(migrateLegacyDesktopSettings(targetDir, [legacyDir])).toBeUndefined()
    expect(new DesktopSettingsStore(targetDir).read().accentColor).toBe('#112233')
  })

  it('空目录读取返回全部 v7 默认值且不主动落盘配置文件', () => {
    const dir = createTempDir()
    const store = new DesktopSettingsStore(dir)

    expect(store.read()).toEqual({
      version: 7,
      revision: 0,
      colorScheme: 'system',
      canvasColorScheme: 'follow-interface',
      canvasPreset: 'aurora',
      emptyConversationPosition: 'center',
      fontFamily: 'system',
      fontSize: 12,
      ...DEFAULT_EDITOR_AND_INTERACTION,
      projectSortMode: 'recent',
      notificationsEnabled: true,
      notifyOnApproval: true,
      notifyOnComplete: true,
      osNotificationMode: 'background',
      toastPosition: 'top-right',
      islandGap: 8,
      accentColor: '#4d6bfe',
      canvasTransparency: 0.32,
      contentScrimOpacity: 0.82,
      backgrounds: { canvas: null, sidebar: null, content: null },
    })
    expect(() => readFileSync(join(dir, 'desktop-settings.json'))).toThrow()
  })

  it('仅在实际内容变化时递增 revision，持久化可重启恢复，且旧涂鸦预设平滑映射', () => {
    const dir = createTempDir()
    const store = new DesktopSettingsStore(dir)
    const expectedNormalized = {
      colorScheme: 'dark',
      canvasColorScheme: 'light',
      canvasPreset: 'clean',
      emptyConversationPosition: 'bottom',
      fontFamily: 'humanist',
      fontSize: 15,
      editorFontSize: 17,
      editorLineHeight: 'relaxed',
      editorLigatures: true,
      editorAutoSave: false,
      editorMarkdownDefaultView: 'source',
      closeBehavior: 'tray',
      shortcuts: { newSession: 'Control+N', openWorkMode: null },
      islandGap: 14,
      accentColor: '#c45a84',
      canvasTransparency: 0.42,
      contentScrimOpacity: 0.74,
    }

    const updated = store.update({
      ...expectedNormalized,
      accentColor: '#C45A84',
      shortcuts: { newSession: 'ctrl+n', openWorkMode: null },
    })
    expect(updated).toMatchObject({ revision: 1, ...expectedNormalized })
    expect(JSON.parse(readFileSync(join(dir, 'desktop-settings.json'), 'utf8'))).toMatchObject({
      version: 7,
      ...expectedNormalized,
    })

    // 幂等更新相同强调色不递增版本号。
    expect(store.update({ accentColor: '#c45a84' }).revision).toBe(1)
    expect(new DesktopSettingsStore(dir).read()).toMatchObject({
      revision: 0,
      ...expectedNormalized,
    })

    // 历史持久化预设名（含旧版肌理预设与更早的 `tg-*`）均应平滑映射到新版默认图案预设，不触发损坏重置。
    const persistedPath = join(dir, 'desktop-settings.json')
    for (const legacyPreset of ['tg-meadow', 'contour', 'drafting', 'mist', 'linen']) {
      const persistedDoc = JSON.parse(readFileSync(persistedPath, 'utf8')) as Record<
        string,
        unknown
      >
      persistedDoc.canvasPreset = legacyPreset
      writeFileSync(persistedPath, JSON.stringify(persistedDoc))
      expect(new DesktopSettingsStore(dir).read()).toMatchObject({
        canvasPreset: 'aurora',
        accentColor: '#c45a84',
      })
    }
  })

  it.each([
    {
      label: '版本 1',
      document: {
        version: 1,
        accentColor: '#c45a84',
        canvasTransparency: 0.42,
        backgroundLayers: ['canvas'],
      },
      expected: {
        version: 7,
        colorScheme: 'system',
        fontFamily: 'system',
        fontSize: 12,
        ...DEFAULT_EDITOR_AND_INTERACTION,
        islandGap: 8,
        accentColor: '#c45a84',
        canvasTransparency: 0.42,
        contentScrimOpacity: 0.82,
      },
    },
    {
      label: '版本 2',
      document: {
        version: 2,
        accentColor: '#112233',
        canvasTransparency: 0.58,
        islandChromeTransparency: 0.27,
        islandContentTransparency: 0.44,
        backgroundLayers: ['content'],
      },
      expected: {
        version: 7,
        colorScheme: 'system',
        fontFamily: 'system',
        fontSize: 12,
        ...DEFAULT_EDITOR_AND_INTERACTION,
        islandGap: 8,
        accentColor: '#112233',
        canvasTransparency: 0.58,
        contentScrimOpacity: 0.82,
      },
    },
    {
      label: '版本 3',
      document: {
        version: 3,
        themeMode: 'classic',
        accentColor: '#345678',
        canvasTransparency: 0.41,
        islandChromeTransparency: 0.22,
        islandContentTransparency: 0.14,
        contentScrimOpacity: 0.76,
        backgroundLayers: [],
      },
      expected: {
        version: 7,
        colorScheme: 'system',
        fontFamily: 'system',
        fontSize: 12,
        ...DEFAULT_EDITOR_AND_INTERACTION,
        islandGap: 8,
        accentColor: '#345678',
        canvasTransparency: 0.41,
        contentScrimOpacity: 0.76,
      },
    },
    {
      label: '版本 4',
      document: {
        version: 4,
        themeMode: 'glass',
        fontFamily: 'humanist',
        fontSize: 15,
        accentColor: '#345678',
        canvasTransparency: 0.41,
        islandChromeTransparency: 0.22,
        islandContentTransparency: 0.14,
        contentScrimOpacity: 0.76,
        backgroundLayers: [],
      },
      expected: {
        version: 7,
        colorScheme: 'system',
        fontFamily: 'humanist',
        fontSize: 15,
        ...DEFAULT_EDITOR_AND_INTERACTION,
        islandGap: 8,
        accentColor: '#345678',
      },
    },
    {
      label: '版本 5',
      document: {
        version: 5,
        themeMode: 'glass',
        fontFamily: 'monospace',
        fontSize: 14,
        islandGap: 8,
        accentColor: '#8069d4',
        canvasTransparency: 0.36,
        islandChromeTransparency: 0.24,
        islandContentTransparency: 0.18,
        contentScrimOpacity: 0.78,
        backgroundLayers: ['canvas', 'content'],
      },
      expected: {
        version: 7,
        colorScheme: 'system',
        fontFamily: 'monospace',
        fontSize: 14,
        ...DEFAULT_EDITOR_AND_INTERACTION,
        islandGap: 8,
        accentColor: '#8069d4',
        canvasTransparency: 0.36,
        contentScrimOpacity: 0.78,
      },
    },
    {
      label: '版本 6',
      document: {
        version: 6,
        themeMode: 'glass',
        colorScheme: 'dark',
        fontFamily: 'humanist',
        fontSize: 15,
        islandGap: 12,
        accentColor: '#c45a84',
        canvasTransparency: 0.42,
        islandChromeTransparency: 0.28,
        islandContentTransparency: 0.36,
        contentScrimOpacity: 0.74,
        backgroundLayers: [],
      },
      expected: {
        version: 7,
        colorScheme: 'dark',
        fontFamily: 'humanist',
        fontSize: 15,
        editorFontSize: 13,
        editorLineHeight: 'standard',
        editorLigatures: false,
        islandGap: 12,
      },
    },
  ])('无损读取历史 $label 配置文件且保持磁盘原文未被改写', ({ document, expected }) => {
    const dir = createTempDir()
    const rawText = JSON.stringify(document)
    const filePath = writeRawSettingsFile(dir, rawText)

    expect(new DesktopSettingsStore(dir).read()).toMatchObject(expected)
    expect(readFileSync(filePath, 'utf8')).toBe(rawText)
  })
})

describe('桌面设置 IPC 校验与损坏回退', () => {
  it('校验并接受合法补丁，同时拦截未知字段、非法色彩、越界数字、快捷键与裁剪请求', () => {
    expect(parseDesktopSettingsPatch({ fontFamily: 'monospace', fontSize: 11 })).toEqual({
      fontFamily: 'monospace',
      fontSize: 11,
    })
    expect(parseDesktopSettingsPatch({ emptyConversationPosition: 'bottom' })).toEqual({
      emptyConversationPosition: 'bottom',
    })
    expect(parseDesktopSettingsPatch({ fontSize: 18 })).toEqual({ fontSize: 18 })
    expect(
      parseDesktopSettingsPatch({
        editorFontSize: 18,
        editorLineHeight: 'compact',
        editorLigatures: true,
      }),
    ).toEqual({ editorFontSize: 18, editorLineHeight: 'compact', editorLigatures: true })
    expect(parseDesktopSettingsPatch({ islandGap: 5 })).toEqual({ islandGap: 5 })
    expect(parseDesktopSettingsPatch({ islandGap: 20 })).toEqual({ islandGap: 20 })
    expect(parseDesktopSettingsPatch({ colorScheme: 'light' })).toEqual({ colorScheme: 'light' })
    expect(parseDesktopSettingsPatch({ canvasColorScheme: 'dark' })).toEqual({
      canvasColorScheme: 'dark',
    })
    expect(parseDesktopSettingsPatch({ closeBehavior: 'quit' })).toEqual({ closeBehavior: 'quit' })
    expect(
      parseDesktopSettingsPatch({
        shortcuts: { sessionSearch: 'cmdorctrl+k', openWorkMode: null },
      }),
    ).toEqual({ shortcuts: { sessionSearch: 'CommandOrControl+K', openWorkMode: null } })

    const invalidPatches: ReadonlyArray<readonly [Record<string, unknown>, string]> = [
      [{ canvasPreset: 'invalid' }, ''],
      [{ emptyConversationPosition: 'top' }, ''],
      [{ shellCommand: 'open .' }, '不支持字段'],
      [{ themeMode: 'glass' }, '不支持字段'],
      [{ islandChromeTransparency: 0.5 }, '不支持字段'],
      [{ islandContentTransparency: 0.5 }, '不支持字段'],
      [{ accentColor: 'red' }, '#RRGGBB'],
      [{ canvasColorScheme: 'sepia' }, 'follow-interface、light 或 dark'],
      [{ colorScheme: 'sepia' }, 'system、light 或 dark'],
      [{ fontFamily: 'serif' }, 'system、humanist 或 monospace'],
      [{ editorLineHeight: 'wide' }, 'compact、standard 或 relaxed'],
      [{ editorLigatures: 'yes' }, '布尔值'],
      [{ canvasTransparency: 1.01 }, '0 到 1'],
      [{ contentScrimOpacity: 1.01 }, '0 到 1'],
      [{ closeBehavior: 'hide' }, 'ask、tray 或 quit'],
      [{ shortcuts: { missing: 'F2' } }, '不支持命令'],
      [{ shortcuts: { newSession: 'A' } }, '快捷键组合无效'],
    ]
    for (const [patch, expectedMessage] of invalidPatches) {
      expect(() => parseDesktopSettingsPatch(patch)).toThrow(DesktopSettingsValidationError)
      if (expectedMessage !== '') {
        expect(() => parseDesktopSettingsPatch(patch)).toThrow(expectedMessage)
      }
    }

    for (const badSize of [10, 19, 13.5, Number.NaN, '13']) {
      expect(() => parseDesktopSettingsPatch({ fontSize: badSize })).toThrow('11 到 18 之间的整数')
      expect(() => parseDesktopSettingsPatch({ editorFontSize: badSize })).toThrow(
        '11 到 18 之间的整数',
      )
    }
    for (const badGap of [4, 21, 10.5, Number.NaN, '10']) {
      expect(() => parseDesktopSettingsPatch({ islandGap: badGap })).toThrow('5 到 20 之间的整数')
    }

    expect(() => parseDesktopBackgroundLayer('../secrets')).toThrow('背景目标')
    expect(
      parseDesktopBackgroundChooseRequest({ layer: 'sidebar', targetAspectRatio: 0.523_456 }),
    ).toEqual({ layer: 'sidebar', targetAspectRatio: 0.5235 })
    expect(() =>
      parseDesktopBackgroundChooseRequest({ layer: 'canvas', targetAspectRatio: 0 }),
    ).toThrow('裁剪比例')

    const validSelectionId = '3d594650-c880-4b32-965c-6cadbc49d6d1'
    expect(
      parseDesktopBackgroundApplyRequest({
        selectionId: validSelectionId,
        crop: { x: 0.125, y: 0, width: 0.75, height: 1 },
      }),
    ).toMatchObject({ crop: { x: 0.125, y: 0, width: 0.75, height: 1 } })
    expect(() =>
      parseDesktopBackgroundApplyRequest({
        selectionId: 'not-a-selection',
        crop: { x: 0, y: 0, width: 1, height: 1 },
      }),
    ).toThrow('选择标识')
    expect(() =>
      parseDesktopBackgroundApplyRequest({
        selectionId: validSelectionId,
        crop: { x: 0.8, y: 0, width: 0.4, height: 1 },
      }),
    ).toThrow('源图范围')
  })

  it('面对损坏 JSON、未知字段、非法 v5 外观字段与非法 v7 配色均回退默认值且不覆写磁盘', () => {
    const brokenDir = createTempDir()
    const brokenPath = writeRawSettingsFile(brokenDir, '{broken')
    expect(new DesktopSettingsStore(brokenDir).read()).toMatchObject({
      accentColor: '#4d6bfe',
      warning: expect.stringContaining('原文件没有被覆盖'),
    })
    expect(readFileSync(brokenPath, 'utf8')).toBe('{broken')

    const unknownFieldDir = createTempDir()
    const unknownFieldDoc = JSON.stringify({
      version: 1,
      accentColor: '#4d6bfe',
      canvasTransparency: 0.85,
      backgroundLayers: [],
      shellCommand: 'open .',
    })
    const unknownFieldPath = writeRawSettingsFile(unknownFieldDir, unknownFieldDoc)
    expect(new DesktopSettingsStore(unknownFieldDir).read()).toMatchObject({
      accentColor: '#4d6bfe',
      warning: expect.stringContaining('默认值'),
    })
    expect(readFileSync(unknownFieldPath, 'utf8')).toBe(unknownFieldDoc)

    const invalidV5Mutations = [
      { fontFamily: 'serif', fontSize: 13, islandGap: 10 },
      { fontFamily: 'system', fontSize: 13.5, islandGap: 10 },
      { fontFamily: 'system', fontSize: 13, islandGap: 22 },
    ]
    for (const mutation of invalidV5Mutations) {
      const v5Dir = createTempDir()
      const rawV5 = JSON.stringify({
        version: 5,
        themeMode: 'glass',
        ...mutation,
        accentColor: '#c45a84',
        canvasTransparency: 0.42,
        islandChromeTransparency: 0.28,
        islandContentTransparency: 0.36,
        contentScrimOpacity: 0.74,
        backgroundLayers: [],
      })
      const v5Path = writeRawSettingsFile(v5Dir, rawV5)
      expect(new DesktopSettingsStore(v5Dir).read()).toMatchObject({
        version: 7,
        colorScheme: 'system',
        fontFamily: 'system',
        fontSize: 12,
        editorFontSize: 13,
        editorLineHeight: 'standard',
        editorLigatures: false,
        islandGap: 8,
        warning: expect.stringContaining('默认值'),
      })
      expect(readFileSync(v5Path, 'utf8')).toBe(rawV5)
    }

    const v7Dir = createTempDir()
    const rawV7 = JSON.stringify({
      version: 7,
      themeMode: 'glass',
      colorScheme: 'sepia',
      fontFamily: 'system',
      fontSize: 14,
      editorFontSize: 13,
      editorLineHeight: 'standard',
      editorLigatures: false,
      islandGap: 5,
      accentColor: '#c45a84',
      canvasTransparency: 0.42,
      islandChromeTransparency: 0.28,
      islandContentTransparency: 0.36,
      contentScrimOpacity: 0.74,
      backgroundLayers: [],
    })
    const v7Path = writeRawSettingsFile(v7Dir, rawV7)
    expect(new DesktopSettingsStore(v7Dir).read()).toMatchObject({
      version: 7,
      colorScheme: 'system',
      warning: expect.stringContaining('默认值'),
    })
    expect(readFileSync(v7Path, 'utf8')).toBe(rawV7)
  })
})

describe('桌面背景图存储与缓存失效', () => {
  it('返回不含本机路径的 data URL、去重幂等写入，支持孤立文件补登记与磁盘变更失效', () => {
    const dir = createTempDir()
    const store = new DesktopSettingsStore(dir)
    const pngBase = Buffer.from([0x89, 0x50, 0x4e, 0x47])

    const saved = store.setBackground('sidebar', pngBase)
    expect(saved.revision).toBe(1)
    expect(saved.backgrounds.sidebar).toBe(`data:image/png;base64,${pngBase.toString('base64')}`)
    expect(JSON.stringify(saved)).not.toContain(dir)

    expect(store.setBackground('sidebar', pngBase).revision).toBe(1)
    expect(store.clearBackground('sidebar')).toMatchObject({
      revision: 2,
      backgrounds: { sidebar: null },
    })
    expect(store.clearBackground('sidebar').revision).toBe(2)

    const orphanDir = createTempDir()
    mkdirSync(join(orphanDir, 'backgrounds'), { recursive: true })
    writeFileSync(join(orphanDir, 'backgrounds', 'canvas.png'), pngBase)
    expect(new DesktopSettingsStore(orphanDir).setBackground('canvas', pngBase)).toMatchObject({
      revision: 1,
      backgrounds: { canvas: expect.stringMatching(/^data:image\/png;base64,/u) },
    })

    const cacheDir = createTempDir()
    const cacheStore = new DesktopSettingsStore(cacheDir)
    const pngV1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01])
    const pngV2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02])
    const initialBg = cacheStore.setBackground('sidebar', pngV1)
    expect(initialBg.backgrounds.sidebar).toBe(`data:image/png;base64,${pngV1.toString('base64')}`)
    expect(cacheStore.update({ fontSize: 14 }).backgrounds.sidebar).toBe(
      initialBg.backgrounds.sidebar,
    )

    writeFileSync(join(cacheDir, 'backgrounds', 'sidebar.png'), pngV2)
    expect(cacheStore.read().backgrounds.sidebar).toBe(
      `data:image/png;base64,${pngV2.toString('base64')}`,
    )
  })
})
