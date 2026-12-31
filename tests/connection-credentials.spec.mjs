/**
 * 连接凭据加密信封、本地主密钥与钥匙串验收清理单元测试（运行在 Vitest Node 进程）：
 * 覆盖 AES-256-GCM 信封的绑定防挪用、篡改/降级/非法编码拦截、脱敏报错、
 * LocalCredentialProvider 共存落盘、测试钥匙串清理所有权、0700/0600 本地主密钥并发初始化，
 * 以及 connectionSystem 禁用旧版 safeStorage 钥匙串的硬隔离边界。
 * 每个用例在 finally 块内释放临时目录、Cordis 容器并将测试主密钥缓冲区清零。
 */
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmod, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { LocalCredentialProvider } from '../packages/credentials/credentials-local/lib/index.js'
import {
  removeTestKeychainItem,
  testKeychainItemExists,
} from '../scripts/verify-connection-credentials.mjs'
import { connectionSystem } from '../src/main/connections/connection-system.ts'
import { openCredential, sealCredential } from '../src/main/connections/credential-envelope.ts'
import {
  createLocalKeyStorage,
  resolveLocalMasterKey,
} from '../src/main/connections/local-secret-key.ts'

const electronStub = vi.hoisted(() => ({
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: value => Buffer.from(value, 'utf8'),
    decryptString: vi.fn(() => {
      throw new Error('不应再调用系统钥匙串')
    }),
  },
}))

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir() },
  dialog: { showOpenDialog: vi.fn() },
  default: {
    safeStorage: electronStub.safeStorage,
    app: { getPath: () => tmpdir() },
    dialog: { showOpenDialog: vi.fn() },
  },
}))

vi.mock('../src/main/window-controls.ts', () => ({
  cancelDirectorySheet: vi.fn(),
  cancelFileSheet: vi.fn(),
}))

const DEFAULT_BINDING = {
  connectionId: '8ea2df7a-2b7d-4f2b-9b68-438443a89472',
  purpose: 'ssh-password',
}
const SAMPLE_SECRET = '仅用于测试的密码🔒\n第二行'

// 仅做随机句柄到内存明文的映射；真实系统加密能力由独立 Electron 验收脚本覆盖。
function createInMemoryStorage() {
  const vault = new Map()
  return {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn(plaintext => {
      const token = randomBytes(32)
      vault.set(token.toString('base64'), plaintext)
      return token
    }),
    decryptString: vi.fn(token => {
      const plaintext = vault.get(token.toString('base64'))
      if (!plaintext) throw new Error('测试系统密钥不存在')
      return plaintext
    }),
  }
}

