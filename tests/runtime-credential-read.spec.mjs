/**
 * Runtime 内部凭据按需读取与模型发现草稿请求头测试。
 * 验证 Runtime 内部读取器严格校验证书引用格式，以及 `discoverModels` 合并覆盖草稿自定义请求头。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readRuntimeCredentialSecret } from '../packages/runtime/credential-read.mjs'
import { discoverModels } from '../packages/llm/llm-pi-ai/lib/discovery.js'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('Runtime 内部按需读取本机凭据', () => {
  it('只接受合法环境变量引用，缺失时返回未配置而不暴露异常细节', async () => {
    const resolve = vi.fn(async ref =>
      ref === 'OPENAI_API_KEY' ? { value: 'sk-secret-runtime-123', source: 'file' } : undefined,
    )
    const ctx = {
      get: name => (name === 'credentials' ? { resolve } : undefined),
    }

    await expect(readRuntimeCredentialSecret(ctx, { ref: 'OPENAI_API_KEY' })).resolves.toEqual({
      configured: true,
      value: 'sk-secret-runtime-123',
      source: 'file',
    })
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
  it('合并并优先使用草稿自定义请求头，同时保留鉴权与归因请求头优先级', async () => {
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
  })
})
