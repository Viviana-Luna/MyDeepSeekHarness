/**
 * Runtime 内部凭据按需读取与模型发现草稿请求头测试。
 * 验证 Runtime 内部读取器严格校验证书引用格式，以及 `discoverModels` 合并覆盖草稿自定义请求头。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readRuntimeCredentialSecret } from '../packages/runtime/credential-read.mjs'
import { discoverModels } from '../packages/llm/llm-pi-ai/lib/discovery.js'
import { TYPERT_REMOTE } from '../packages/llm/llm/contracts/typert.remote-client.js'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('Runtime 内部按需读取本机凭据', () => {
  it('只接受合法环境变量引用，允许读取私有文件层与已声明提供商引用，拒绝任意无关环境变量探测', async () => {
    const resolve = vi.fn(async ref => {
      if (ref === 'OPENAI_API_KEY') return { value: 'sk-secret-runtime-123', source: 'file' }
      if (ref === 'DEEPSEEK_API_KEY') return { value: 'sk-env-declared-456', source: 'env' }
      if (ref === 'AWS_SECRET_ACCESS_KEY') return { value: 'aws-unrelated-secret', source: 'env' }
      return undefined
    })
    const ctx = {
      get: name => {
        if (name === 'credentials') return { resolve }
        if (name === 'llm') {
          return {
            listConfigurableProviders: async () => [
              { provider: 'deepseek', nativeAuth: { env: ['DEEPSEEK_API_KEY'], oauth: false } },
            ],
          }
        }
        return undefined
      },
    }

    await expect(readRuntimeCredentialSecret(ctx, { ref: 'OPENAI_API_KEY' })).resolves.toEqual({
      configured: true,
      value: 'sk-secret-runtime-123',
      source: 'file',
    })
    await expect(readRuntimeCredentialSecret(ctx, { ref: 'DEEPSEEK_API_KEY' })).resolves.toEqual({
      configured: true,
      value: 'sk-env-declared-456',
      source: 'env',
    })
    await expect(
      readRuntimeCredentialSecret(ctx, { ref: 'AWS_SECRET_ACCESS_KEY' }),
    ).rejects.toThrow('仅允许按需读取本机凭据文件或模型提供商声明的凭据引用')
    await expect(readRuntimeCredentialSecret(ctx, { ref: 'UNSET_API_KEY' })).resolves.toEqual({
      configured: false,
    })

    await expect(readRuntimeCredentialSecret(ctx, { ref: 'bad-ref' })).rejects.toThrow(
      '环境变量格式的标识符',
    )
    await expect(
      readRuntimeCredentialSecret(ctx, { ref: 'OPENAI_API_KEY', extra: true }),
    ).rejects.toThrow('未知或缺失字段')
    await expect(
      readRuntimeCredentialSecret({ get: () => undefined }, { ref: 'OPENAI_API_KEY' }),
    ).rejects.toThrow('凭据服务尚未就绪')
  })
})

describe('模型发现支持携带草稿自定义请求头', () => {
  it('合并并优先使用草稿自定义请求头，拒绝非法头值时不通过 cause 泄漏原值，且远端契约严格模式放行 headers', async () => {
    let capturedHeaders
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input, init) => {
        capturedHeaders = new Headers(init?.headers)
        return Response.json({
          data: [{ id: 'custom-model-1', name: 'Custom Model 1', context_window: 65536 }],
        })
      }),
    )

    const models = await discoverModels(
      {
        baseURL: 'https://gateway.example.test/v1',
        api: 'openai-completions',
        apiKey: 'sk-draft-probe',
        headers: {
          'X-Tenant': 'draft-tenant',
          'X-Extra': 'enabled',
        },
      },
      () => ({
        headers: { 'X-Tenant': 'stored-tenant', 'X-Stored': 'kept' },
        resolveApiKey: async () => 'sk-stored',
      }),
    )

    expect(models).toEqual([{ id: 'custom-model-1', name: 'Custom Model 1', contextWindow: 65536 }])
    expect(capturedHeaders?.get('x-tenant')).toBe('draft-tenant')
    expect(capturedHeaders?.get('x-stored')).toBe('kept')
    expect(capturedHeaders?.get('x-extra')).toBe('enabled')
    expect(capturedHeaders?.get('authorization')).toBe('Bearer sk-draft-probe')
    expect(capturedHeaders?.get('accept')).toBe('application/json')

    // 非法请求头值报错不应把含密钥的原始头值经 cause 泄漏。
    let thrown
    try {
      await discoverModels({
        baseURL: 'https://gateway.example.test/v1',
        api: 'openai-completions',
        headers: { 'X-Api-Key': 'sk-secret-do-not-leak\r\nX-Injected: 1' },
      })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(Error)
    expect(thrown.cause).toBeUndefined()
    expect(String(thrown.message)).not.toContain('sk-secret-do-not-leak')

    // 确认 remote-client 契约与 host 契约同步支持 headers。
    const strictSchema =
      TYPERT_REMOTE.methods['llm/discoverModels'].parameters[1].strictCodec.create()
    expect(
      strictSchema.parse({
        baseURL: 'https://gateway.example.test/v1',
        headers: { 'X-Tenant': 'draft-tenant' },
      }),
    ).toEqual({
      baseURL: 'https://gateway.example.test/v1',
      headers: { 'X-Tenant': 'draft-tenant' },
    })
  })
})
