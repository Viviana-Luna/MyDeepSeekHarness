/**
 * 连接验证工具、数据库 TLS 默认策略与容器夹具清理单元测试（运行在 Vitest Node 进程）：
 * 覆盖只读 SQL 子集拦截、旧连接缺省严格 TLS 保护、MySQL 证书链错误识别、
 * Docker 测试容器所有权核验及 verify-connections 命令行参数入口。
 * 临时凭据目录与 Cordis 上下文在 finally 块内释放。
 */
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { DatabaseConnections } from '../packages/connections/database/lib/index.js'
import { admitReadQuery } from '../packages/connections/database/src/read-query.ts'
import { LocalCredentialProvider } from '../packages/credentials/credentials-local/lib/index.js'
import { isUntrustedCertificateError } from '../scripts/connections-verification/tls-errors.mjs'
import { removeFixtureContainer, verifyConnections } from '../scripts/verify-connections.mjs'

describe('数据库只读子集与 TLS 开关兼容性', () => {
  it('放行单表分组查询，拒绝文件读写函数、导出与多语句写入', () => {
    const allowedSql =
      "SELECT id, COUNT(*) AS total FROM samples WHERE note = '中文' GROUP BY id ORDER BY id LIMIT 20;"
    expect(admitReadQuery(allowedSql)).toContain('GROUP BY id')

    expect(() => admitReadQuery("SELECT LOAD_FILE('/etc/passwd')")).toThrow('只读子集')
    expect(() => admitReadQuery("SELECT id FROM samples INTO OUTFILE '/tmp/data'")).toThrow(
      '只读子集',
    )
    expect(() => admitReadQuery('SELECT id FROM samples; DELETE FROM samples')).toThrow('只读子集')
  })

  it.skipIf(process.platform !== 'darwin')(
    '保存显式 tlsEnabled 开关，历史记录缺少该字段时默认启用严格 TLS',
    async () => {
      const tempDir = await mkdtemp(join(tmpdir(), 'mydsh-database-tls-'))
      const ctx = new Context()

      try {
        ctx.provide('mydshConnectionSystem', {
          token: '测试窗口',
          call: async () => ({ sealed: true }),
        })
        ctx.provide('mydshSsh', {})
        await ctx
          .plugin(LocalCredentialProvider, {
            path: join(tempDir, 'credentials.yaml'),
            watch: false,
          })
          .await()
        await ctx.plugin(DatabaseConnections).await()

        const baseRequest = {
          id: null,
          revision: null,
          name: '普通连接',
          host: '127.0.0.1',
          port: 3306,
          username: 'tester',
          database: null,
          tlsEnabled: false,
          tlsServerName: '',
          tlsCa: '',
          sshConnectionId: null,
          environment: '',
          projectId: null,
          disabled: false,
          password: '测试密码',
        }

        const saved = await ctx.mydshDatabase.save('测试窗口', baseRequest)
        expect(saved.tlsEnabled).toBe(false)

        await ctx.credentials.modifyRecord(
          `mydsh-database/connection-${saved.id}`,
          async current => {
            const migratedProfile = { ...current.payload.profile, tlsServerName: 'localhost' }
            delete migratedProfile.tlsEnabled
            return { ...current, payload: { ...current.payload, profile: migratedProfile } }
          },
        )
        expect((await ctx.mydshDatabase.status('测试窗口')).connections[0].tlsEnabled).toBe(true)

        await expect(
          ctx.mydshDatabase.save('测试窗口', {
            ...baseRequest,
            id: saved.id,
            revision: saved.revision,
            tlsEnabled: undefined,
          }),
        ).rejects.toThrow('TLS 设置')
        expect((await ctx.mydshDatabase.status('测试窗口')).connections[0].tlsEnabled).toBe(true)
      } finally {
        await ctx.fiber.dispose()
        await rm(tempDir, { recursive: true, force: true })
      }
    },
  )
})