describe('连接凭据 AES-256-GCM 版本化信封', () => {
  it.each(['', SAMPLE_SECRET, 'x'.repeat(65_536)])(
    '可无损往返且每次封包生成独立包装密钥与 nonce（样本 %#）',
    plaintext => {
      const storage = createInMemoryStorage()
      const envelopeA = sealCredential(plaintext, DEFAULT_BINDING, storage)
      const envelopeB = sealCredential(plaintext, DEFAULT_BINDING, storage)

      expect(openCredential(envelopeA, DEFAULT_BINDING, storage)).toBe(plaintext)
      expect(envelopeA).toMatchObject({
        format: 'mydsh-connection-secret',
        version: 1,
        algorithm: 'aes-256-gcm',
      })
      expect(envelopeA.wrappedKey).not.toBe(envelopeB.wrappedKey)
      expect(envelopeA.nonce).not.toBe(envelopeB.nonce)
      if (plaintext) {
        expect(JSON.stringify(envelopeA)).not.toContain(plaintext)
      }
    },
  )

  it('绑定连接 ID 与用途作为 AAD，阻止密文跨连接或跨用途挪用', () => {
    const storage = createInMemoryStorage()
    const sealed = sealCredential(SAMPLE_SECRET, DEFAULT_BINDING, storage)

    const mismatchedBindings = [
      { ...DEFAULT_BINDING, connectionId: '2bfbfb67-d2f1-4ef9-bcd1-11cdc3ce8100' },
      { ...DEFAULT_BINDING, purpose: 'database-password' },
    ]
    for (const wrongBinding of mismatchedBindings) {
      expect(() => openCredential(sealed, wrongBinding, storage)).toThrow('校验失败')
    }
    expect(openCredential(sealed, DEFAULT_BINDING, storage)).toBe(SAMPLE_SECRET)
  })

  it.each(['wrappedKey', 'nonce', 'tag', 'ciphertext'])('检测并拒绝 %s 单比特篡改', field => {
    const storage = createInMemoryStorage()
    const sealed = sealCredential(SAMPLE_SECRET, DEFAULT_BINDING, storage)
    const tampered = Buffer.from(sealed[field], 'base64')
    tampered[0] ^= 1

    expect(() =>
      openCredential({ ...sealed, [field]: tampered.toString('base64') }, DEFAULT_BINDING, storage),
    ).toThrow('校验失败')
  })

  it('在解密之前拒绝未知版本、算法、明文降级或额外字段', () => {
    const storage = createInMemoryStorage()
    const sealed = sealCredential(SAMPLE_SECRET, DEFAULT_BINDING, storage)
    const illegalPatches = [
      { version: 2 },
      { version: '1' },
      { format: 'unknown' },
      { algorithm: 'aes-256-cbc' },
      { protection: 'plaintext' },
      { plaintext: SAMPLE_SECRET },
    ]

    for (const patch of illegalPatches) {
      expect(() => openCredential({ ...sealed, ...patch }, DEFAULT_BINDING, storage)).toThrow(
        '不受支持',
      )
    }
    expect(storage.decryptString).not.toHaveBeenCalled()
  })

  it('在解密之前拒绝非法 Base64、截短标签与超长密文', () => {
    const storage = createInMemoryStorage()
    const sealed = sealCredential(SAMPLE_SECRET, DEFAULT_BINDING, storage)
    const malformedPatches = [
      { wrappedKey: '' },
      { nonce: `${sealed.nonce}\n` },
      { tag: 'AAAA' },
      { ciphertext: '?' },
      { ciphertext: Buffer.alloc(65_537).toString('base64') },
    ]

    for (const patch of malformedPatches) {
      expect(() => openCredential({ ...sealed, ...patch }, DEFAULT_BINDING, storage)).toThrow(
        '编码无效',
      )
    }
    expect(storage.decryptString).not.toHaveBeenCalled()
  })

  it('拒绝非法明文与无效绑定上下文，且不触发底层密钥封装', () => {
    const storage = createInMemoryStorage()
    const invalidPlaintexts = [null, { password: SAMPLE_SECRET }, '\ud800', '中'.repeat(22_000)]
    for (const candidate of invalidPlaintexts) {
      expect(() => sealCredential(candidate, DEFAULT_BINDING, storage)).toThrow('内容无效')
    }

    const invalidBindings = [
      null,
      { ...DEFAULT_BINDING, connectionId: '../other' },
      { ...DEFAULT_BINDING, purpose: 'model-key' },
    ]
    for (const candidate of invalidBindings) {
      expect(() => sealCredential(SAMPLE_SECRET, candidate, storage)).toThrow('绑定信息无效')
    }
    expect(storage.encryptString).not.toHaveBeenCalled()
  })

  it('底层加密不可用或退化为 basic_text 时拒绝封包与解包', () => {
    const storage = createInMemoryStorage()
    const sealed = sealCredential(SAMPLE_SECRET, DEFAULT_BINDING, storage)

    const disabledStorages = [
      { ...storage, isEncryptionAvailable: () => false },
      { ...storage, getSelectedStorageBackend: () => 'basic_text' },
    ]
    for (const brokenStorage of disabledStorages) {
      expect(() => sealCredential(SAMPLE_SECRET, DEFAULT_BINDING, brokenStorage)).toThrow(
        '未生成可保存记录',
      )
      expect(() => openCredential(sealed, DEFAULT_BINDING, brokenStorage)).toThrow('校验失败')
    }
    expect(storage.encryptString).toHaveBeenCalledTimes(1)
    expect(storage.decryptString).not.toHaveBeenCalled()
  })

  it('解密或加密异常均统一收口且绝不在错误文案与 cause 中回显明文', () => {
    const storage = createInMemoryStorage()
    const sealed = sealCredential(SAMPLE_SECRET, DEFAULT_BINDING, storage)

    const faultyDecryptors = [
      () => randomBytes(32).toString('base64'),
      () => 'invalid',
      () => {
        throw new Error(SAMPLE_SECRET)
      },
    ]
    for (const decryptString of faultyDecryptors) {
      let caughtError
      try {
        openCredential(sealed, DEFAULT_BINDING, { ...storage, decryptString })
      } catch (error) {
        caughtError = error
      }
      expect(caughtError?.message).toContain('校验失败')
      expect(caughtError?.message).not.toContain(SAMPLE_SECRET)
      expect(caughtError?.cause).toBeUndefined()
    }

    expect(() => openCredential(sealed, DEFAULT_BINDING, createInMemoryStorage())).toThrow(
      '校验失败',
    )
    expect(() =>
      sealCredential(SAMPLE_SECRET, DEFAULT_BINDING, {
        ...storage,
        encryptString: () => {
          throw new Error(SAMPLE_SECRET)
        },
      }),
    ).toThrow(/^凭据加密失败，未生成可保存记录。$/)
    expect(() =>
      sealCredential(SAMPLE_SECRET, DEFAULT_BINDING, {
        ...storage,
        encryptString: () => SAMPLE_SECRET,
      }),
    ).toThrow('加密失败')
  })
})

