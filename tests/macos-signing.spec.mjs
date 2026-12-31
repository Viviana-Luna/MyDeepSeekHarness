/**
 * macOS 代码签名辅助模块单测：覆盖 ad-hoc、固定自签名证书、Apple Developer ID
 * 身份解析、时间戳策略、外层 codesign 参数构造以及 Designated Requirement 校验。
 */
import { describe, expect, it } from 'vitest'
import {
  buildFinalCodesignArgs,
  inspectAppSignatureRequirement,
  isAppleIssuedIdentityName,
  parseCodesigningIdentities,
  resolveMacSigningConfig,
  resolveSigningTimestamp,
  selectSigningIdentity,
} from '../scripts/macos-signing.mjs'

describe('macos-signing 辅助模块', () => {
  it('能解析包含未受信任自签名证书与重复 Valid 段落的 security 输出', () => {
    const sample = [
      'Policy: Code Signing',
      '  Matching identities',
      '  1) C05F36040AB08D72466D12D20A5C1B073BAB8AC8 "MyDSH Code Signing" (CSSMERR_TP_NOT_TRUSTED)',
      '  2) 0123456789ABCDEF0123456789ABCDEF01234567 "Developer ID Application: Example (TEAM123456)"',
      '     2 identities found',
      '',
      '  Valid identities only',
      '  1) 0123456789ABCDEF0123456789ABCDEF01234567 "Developer ID Application: Example (TEAM123456)"',
      '     1 valid identities found',
    ].join('\n')

    const parsed = parseCodesigningIdentities(sample)
    expect(parsed).toEqual([
      {
        hash: 'C05F36040AB08D72466D12D20A5C1B073BAB8AC8',
        name: 'MyDSH Code Signing',
        status: 'CSSMERR_TP_NOT_TRUSTED',
      },
      {
        hash: '0123456789ABCDEF0123456789ABCDEF01234567',
        name: 'Developer ID Application: Example (TEAM123456)',
      },
    ])
  })

  it('能准确区分 Apple 官方证书与自签名证书并应用默认时间戳策略', () => {
    expect(isAppleIssuedIdentityName('Developer ID Application: Example (TEAM123456)')).toBe(true)
    expect(isAppleIssuedIdentityName('Apple Development: Alice (TEAM123456)')).toBe(true)
    expect(isAppleIssuedIdentityName('MyDSH Code Signing')).toBe(false)

    expect(resolveSigningTimestamp(undefined, 'MyDSH Code Signing')).toBe('none')
    expect(
      resolveSigningTimestamp(undefined, 'Developer ID Application: Example (TEAM123456)'),
    ).toBeUndefined()
    expect(resolveSigningTimestamp('default', 'MyDSH Code Signing')).toBeUndefined()
    expect(resolveSigningTimestamp('none', 'Developer ID Application: Example (TEAM123456)')).toBe(
      'none',
    )
    expect(resolveSigningTimestamp('https://tsa.example.com', 'MyDSH Code Signing')).toBe(
      'https://tsa.example.com',
    )
    expect(() => resolveSigningTimestamp('invalid-tsa', 'MyDSH Code Signing')).toThrow(
      /MYDSH_SIGN_TIMESTAMP 无效/u,
    )
  })

  it('未配置签名身份时回退 ad-hoc；配置后按名称或指纹选中唯一有效证书', () => {
    expect(resolveMacSigningConfig({}, () => [])).toBeUndefined()
    expect(resolveMacSigningConfig({ MYDSH_SIGN_IDENTITY: '   ' }, () => [])).toBeUndefined()

    const identities = [
      {
        hash: 'C05F36040AB08D72466D12D20A5C1B073BAB8AC8',
        name: 'MyDSH Code Signing',
        status: 'CSSMERR_TP_NOT_TRUSTED',
      },
      {
        hash: '0123456789ABCDEF0123456789ABCDEF01234567',
        name: 'Developer ID Application: Example (TEAM123456)',
      },
    ]

    const selfSigned = resolveMacSigningConfig(
      {
        MYDSH_SIGN_IDENTITY: 'MyDSH Code Signing',
        MYDSH_SIGN_KEYCHAIN: '/tmp/build.keychain-db',
      },
      keychain => {
        expect(keychain).toBe('/tmp/build.keychain-db')
        return identities
      },
    )
    expect(selfSigned).toEqual({
      identity: 'C05F36040AB08D72466D12D20A5C1B073BAB8AC8',
      name: 'MyDSH Code Signing',
      keychain: '/tmp/build.keychain-db',
      timestamp: 'none',
      mode: 'self-signed',
    })

    const devId = resolveMacSigningConfig(
      { MYDSH_SIGN_IDENTITY: '0123456789abcdef0123456789abcdef01234567' },
      () => identities,
    )
    expect(devId).toEqual({
      identity: '0123456789ABCDEF0123456789ABCDEF01234567',
      name: 'Developer ID Application: Example (TEAM123456)',
      mode: 'developer-id',
    })
  })

  it('缺失、同名冲突、已过期或已吊销证书会明确报错', () => {
    expect(() => selectSigningIdentity([], 'MyDSH Code Signing')).toThrow(
      /找不到匹配的代码签名证书/u,
    )
    expect(() =>
      selectSigningIdentity(
        [
          { hash: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', name: 'Dup' },
          { hash: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB', name: 'Dup' },
        ],
        'Dup',
      ),
    ).toThrow(/多张名为/u)
    expect(() =>
      selectSigningIdentity(
        [
          {
            hash: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
            name: 'Expired Cert',
            status: 'CSSMERR_TP_CERT_EXPIRED',
          },
        ],
        'Expired Cert',
      ),
    ).toThrow(/不可用/u)
  })

  it('能正确构造 ad-hoc、自签名与 Developer ID 的外层 codesign 参数', () => {
    expect(
      buildFinalCodesignArgs({
        applicationPath: '/out/MyDSH.app',
        entitlementsPath: '/repo/build/entitlements.mac.plist',
      }),
    ).toEqual(['--force', '--sign', '-', '/out/MyDSH.app'])

    expect(
      buildFinalCodesignArgs({
        applicationPath: '/out/MyDSH.app',
        entitlementsPath: '/repo/build/entitlements.mac.plist',
        signingConfig: {
          identity: 'C05F36040AB08D72466D12D20A5C1B073BAB8AC8',
          keychain: '/tmp/build.keychain-db',
          timestamp: 'none',
        },
      }),
    ).toEqual([
      '--force',
      '--sign',
      'C05F36040AB08D72466D12D20A5C1B073BAB8AC8',
      '--keychain',
      '/tmp/build.keychain-db',
      '--options',
      'runtime',
      '--entitlements',
      '/repo/build/entitlements.mac.plist',
      '--timestamp=none',
      '/out/MyDSH.app',
    ])

    expect(
      buildFinalCodesignArgs({
        applicationPath: '/out/MyDSH.app',
        entitlementsPath: '/repo/build/entitlements.mac.plist',
        signingConfig: {
          identity: '0123456789ABCDEF0123456789ABCDEF01234567',
        },
      }),
    ).toEqual([
      '--force',
      '--sign',
      '0123456789ABCDEF0123456789ABCDEF01234567',
      '--options',
      'runtime',
      '--entitlements',
      '/repo/build/entitlements.mac.plist',
      '--timestamp',
      '/out/MyDSH.app',
    ])
  })

  it('能识别稳定的证书 DR 并拦截退化为 ad-hoc 或 cdhash 的签名', () => {
    const bundleId = 'io.github.viviana-luna.mydsh'

    const selfSignedOut = [
      'Authority=MyDSH Code Signing',
      `designated => identifier "${bundleId}" and certificate leaf = H"c05f36040ab08d72466d12d20a5c1b073bab8ac8"`,
    ].join('\n')
    expect(inspectAppSignatureRequirement(selfSignedOut, bundleId)).toEqual({
      ok: true,
      authority: 'MyDSH Code Signing',
      designatedRequirement: `identifier "${bundleId}" and certificate leaf = H"c05f36040ab08d72466d12d20a5c1b073bab8ac8"`,
    })

    const devIdOut = [
      'Authority=Developer ID Application: Example (TEAM123456)',
      `designated => identifier "${bundleId}" and anchor apple generic and certificate leaf[subject.OU] = TEAM123456`,
    ].join('\n')
    expect(inspectAppSignatureRequirement(devIdOut, bundleId).ok).toBe(true)

    const adhocOut = [
      'Signature=adhoc',
      '# designated => cdhash H"07885749047ce2bc5ff2e46846bea5dfa370fc99"',
    ].join('\n')
    expect(inspectAppSignatureRequirement(adhocOut, bundleId).ok).toBe(false)

    const cdhashOnly =
      'Authority=Some Cert\ndesignated => cdhash H"07885749047ce2bc5ff2e46846bea5dfa370fc99"'
    expect(inspectAppSignatureRequirement(cdhashOnly, bundleId).ok).toBe(false)
  })
})