describe('MySQL 证书链错误分类', () => {
  it('兼容各版本 Node 的自签名与证书链拒绝文案', () => {
    const trustedRejectMessages = [
      'self-signed certificate',
      'self signed certificate',
      'self-signed certificate in certificate chain',
      'self signed certificate in certificate chain',
      'unable to verify first certificate',
      'unable to verify the first certificate',
    ]
    for (const message of trustedRejectMessages) {
      expect(isUntrustedCertificateError({ code: 'HANDSHAKE_SSL_ERROR', message })).toBe(true)
    }
  })

  it('排除非证书链错误、网络断连与主机名不匹配', () => {
    const unrelatedErrors = [
      null,
      {},
      { code: 'HANDSHAKE_SSL_ERROR' },
      { code: 'ECONNRESET', message: 'self signed certificate' },
      { code: 'ER_ACCESS_DENIED_ERROR', message: 'Access denied' },
      { code: 'HANDSHAKE_SSL_ERROR', message: "Hostname/IP does not match certificate's altnames" },
      { code: 'HANDSHAKE_SSL_ERROR', message: 'unsupported protocol' },
      { code: 'HANDSHAKE_SSL_ERROR', message: 'unable to verify unrelated data' },
    ]
    for (const sample of unrelatedErrors) {
      expect(isUntrustedCertificateError(sample)).toBe(false)
    }
  })
})

describe('连接验收 Docker 夹具所有权与命令入口', () => {
  const ownedContainerRecord = {
    Id: 'owned-id',
    Name: '/mydsh-fixture-test',
    Config: { Labels: { 'mydsh.connections-verification': 'test-owner' } },
  }

  it('容器不存在时不触发删除调用', () => {
    const runner = vi.fn(() => '')
    removeFixtureContainer('mydsh-fixture-test', 'test-owner', runner)
    expect(runner).toHaveBeenCalledTimes(1)
  })

  it('容器名称或所有权标签不符时拒绝删除', () => {
    const foreignRecords = [
      { ...ownedContainerRecord, Name: '/another-container' },
      {
        ...ownedContainerRecord,
        Config: { Labels: { 'mydsh.connections-verification': 'another-owner' } },
      },
    ]

    for (const record of foreignRecords) {
      const runner = vi
        .fn()
        .mockReturnValueOnce('owned-id')
        .mockReturnValueOnce(JSON.stringify([record]))
      expect(() => removeFixtureContainer('mydsh-fixture-test', 'test-owner', runner)).toThrow(
        '所有权不匹配',
      )
      expect(runner).toHaveBeenCalledTimes(2)
    }
  })

  it('校验所有权通过后按容器 ID 强制移除并复核清理完成', () => {
    const runner = vi
      .fn()
      .mockReturnValueOnce('owned-id')
      .mockReturnValueOnce(JSON.stringify([ownedContainerRecord]))
      .mockReturnValueOnce('owned-id')
      .mockReturnValueOnce('')

    removeFixtureContainer('mydsh-fixture-test', 'test-owner', runner)
    expect(runner).toHaveBeenNthCalledWith(3, 'docker', ['rm', '-f', 'owned-id'])
    expect(runner).toHaveBeenCalledTimes(4)
  })

  it('Docker 报错或删除后依然存在时不伪报清理成功', () => {
    expect(() =>
      removeFixtureContainer('mydsh-fixture-test', 'test-owner', () => {
        throw new Error('Docker 不可用')
      }),
    ).toThrow('Docker 不可用')

    const stuckRunner = vi
      .fn()
      .mockReturnValueOnce('owned-id')
      .mockReturnValueOnce(JSON.stringify([ownedContainerRecord]))
      .mockReturnValueOnce('')
      .mockReturnValueOnce('owned-id')
    expect(() => removeFixtureContainer('mydsh-fixture-test', 'test-owner', stuckRunner)).toThrow(
      '仍未删除',
    )
  })

  it('拒绝非法验收模式，且 --help 说明 Electron 与 --node 模式差异', async () => {
    await expect(verifyConnections('invalid')).rejects.toThrow('模式无效')

    const helpOutput = execFileSync(
      process.execPath,
      ['scripts/verify-connections.mjs', '--help'],
      {
        cwd: process.cwd(),
        encoding: 'utf8',
        timeout: 5000,
      },
    )
    expect(helpOutput).toContain('默认验证真实 Electron utilityProcess')
    expect(helpOutput).toContain('--node 仅用于协议回归')
  })
})