describe('LocalCredentialProvider 持久化共存与权限保护', () => {
  it('连接密文与模型凭据共存落盘、失败不破坏原文件、重启恢复且删除互不干扰', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'mydsh-credentials-provider-'))
    const yamlPath = join(tempDir, 'credentials.yaml')
    const storage = createInMemoryStorage()
    const connKey = 'mydsh-connections/test-password'
    const modelKey = 'fixture-model/account'
    const modelRecord = { kind: 'api-key', key: '仅用于测试的既有模型凭据' }
    let ctx = new Context()

    try {
      await ctx.plugin(LocalCredentialProvider, { path: yamlPath, watch: false }).await()
      await ctx.credentials.modifyRecord(modelKey, async () => modelRecord)

      const sealedRecord = {
        kind: 'grant',
        payload: sealCredential(SAMPLE_SECRET, DEFAULT_BINDING, storage),
      }
      await ctx.credentials.modifyRecord(connKey, async () => sealedRecord)

      const snapshotBefore = await readFile(yamlPath, 'utf8')
      expect(snapshotBefore).not.toContain(SAMPLE_SECRET)
      expect(snapshotBefore).toContain(modelRecord.key)
      if (process.platform !== 'win32') {
        expect((await stat(yamlPath)).mode & 0o777).toBe(0o600)
      }

      await expect(ctx.credentials.describeRecord(connKey)).resolves.toEqual({
        configured: true,
        writable: true,
        kind: 'grant',
      })

      await expect(
        ctx.credentials.modifyRecord(connKey, async () => ({
          kind: 'grant',
          payload: sealCredential('修改后的假密码', DEFAULT_BINDING, {
            ...storage,
            isEncryptionAvailable: () => false,
          }),
        })),
      ).rejects.toThrow('加密失败')
      expect(await readFile(yamlPath, 'utf8')).toBe(snapshotBefore)
      await expect(ctx.credentials.readRecord(connKey)).resolves.toEqual(sealedRecord)

      // 仅检查 POSIX 只读目录触发 EACCES 不留残渣；断电一致性由原子替换逻辑保障。
      if (process.platform !== 'win32' && process.getuid() !== 0) {
        await chmod(tempDir, 0o500)
        try {
          await expect(
            ctx.credentials.modifyRecord(connKey, async () => sealedRecord),
          ).rejects.toMatchObject({ code: 'EACCES' })
        } finally {
          await chmod(tempDir, 0o700)
        }
        expect(await readFile(yamlPath, 'utf8')).toBe(snapshotBefore)
        expect(await readdir(tempDir)).toEqual(['credentials.yaml'])
      }

      await ctx.fiber.dispose()
      ctx = new Context()
      await ctx.plugin(LocalCredentialProvider, { path: yamlPath, watch: false }).await()

      const reloaded = await ctx.credentials.readRecord(connKey)
      expect(openCredential(reloaded.payload, DEFAULT_BINDING, storage)).toBe(SAMPLE_SECRET)
      await expect(ctx.credentials.readRecord(modelKey)).resolves.toEqual(modelRecord)

      await ctx.credentials.deleteRecord(connKey)
      await expect(ctx.credentials.readRecord(connKey)).resolves.toBeUndefined()
      await expect(ctx.credentials.readRecord(modelKey)).resolves.toEqual(modelRecord)
      expect(await readdir(tempDir)).toEqual(['credentials.yaml'])
    } finally {
      try {
        await ctx.fiber.dispose()
      } finally {
        await rm(tempDir, { recursive: true, force: true })
      }
    }
  })
})

describe('测试钥匙串条目所有权核验与帮助说明', () => {
  const testOwner = { name: `mydsh-credentials-verify-${'a'.repeat(32)}`, absentBefore: true }

  it('拒绝非测试命名与缺少事前不存在证明的删除动作', () => {
    const runner = vi.fn()
    expect(() => testKeychainItemExists('MyDSH', runner)).toThrow('名称无效')
    expect(() => removeTestKeychainItem({ ...testOwner, absentBefore: false }, runner)).toThrow(
      '拒绝删除',
    )
    expect(runner).not.toHaveBeenCalled()
  })

  it('不存在时跳过删除，存在时按精确服务与账号删除并二次复核', () => {
    const absentRunner = vi.fn(() => 44)
    removeTestKeychainItem(testOwner, absentRunner)
    expect(absentRunner).toHaveBeenCalledTimes(1)

    const deleteRunner = vi
      .fn()
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(44)
    removeTestKeychainItem(testOwner, deleteRunner)
    expect(deleteRunner).toHaveBeenNthCalledWith(2, [
      'delete-generic-password',
      '-s',
      `${testOwner.name} Safe Storage`,
      '-a',
      `${testOwner.name} Key`,
    ])
    expect(deleteRunner).toHaveBeenCalledTimes(3)
  })

  it('查询异常、删除报错或仍有残留时显式抛错', () => {
    expect(() => testKeychainItemExists(testOwner.name, () => 1)).toThrow('无法确认')
    expect(() =>
      removeTestKeychainItem(testOwner, vi.fn().mockReturnValueOnce(0).mockReturnValueOnce(1)),
    ).toThrow('未能清理')
    expect(() => removeTestKeychainItem(testOwner, () => 0)).toThrow('未能清理')
  })

  it('--help 输出清晰声明副作用与不读取真实凭据边界', () => {
    const helpText = execFileSync(
      process.execPath,
      ['scripts/verify-connection-credentials.mjs', '--help'],
      { encoding: 'utf8', timeout: 5000 },
    )
    expect(helpText).toContain('两个真实 Electron 进程')
    expect(helpText).toContain('创建并清理随机名称的测试钥匙串条目')
    expect(helpText).toContain('不读取实际凭据')
  })
})

describe('本地主密钥管理与免钥匙串连接系统', () => {
  it('按受限权限创建并稳定复用 32 字节主密钥，allowCreate=false 时拒绝隐式初始化', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'mydsh-local-key-'))
    const secretDir = join(tempRoot, 'connection-secrets')

    try {
      await expect(resolveLocalMasterKey(secretDir, false)).rejects.toThrow('不存在')
      const createdKey = await resolveLocalMasterKey(secretDir, true)
      expect(createdKey.length).toBe(32)

      const keyFile = join(secretDir, 'secret.key')
      if (process.platform !== 'win32') {
        expect((await stat(secretDir)).mode & 0o777).toBe(0o700)
        expect((await stat(keyFile)).mode & 0o777).toBe(0o600)
      }

      const reloadedKey = await resolveLocalMasterKey(secretDir, false)
      expect(Buffer.compare(createdKey, reloadedKey)).toBe(0)

      const localStorage = createLocalKeyStorage(reloadedKey)
      const sealed = sealCredential(SAMPLE_SECRET, DEFAULT_BINDING, localStorage)
      expect(sealed.protection).toBe('local-key-file')
      expect(openCredential(sealed, DEFAULT_BINDING, localStorage)).toBe(SAMPLE_SECRET)
      expect(() => openCredential(sealed, DEFAULT_BINDING, createInMemoryStorage())).toThrow(
        '无法解密或校验失败',
      )

      createdKey.fill(0)
      reloadedKey.fill(0)
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  it('拦截符号链接目录/文件、保留损坏密钥文件并拒收超长异常文件', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'mydsh-local-key-guard-'))
    const realKeyFile = join(tempRoot, 'target.key')
    const symlinkDir = join(tempRoot, 'link-dir')
    const guardDir = join(tempRoot, 'guard-dir')

    try {
      await writeFile(realKeyFile, `${randomBytes(32).toString('base64url')}\n`, { mode: 0o600 })
      // Windows 普通权限通过目录联接验证符号链接拒绝策略。
      await symlink(tempRoot, symlinkDir, process.platform === 'win32' ? 'junction' : 'dir')
      await expect(resolveLocalMasterKey(symlinkDir, true)).rejects.toThrow('符号链接')

      const initialized = await resolveLocalMasterKey(guardDir, true)
      initialized.fill(0)

      const guardKeyPath = join(guardDir, 'secret.key')
      await writeFile(guardKeyPath, 'corrupted-key-content\n', { mode: 0o600 })
      await expect(resolveLocalMasterKey(guardDir, true)).rejects.toThrow('已保留原文件')
      expect(await readFile(guardKeyPath, 'utf8')).toBe('corrupted-key-content\n')

      await rm(guardKeyPath)
      if (process.platform === 'win32') {
        await symlink(tempRoot, guardKeyPath, 'junction')
      } else {
        await symlink(realKeyFile, guardKeyPath)
      }
      await expect(resolveLocalMasterKey(guardDir, true)).rejects.toThrow('符号链接')

      await rm(guardKeyPath)
      await writeFile(guardKeyPath, 'a'.repeat(512), { mode: 0o600 })
      await expect(resolveLocalMasterKey(guardDir, false)).rejects.toThrow('已保留原文件')
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  it('并发初始化共享原子密钥文件，各调用方获得独立副本互不污染', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'mydsh-local-key-concurrent-'))
    const keyDir = join(tempRoot, 'connection-secrets')

    try {
      const resolvedKeys = await Promise.all(
        Array.from({ length: 6 }, () => resolveLocalMasterKey(keyDir, true)),
      )
      expect(resolvedKeys).toHaveLength(6)

      const expected = Buffer.from(resolvedKeys[0])
      for (const keyBuf of resolvedKeys) {
        expect(keyBuf.length).toBe(32)
        expect(Buffer.compare(keyBuf, expected)).toBe(0)
      }

      resolvedKeys[0].fill(0)
      expect(Buffer.compare(resolvedKeys[1], expected)).toBe(0)
      for (const keyBuf of resolvedKeys) keyBuf.fill(0)
      expected.fill(0)

      expect(await readdir(keyDir)).toEqual(['secret.key'])
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  it('connectionSystem 仅使用 local-key-file，拒绝旧版钥匙串信封且零调用 safeStorage', async () => {
    electronStub.safeStorage.decryptString.mockClear()
    const tempRoot = await mkdtemp(join(tmpdir(), 'mydsh-conn-system-'))

    try {
      const signal = AbortSignal.timeout(5000)
      const sealed = await connectionSystem(
        'database.seal',
        {
          connectionId: DEFAULT_BINDING.connectionId,
          purpose: 'database-password',
          secret: 'db-pass-123',
        },
        signal,
        { localKeyDirectory: tempRoot },
      )
      expect(sealed).toMatchObject({ protection: 'local-key-file' })

      await expect(
        connectionSystem(
          'database.open',
          {
            connectionId: DEFAULT_BINDING.connectionId,
            purpose: 'database-password',
            envelope: sealed,
          },
          signal,
          { localKeyDirectory: tempRoot },
        ),
      ).resolves.toBe('db-pass-123')

      const legacyEnvelope = sealCredential(
        'legacy-secret',
        { connectionId: DEFAULT_BINDING.connectionId, purpose: 'database-password' },
        {
          isEncryptionAvailable: () => true,
          encryptString: value => Buffer.from(value, 'utf8'),
          decryptString: value => value.toString('utf8'),
        },
      )
      expect(legacyEnvelope.protection).toBe('electron-safe-storage')

      await expect(
        connectionSystem(
          'database.open',
          {
            connectionId: DEFAULT_BINDING.connectionId,
            purpose: 'database-password',
            envelope: legacyEnvelope,
          },
          signal,
          { localKeyDirectory: tempRoot },
        ),
      ).rejects.toThrow('编辑连接')

      await expect(
        connectionSystem(
          'database.open',
          {
            connectionId: DEFAULT_BINDING.connectionId,
            purpose: 'database-password',
            envelope: { ...legacyEnvelope, protection: 'unknown-backend' },
          },
          signal,
          { localKeyDirectory: tempRoot },
        ),
      ).rejects.toThrow('凭据格式无效')

      expect(electronStub.safeStorage.decryptString).not.toHaveBeenCalled()
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })
})
